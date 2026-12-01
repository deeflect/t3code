import type { ServerProviderUsageLimits, ServerProviderUsageWindow } from "@t3tools/contracts";
import { clampPercent, makeUsageLimits } from "@t3tools/provider-core/server/usageLimits";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as NodeOS from "node:os";

/**
 * The quota agy last handed its status line, saved by the user's status line script.
 * The fallback when `agy -p /usage` gives nothing.
 */
export const AgyStatuslineQuota = Schema.Struct({
  checkedAt: Schema.String,
  quota: Schema.Record(
    Schema.String,
    Schema.Struct({
      remaining_fraction: Schema.optional(Schema.Number),
      reset_in_seconds: Schema.optional(Schema.Number),
      disabled: Schema.optional(Schema.Boolean),
    }),
  ),
});
const decodeQuota = Schema.decodeUnknownOption(Schema.fromJsonString(AgyStatuslineQuota));

const CADENCES = {
  "5h": { kind: "session", windowDurationMins: 300, suffixes: ["5h"] },
  "7d": { kind: "weekly", windowDurationMins: 7 * 24 * 60, suffixes: ["weekly", "7d"] },
} as const;

// "gemini-argon-wtu-weekly" is one model's lane, not the shared Gemini quota, so only exact owners match.
const OWNERS: Record<string, { id: string; label: string }> = {
  gemini: { id: "gemini", label: "Gemini" },
  "3p": { id: "claude-gpt", label: "Claude+GPT" },
  claude: { id: "claude-gpt", label: "Claude+GPT" },
  gpt: { id: "claude-gpt", label: "Claude+GPT" },
};

export function antigravityStatuslineQuotaToLimits(
  saved: typeof AgyStatuslineQuota.Type,
): ServerProviderUsageLimits | undefined {
  const checkedAt = DateTime.make(saved.checkedAt);
  if (Option.isNone(checkedAt)) return undefined;
  const windows = new Map<string, ServerProviderUsageWindow>();
  for (const [key, bucket] of Object.entries(saved.quota)) {
    const left = bucket.remaining_fraction;
    if (bucket.disabled || left === undefined) continue;
    for (const [name, cadence] of Object.entries(CADENCES)) {
      const suffix = cadence.suffixes.find((suffix) => key.toLowerCase().endsWith(`-${suffix}`));
      const owner = suffix && OWNERS[key.toLowerCase().slice(0, -suffix.length - 1)];
      if (!owner || windows.has(`${owner.id}-${name}`)) continue;
      const resetIn = bucket.reset_in_seconds;
      windows.set(`${owner.id}-${name}`, {
        id: `${owner.id}-${name}`,
        kind: cadence.kind,
        label: `${owner.label} ${name}`,
        usedPercent: clampPercent(100 - left * 100),
        windowDurationMins: cadence.windowDurationMins,
        ...(resetIn && resetIn > 0
          ? { resetsAt: DateTime.formatIso(DateTime.add(checkedAt.value, { seconds: resetIn })) }
          : {}),
      });
    }
  }
  return windows.size > 0
    ? makeUsageLimits({ checkedAt: DateTime.formatIso(checkedAt.value), windows: windows.values() })
    : undefined;
}

const AgyUsageCommand = Schema.Struct({
  command: Schema.Struct({
    data: Schema.Struct({
      groups: Schema.Array(
        Schema.Struct({
          buckets: Schema.Array(
            Schema.Struct({
              id: Schema.String,
              remaining_fraction: Schema.optional(Schema.Number),
              reset_time: Schema.optional(Schema.String),
            }),
          ),
        }),
      ),
    }),
  }),
});
const decodeUsageCommand = Schema.decodeUnknownOption(Schema.fromJsonString(AgyUsageCommand));

/** Maps `agy -p /usage --output-format json` output; its bucket ids match the status line's. */
export function antigravityUsageCommandToLimits(
  stdout: string,
  now: DateTime.Utc,
): ServerProviderUsageLimits | undefined {
  const output = Option.getOrUndefined(decodeUsageCommand(stdout));
  if (!output) return undefined;
  const nowMs = DateTime.toEpochMillis(now);
  return antigravityStatuslineQuotaToLimits({
    checkedAt: DateTime.formatIso(now),
    quota: Object.fromEntries(
      output.command.data.groups.flatMap((group) =>
        group.buckets.map((bucket) => [
          bucket.id,
          {
            remaining_fraction: bucket.remaining_fraction,
            reset_in_seconds: DateTime.make(bucket.reset_time ?? "").pipe(
              Option.map((reset) => (DateTime.toEpochMillis(reset) - nowMs) / 1000),
              Option.getOrUndefined,
            ),
          },
        ]),
      ),
    ),
  });
}

export type AntigravityUsageProbeResult =
  | { readonly status: "ok"; readonly limits: ServerProviderUsageLimits }
  | { readonly status: "auth_required" }
  | { readonly status: "unavailable" };

const AUTH_PROMPT = /authentication required|please visit the url to log in|you are not logged in/i;
const LIVE_OK_TTL_MS = 2 * 60_000;
const LIVE_UNAVAILABLE_BACKOFF_MS = 10 * 60_000;
const LIVE_AUTH_BACKOFF_MS = 30 * 60_000;

/** Prevents `agy -p /usage` from opening a browser OAuth tab when standalone CLI sign-in is missing. */
export function antigravityUsageCommandEnv(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): NodeJS.ProcessEnv {
  const { DISPLAY: _display, WAYLAND_DISPLAY: _wayland, ...rest } = env;
  return {
    ...rest,
    SSH_TTY: "1",
    SSH_CONNECTION: "1",
    SSH_CLIENT: "1",
    NO_BROWSER: "1",
    ...(platform !== "win32" ? { BROWSER: "/usr/bin/false" } : {}),
  };
}

/**
 * Live quota from the user's own agy sign-in; print mode has no `--gemini-dir`.
 * Aborts immediately on auth prompts without opening a browser.
 */
export const readAntigravityUsageCommand = Effect.fn("readAntigravityUsageCommand")(function* (
  executablePath: string,
  env: NodeJS.ProcessEnv,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const platform = yield* HostProcess.Platform;
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const child = yield* spawner.spawn(
        ChildProcess.make(
          executablePath,
          // Without --log-file every run leaves a new file in agy's log directory.
          [
            "-p",
            "/usage",
            "--output-format",
            "json",
            "--print-timeout",
            "10s",
            "--log-file",
            NodeOS.devNull,
          ],
          {
            env: antigravityUsageCommandEnv(env, platform),
            extendEnv: false,
            stdin: "ignore",
            stderr: "ignore",
          },
        ),
      );
      let output = "";
      let authRequired = false;
      yield* child.stdout.pipe(
        Stream.decodeText(),
        Stream.takeUntil((chunk) => {
          output += chunk;
          if (AUTH_PROMPT.test(output)) {
            authRequired = true;
            return true;
          }
          return false;
        }),
        Stream.runDrain,
      );
      if (authRequired) {
        return { status: "auth_required" } satisfies AntigravityUsageProbeResult;
      }
      const now = yield* DateTime.now;
      const limits = antigravityUsageCommandToLimits(output, now);
      return limits
        ? ({ status: "ok", limits } satisfies AntigravityUsageProbeResult)
        : ({ status: "unavailable" } satisfies AntigravityUsageProbeResult);
    }),
  ).pipe(
    Effect.timeout("15 seconds"),
    Effect.orElseSucceed((): AntigravityUsageProbeResult => ({ status: "unavailable" })),
  );
});

const statuslineQuotaPath = (path: Path.Path, userHome: string) =>
  path.join(userHome, ".gemini", "antigravity-cli", "statusline-quota.json");

/** Undefined when the status line has not saved a reading on this machine. */
const readAntigravityStatuslineLimits = Effect.fn("readAntigravityStatuslineLimits")(function* (
  userHome: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  return yield* fileSystem.readFileString(statuslineQuotaPath(path, userHome)).pipe(
    Effect.map((text) =>
      decodeQuota(text).pipe(
        Option.flatMapNullishOr(antigravityStatuslineQuotaToLimits),
        Option.getOrUndefined,
      ),
    ),
    Effect.orElseSucceed(() => undefined),
  );
});

const readStatuslineMtimeMs = (
  fileSystem: FileSystem.FileSystem,
  path: Path.Path,
  userHome: string,
) =>
  fileSystem.stat(statuslineQuotaPath(path, userHome)).pipe(
    Effect.map((info) => Option.getOrUndefined(info.mtime)?.getTime()),
    Effect.orElseSucceed(() => undefined),
  );

/**
 * Caches live `agy -p /usage` reads and backs off when standalone `agy` is signed out
 * (re-probing early if the user's statusline quota file updates), falling back to the saved file.
 */
export const makeAntigravityUsageLimitsReader = Effect.fn("makeAntigravityUsageLimitsReader")(
  function* (input: {
    readonly userHome: string;
    readonly probe: Effect.Effect<AntigravityUsageProbeResult>;
  }) {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const gate = yield* Semaphore.make(1);
    const state = yield* Ref.make<{
      readonly nextProbeAtMs: number;
      readonly cached: ServerProviderUsageLimits | undefined;
      readonly statuslineMtimeMs: number | undefined;
    }>({
      nextProbeAtMs: Number.NEGATIVE_INFINITY,
      cached: undefined,
      statuslineMtimeMs: undefined,
    });
    const fallback = readAntigravityStatuslineLimits(input.userHome).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
    );

    return gate.withPermits(1)(
      Effect.gen(function* () {
        const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
        const statuslineMtimeMs = yield* readStatuslineMtimeMs(fileSystem, path, input.userHome);
        const current = yield* Ref.get(state);
        const statuslineChanged =
          current.cached === undefined &&
          statuslineMtimeMs !== undefined &&
          statuslineMtimeMs !== current.statuslineMtimeMs;
        if (nowMs < current.nextProbeAtMs && !statuslineChanged) {
          return current.cached ?? (yield* fallback);
        }
        const result = yield* input.probe;
        if (result.status === "ok") {
          yield* Ref.set(state, {
            nextProbeAtMs: nowMs + LIVE_OK_TTL_MS,
            cached: result.limits,
            statuslineMtimeMs,
          });
          return result.limits;
        }
        const backoffMs =
          result.status === "auth_required" ? LIVE_AUTH_BACKOFF_MS : LIVE_UNAVAILABLE_BACKOFF_MS;
        yield* Ref.set(state, {
          nextProbeAtMs: nowMs + backoffMs,
          cached: undefined,
          statuslineMtimeMs,
        });
        return yield* fallback;
      }),
    );
  },
);

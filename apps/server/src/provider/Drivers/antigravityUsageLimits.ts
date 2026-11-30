import type { ServerProviderUsageLimits, ServerProviderUsageWindow } from "@t3tools/contracts";
import { clampPercent, makeUsageLimits } from "@t3tools/provider-core/server/usageLimits";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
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

/**
 * Live quota from the user's own agy sign-in; print mode has no `--gemini-dir`.
 * Undefined when agy is signed out, too old for `/usage`, or slow.
 */
export const readAntigravityUsageCommand = Effect.fn("readAntigravityUsageCommand")(function* (
  executablePath: string,
  env: NodeJS.ProcessEnv,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  return yield* spawner
    .string(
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
        { env, extendEnv: false, stdin: "ignore", stderr: "ignore" },
      ),
    )
    .pipe(
      Effect.timeout("15 seconds"),
      Effect.flatMap((stdout) =>
        Effect.map(DateTime.now, (now) => antigravityUsageCommandToLimits(stdout, now)),
      ),
      Effect.orElseSucceed(() => undefined),
    );
});

/** Undefined when the status line has not saved a reading on this machine. */
export const readAntigravityStatuslineLimits = Effect.fn("readAntigravityStatuslineLimits")(
  function* (userHome: string) {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    return yield* fileSystem
      .readFileString(path.join(userHome, ".gemini", "antigravity-cli", "statusline-quota.json"))
      .pipe(
        Effect.map((text) =>
          decodeQuota(text).pipe(
            Option.flatMapNullishOr(antigravityStatuslineQuotaToLimits),
            Option.getOrUndefined,
          ),
        ),
        Effect.orElseSucceed(() => undefined),
      );
  },
);

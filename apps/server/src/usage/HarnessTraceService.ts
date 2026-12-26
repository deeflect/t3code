import {
  HarnessTraceSummary,
  type HarnessTraceSummaryInput,
} from "@t3tools/contracts/harnessTrace";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveCommandPath } from "@t3tools/shared/shell";
import * as Cache from "effect/Cache";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as ProcessRunner from "../processRunner.ts";

const fields = HarnessTraceSummary.fields;
const metrics = fields.friction.schema.fields;
const cacheWrite = { cacheWriteTok: "cache_write_tok" } as const;
const promptKeys = {
  avgTurns: "avg_turns",
  avgBurn: "avg_burn",
  errPct: "err_pct",
  bustPct: "bust_pct",
} as const;

const decodeReport = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      days: fields.days,
      harnesses: Schema.Array(
        Schema.Struct({
          harness: Schema.String,
          turns: Schema.Int,
          input_tok: Schema.Int,
          cache_read_tok: Schema.Int,
          cache_write_5m_tok: Schema.Int,
          cache_write_1h_tok: Schema.Int,
          busts: Schema.Int,
        }),
      ),
      bust_breakdown: Schema.Array(
        fields.bustBreakdown.value.pipe(
          Schema.encodeKeys({ ...cacheWrite, sharePct: "share_pct" }),
        ),
      ),
      top_tools: Schema.Array(
        fields.topTools.value.pipe(
          Schema.encodeKeys({
            avgDeltaTok: "avg_delta_tok",
            totalDeltaTok: "total_delta_tok",
            maxDeltaTok: "max_delta_tok",
          }),
        ),
      ),
      duplicate_reads: Schema.Array(
        fields.duplicateReads.value.pipe(Schema.encodeKeys({ totalDeltaTok: "total_delta_tok" })),
      ),
      worst_sessions: Schema.Array(
        fields.worstSessions.value.pipe(
          Schema.encodeKeys({ ...cacheWrite, cacheHitPct: "cache_hit_pct" }),
        ),
      ),
      live_counts: fields.liveCounts,
    }),
  ),
);

const decodeRetro = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      days: fields.days,
      harness_length_matrix: Schema.Array(
        metrics.harnessLengthMatrix.value.pipe(
          Schema.encodeKeys({ ...promptKeys, intPct: "int_pct" }),
        ),
      ),
      session_depth: Schema.Array(
        metrics.sessionDepth.value.pipe(
          Schema.encodeKeys({ ...promptKeys, avgChars: "avg_chars", compactPct: "compact_pct" }),
        ),
      ),
      permission_requests: Schema.Array(
        metrics.permissionRequests.value.pipe(Schema.encodeKeys({ avgWaitS: "avg_wait_s" })),
      ),
      repeated_count: metrics.repeatedCount,
      repeated_total_burn: metrics.repeatedTotalBurn,
      after_interrupt_count: metrics.afterInterruptCount,
      after_interrupt_burn: metrics.afterInterruptBurn,
      one_shot_win_count: metrics.oneShotWinCount,
    }),
  ),
);

const stores = new Set([
  "prompts",
  "live_events",
  "otel_events",
  "proxy_traces",
  "harness_errors",
  "quota_samples",
  "t3_events",
]);
const basename = (value: string) =>
  value.split(/[/\\]/).filter(Boolean).at(-1)?.slice(0, 255) || "?";
const identifier = (value: string) => (/^[\w.:-]{1,160}$/.test(value) ? value : "?");

function unavailable(days: number): HarnessTraceSummary {
  return {
    days,
    available: false,
    harnesses: [],
    bustBreakdown: [],
    topTools: [],
    duplicateReads: [],
    worstSessions: [],
    liveCounts: {},
  };
}

export class HarnessTraceService extends Context.Service<
  HarnessTraceService,
  {
    readonly getSummary: (
      input: typeof HarnessTraceSummaryInput.Type,
    ) => Effect.Effect<HarnessTraceSummary>;
  }
>()("t3/usage/HarnessTraceService") {}

const make = Effect.gen(function* () {
  const runner = yield* ProcessRunner.ProcessRunner;
  const path = yield* Path.Path;
  const bin = path.join(yield* HostProcess.HomeDirectory, ".local", "bin");
  const candidates = [
    path.join(bin, "traka"),
    "traka",
    path.join(bin, "herdr-trace"),
    "herdr-trace",
    path.join(bin, "harness-trace"),
    "harness-trace",
  ];
  const lookup = Effect.fn("HarnessTraceService.lookup")(
    function* (days: number) {
      let command: string | null = null;
      for (const candidate of candidates) {
        command = yield* resolveCommandPath(candidate);
        if (command !== null) break;
      }
      if (command === null) return unavailable(days);
      const read = (operation: "report" | "retro") =>
        runner
          .run({
            command,
            args: [
              operation,
              "--days",
              String(days),
              "--json",
              ...(operation === "retro" ? ["--aggregates-only"] : []),
            ],
            timeout: "5 seconds",
            maxOutputBytes: 128 * 1024,
          })
          .pipe(
            Effect.flatMap((output) =>
              output.code === 0 &&
              !output.timedOut &&
              !output.stdoutTruncated &&
              !output.stdoutInvalidUtf8
                ? Effect.succeed(output.stdout)
                : Effect.fail("unavailable" as const),
            ),
          );
      const [report, retro] = yield* Effect.all(
        [
          read("report").pipe(Effect.flatMap(decodeReport)),
          read("retro").pipe(Effect.flatMap(decodeRetro)),
        ],
        { concurrency: 2 },
      );
      if (report.days !== days || retro.days !== days) return unavailable(days);
      return {
        available: true,
        generatedAt: DateTime.formatIso(yield* DateTime.now),
        days,
        harnesses: report.harnesses.map((h) => {
          const writes = h.cache_write_5m_tok + h.cache_write_1h_tok;
          return {
            harness: identifier(h.harness),
            turns: h.turns,
            busts: h.busts,
            cacheWriteTok: writes,
            cacheHitPct:
              (100 * h.cache_read_tok) / Math.max(1, h.input_tok + writes + h.cache_read_tok),
          };
        }),
        bustBreakdown: report.bust_breakdown.map((row) => ({
          ...row,
          reason: identifier(row.reason),
        })),
        topTools: report.top_tools.map((row) => ({ ...row, tool: identifier(row.tool) })),
        duplicateReads: report.duplicate_reads.map((row) => ({
          ...row,
          basename: row.basename && basename(row.basename),
        })),
        worstSessions: report.worst_sessions.map((row) => ({
          ...row,
          harness: identifier(row.harness),
          project: basename(row.project),
        })),
        liveCounts: Object.fromEntries(
          Object.entries(report.live_counts).filter(([key, n]) => stores.has(key) && n > 0),
        ),
        friction: {
          harnessLengthMatrix: retro.harness_length_matrix.map((row) => ({
            ...row,
            harness: identifier(row.harness),
          })),
          sessionDepth: retro.session_depth,
          permissionRequests: retro.permission_requests.map((row) => ({
            ...row,
            harness: identifier(row.harness),
            tool: identifier(row.tool),
          })),
          repeatedCount: retro.repeated_count,
          repeatedTotalBurn: retro.repeated_total_burn,
          afterInterruptCount: retro.after_interrupt_count,
          afterInterruptBurn: retro.after_interrupt_burn,
          oneShotWinCount: retro.one_shot_win_count,
        },
      } satisfies HarnessTraceSummary;
    },
    (effect, days) =>
      effect.pipe(
        Effect.timeout("5 seconds"),
        Effect.orElseSucceed(() => unavailable(days)),
      ),
  );
  const cache = yield* Cache.make({ capacity: 90, timeToLive: "30 seconds", lookup });
  return HarnessTraceService.of({
    getSummary: Effect.fn("HarnessTraceService.getSummary")(function* ({ days }) {
      return yield* Cache.get(cache, days);
    }),
  });
});

export const layer = Layer.effect(HarnessTraceService, make);

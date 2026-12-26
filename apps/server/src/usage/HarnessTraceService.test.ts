import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as TestClock from "effect/testing/TestClock";

import * as ProcessRunner from "../processRunner.ts";
import * as HarnessTraceService from "./HarnessTraceService.ts";

const report = {
  days: 7,
  harnesses: [
    {
      harness: "claude",
      turns: 12,
      input_tok: 25,
      cache_read_tok: 50,
      cache_write_5m_tok: 10,
      cache_write_1h_tok: 15,
      busts: 2,
    },
  ],
  bust_breakdown: [{ reason: "ttl_gap", count: 2, cache_write_tok: 25, share_pct: 100 }],
  top_tools: [
    { tool: "Read", calls: 2, avg_delta_tok: 11, total_delta_tok: 22, max_delta_tok: 15 },
  ],
  duplicate_reads: [
    {
      path: "/private/project/file.ts",
      basename: "/private/project/file.ts",
      reads: 2,
      total_delta_tok: 22,
    },
  ],
  worst_sessions: [
    {
      harness: "claude",
      project: "C:\\private\\demo",
      session_id: "private-session",
      turns: 9,
      busts: 2,
      cache_write_tok: 25,
      cache_hit_pct: 50,
    },
  ],
  live_counts: { prompts: 3, otel_events: 0, "private-store": 1 },
};

const retro = {
  days: 7,
  harness_length_matrix: [
    {
      harness: "claude",
      bucket: "1.tiny(<40)",
      prompts: 9,
      avg_turns: 2,
      avg_burn: 1,
      err_pct: 1,
      bust_pct: 2,
      int_pct: 3,
    },
  ],
  session_depth: [
    {
      depth: "1.opener(0)",
      prompts: 9,
      avg_chars: 32,
      avg_turns: 2,
      avg_burn: 1,
      err_pct: 1,
      bust_pct: 2,
      compact_pct: 3,
      prompt: "private-text",
    },
  ],
  permission_requests: [
    { harness: "claude", tool: "Read", requests: 3, avg_wait_s: null, prompt: "private-text" },
  ],
  repeated_prompts: [{ prompt: "private-text" }],
  repeated_count: 24,
  repeated_total_burn: 50,
  after_interrupt_count: 10,
  after_interrupt_burn: 13,
  one_shot_win_count: 11,
};

const fixture = Effect.fnUntraced(function* (
  mode: "ok" | "missing" | "timeout" | "invalid",
  options?: {
    readonly localBins?: ReadonlyArray<string>;
    readonly pathBins?: ReadonlyArray<string>;
  },
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = yield* fs.makeTempDirectoryScoped({ prefix: "t3-harness-trace-" });
  const bin = path.join(home, ".local", "bin");
  yield* fs.makeDirectory(bin, { recursive: true });
  const localBins = options?.localBins ?? (mode === "missing" ? [] : ["harness-trace"]);
  for (const name of localBins) {
    yield* fs.writeFileString(path.join(bin, name), "", { mode: 0o755 });
  }
  let pathEnv = "";
  if (options?.pathBins && options.pathBins.length > 0) {
    const extraBin = path.join(home, "extra-bin");
    yield* fs.makeDirectory(extraBin, { recursive: true });
    for (const name of options.pathBins) {
      yield* fs.writeFileString(path.join(extraBin, name), "", { mode: 0o755 });
    }
    pathEnv = extraBin;
  }
  const calls: ProcessRunner.ProcessRunInput[] = [];
  const service = yield* HarnessTraceService.HarnessTraceService.pipe(
    Effect.provide(HarnessTraceService.layer),
    Effect.provideService(HostProcess.HomeDirectory, home),
    Effect.provideService(HostProcess.Environment, { PATH: pathEnv }),
    Effect.provideService(ProcessRunner.ProcessRunner, {
      run: (input) => {
        calls.push(input);
        return Effect.succeed({
          code: ChildProcessSpawner.ExitCode(0),
          stdout:
            mode === "invalid" ? "{}" : JSON.stringify(input.args[0] === "retro" ? retro : report),
          stderr: "",
          stdoutTruncated: false,
          stderrTruncated: false,
          stdoutInvalidUtf8: false,
          stderrInvalidUtf8: false,
          timedOut: mode === "timeout",
        });
      },
    }),
  );
  return { service, calls, home, path };
}, Effect.provide(NodeServices.layer));

it.effect("caches sanitized aggregates by window and expires the entry", () =>
  Effect.gen(function* () {
    const { service, calls } = yield* fixture("ok");
    const first = yield* service.getSummary({ days: 7 });
    expect(first).toMatchObject({
      available: true,
      harnesses: [{ turns: 12, cacheHitPct: 50, cacheWriteTok: 25 }],
      bustBreakdown: [{ count: 2 }],
      topTools: [{ totalDeltaTok: 22 }],
      duplicateReads: [{ basename: "file.ts" }],
      worstSessions: [{ project: "demo" }],
      liveCounts: { prompts: 3 },
      friction: {
        repeatedCount: 24,
        afterInterruptCount: 10,
        oneShotWinCount: 11,
        sessionDepth: [{ avgBurn: 1 }],
      },
    });
    expect(first.liveCounts).toEqual({ prompts: 3 });
    expect(JSON.stringify(first)).not.toContain("private");
    expect(yield* service.getSummary({ days: 7 })).toEqual(first);
    expect(calls).toHaveLength(2);
    expect(calls.map((call) => call.args)).toContainEqual([
      "retro",
      "--days",
      "7",
      "--json",
      "--aggregates-only",
    ]);
    expect((yield* service.getSummary({ days: 1 })).available).toBe(false);
    yield* TestClock.adjust("31 seconds");
    expect((yield* service.getSummary({ days: 7 })).available).toBe(true);
    expect(calls).toHaveLength(6);
  }),
);

it.effect.each(["missing", "timeout", "invalid"] as const)(
  "hides an unavailable collector (%s)",
  (mode) =>
    Effect.gen(function* () {
      const { service, calls } = yield* fixture(mode);
      expect(yield* service.getSummary({ days: 7 })).toEqual({
        days: 7,
        available: false,
        harnesses: [],
        bustBreakdown: [],
        topTools: [],
        worstSessions: [],
        duplicateReads: [],
        liveCounts: {},
      });
      if (mode === "missing") expect(calls).toHaveLength(0);
    }),
);

it.effect("prefers traka in ~/.local/bin over legacy herdr-trace and harness-trace", () =>
  Effect.gen(function* () {
    const { service, calls, home, path } = yield* fixture("ok", {
      localBins: ["traka", "herdr-trace", "harness-trace"],
    });
    expect((yield* service.getSummary({ days: 7 })).available).toBe(true);
    expect(calls[0]?.command).toBe(path.join(home, ".local", "bin", "traka"));
  }),
);

it.effect("prefers traka on PATH over legacy herdr-trace and harness-trace in ~/.local/bin", () =>
  Effect.gen(function* () {
    const { service, calls, home, path } = yield* fixture("ok", {
      localBins: ["herdr-trace", "harness-trace"],
      pathBins: ["traka"],
    });
    expect((yield* service.getSummary({ days: 7 })).available).toBe(true);
    expect(calls[0]?.command).toBe(path.join(home, "extra-bin", "traka"));
  }),
);

it.effect("falls back to herdr-trace before harness-trace when traka is absent", () =>
  Effect.gen(function* () {
    const { service, calls, home, path } = yield* fixture("ok", {
      localBins: ["herdr-trace", "harness-trace"],
    });
    expect((yield* service.getSummary({ days: 7 })).available).toBe(true);
    expect(calls[0]?.command).toBe(path.join(home, ".local", "bin", "herdr-trace"));
  }),
);

// oxlint-disable effecttsgo/node-builtin-import -- tests inspect local harness bridge temp files directly.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import {
  NodeId,
  ProviderThreadId,
  ProviderTurnId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "@effect/vitest";

import {
  appendLocalTelemetryEvent,
  appendLocalToolTrace,
  appendLocalUsageLimitsTrace,
  mirrorClaudeUsageLimits,
} from "./LocalHarnessBridge.ts";

describe("LocalHarnessBridge", () => {
  it("appends local telemetry NDJSON events", async () => {
    const dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-local-bridge-"));
    try {
      const logPath = NodePath.join(dir, "t3-events.ndjson");
      await appendLocalTelemetryEvent(
        "mcp.delegated_task.finished",
        { callerProvider: "antigravity", targetProvider: "codex", crossProvider: true },
        logPath,
      );
      const lines = (await NodeFSP.readFile(logPath, "utf8")).trim().split("\n");
      expect(lines).toHaveLength(1);
      const parsed = JSON.parse(lines[0]!);
      expect(parsed.event).toBe("mcp.delegated_task.finished");
      expect(parsed.properties).toEqual({
        callerProvider: "antigravity",
        targetProvider: "codex",
        crossProvider: true,
      });
    } finally {
      await NodeFSP.rm(dir, { recursive: true, force: true });
    }
  });

  it("merges Claude SDK windows into claude-limits.json preserving untouched windows", async () => {
    const dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-claude-limits-"));
    try {
      const filePath = NodePath.join(dir, "claude-limits.json");
      await NodeFSP.writeFile(
        filePath,
        JSON.stringify({
          updated_at: 1_700_000_000,
          session_id: "sess-1",
          windows: [{ label: "7d", left: 80, resets_at: 1_700_500_000 }],
          window_observed: { "7d": 1_700_000_000 },
        }),
      );

      const wrote = await mirrorClaudeUsageLimits(
        [
          {
            id: "five_hour",
            kind: "session",
            label: "Session",
            windowDurationMins: 300,
            usedPercent: 12.5,
            resetsAt: "2026-11-30T20:00:00.000Z",
          },
          {
            id: "seven_day_fable",
            kind: "weekly",
            label: "Weekly · Fable",
            windowDurationMins: 10080,
            usedPercent: 22,
            resetsAt: "2026-12-06T00:00:00.000Z",
          },
        ],
        "2026-11-30T18:00:00.000Z",
        filePath,
      );
      expect(wrote).toBe(true);

      const merged = JSON.parse(await NodeFSP.readFile(filePath, "utf8"));
      expect(merged.session_id).toBe("sess-1");
      expect(merged.windows).toEqual([
        { label: "7d", left: 80, resets_at: 1_700_500_000 },
        { label: "5h", left: 87.5, resets_at: 1_796_068_800 },
        { label: "Fable 7d", left: 78, resets_at: 1_796_515_200 },
      ]);
      expect(merged.window_observed["5h"]).toBe(1_796_061_600);
      expect(merged.window_observed["Fable 7d"]).toBe(1_796_061_600);
    } finally {
      await NodeFSP.rm(dir, { recursive: true, force: true });
    }
  });

  it("writes local-only tool-call and usage-limits traces with ids and timings", async () => {
    const dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-local-traces-"));
    try {
      const logPath = NodePath.join(dir, "t3-events.ndjson");
      const startedAt = DateTime.makeUnsafe("2026-11-30T18:00:00.000Z");
      const completedAt = DateTime.makeUnsafe("2026-11-30T18:00:02.500Z");
      await appendLocalToolTrace(
        "grok",
        {
          id: TurnItemId.make("item-1"),
          threadId: ThreadId.make("thread-1"),
          runId: RunId.make("run-1"),
          nodeId: NodeId.make("node-1"),
          providerThreadId: ProviderThreadId.make("pthread-1"),
          providerTurnId: ProviderTurnId.make("pturn-1"),
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 1,
          status: "completed",
          title: "Run tests",
          startedAt,
          completedAt,
          updatedAt: completedAt,
          type: "command_execution",
          input: "vp test run foo",
          output: "1 passed",
          exitCode: 1,
        },
        logPath,
      );
      await appendLocalUsageLimitsTrace(
        "antigravity",
        "antigravity",
        {
          checkedAt: "2026-11-30T18:01:00.000Z",
          windows: [
            {
              id: "gemini_5h",
              kind: "session",
              label: "Gemini 5h",
              windowDurationMins: 300,
              usedPercent: 35,
              resetsAt: "2026-11-30T22:00:00.000Z",
            },
          ],
        },
        logPath,
      );

      const events = (await NodeFSP.readFile(logPath, "utf8"))
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      expect(events).toHaveLength(2);
      expect(events[0].event).toBe("provider.tool.trace");
      expect(events[0].properties).toMatchObject({
        driver: "grok",
        threadId: "thread-1",
        providerThreadId: "pthread-1",
        providerTurnId: "pturn-1",
        itemId: "item-1",
        toolName: "command_execution",
        isError: true,
        durationMs: 2500,
        argBytes: 15,
        resultBytes: 8,
      });
      expect(events[1].event).toBe("provider.usage_limits.trace");
      expect(events[1].properties).toEqual({
        driver: "antigravity",
        instanceId: "antigravity",
        checkedAt: "2026-11-30T18:01:00.000Z",
        windows: [
          {
            id: "gemini_5h",
            label: "Gemini 5h",
            usedPercent: 35,
            leftPercent: 65,
            resetsAt: "2026-11-30T22:00:00.000Z",
          },
        ],
      });

      // Identical windows within 5m are deduped; changed windows or >=5m heartbeats still write.
      await appendLocalUsageLimitsTrace(
        "antigravity",
        "antigravity",
        {
          checkedAt: "2026-11-30T18:02:00.000Z",
          windows: [
            {
              id: "gemini_5h",
              kind: "session",
              label: "Gemini 5h",
              windowDurationMins: 300,
              usedPercent: 35,
              resetsAt: "2026-11-30T22:00:00.000Z",
            },
          ],
        },
        logPath,
      );
      await appendLocalUsageLimitsTrace(
        "antigravity",
        "antigravity",
        {
          checkedAt: "2026-11-30T18:02:30.000Z",
          windows: [
            {
              id: "gemini_5h",
              kind: "session",
              label: "Gemini 5h",
              windowDurationMins: 300,
              usedPercent: 36,
              resetsAt: "2026-11-30T22:00:00.000Z",
            },
          ],
        },
        logPath,
      );
      const afterDedupe = (await NodeFSP.readFile(logPath, "utf8")).trim().split("\n");
      expect(afterDedupe).toHaveLength(3);
    } finally {
      await NodeFSP.rm(dir, { recursive: true, force: true });
    }
  });
});

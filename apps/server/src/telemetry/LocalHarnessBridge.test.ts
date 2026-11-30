// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { describe, expect, it } from "@effect/vitest";

import { appendLocalTelemetryEvent, mirrorClaudeUsageLimits } from "./LocalHarnessBridge.ts";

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
});

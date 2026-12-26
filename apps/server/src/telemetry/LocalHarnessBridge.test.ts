// oxlint-disable effecttsgo/node-builtin-import -- tests inspect local harness bridge temp files directly.
import * as NodeFS from "node:fs";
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

const ENV_KEYS = [
  "HOME",
  "XDG_STATE_HOME",
  "AGENT_STACK_STATE_DIR",
  "T3CODE_LOCAL_TELEMETRY_LOG",
  "AGENT_STACK_CLAUDE_LIMITS_PATH",
  "HERTHRUDA_CLAUDE_LIMITS_PATH",
  "VITEST",
  "NODE_ENV",
] as const;

async function withEnv(
  overrides: Partial<Record<(typeof ENV_KEYS)[number], string | undefined>>,
  run: () => Promise<void>,
): Promise<void> {
  const saved = new Map<string, string | undefined>();
  for (const key of ENV_KEYS) {
    saved.set(key, process.env[key]);
    if (Object.hasOwn(overrides, key)) {
      const value = overrides[key];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
  try {
    await run();
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

const SAMPLE_CLAUDE_WINDOW = {
  id: "five_hour",
  kind: "session" as const,
  label: "Session",
  windowDurationMins: 300,
  usedPercent: 25,
  resetsAt: "2026-11-30T20:00:00.000Z",
};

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

  it("no-ops telemetry writes for standalone users with no override and no existing stack dir", async () => {
    const home = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-standalone-home-"));
    try {
      await withEnv(
        {
          HOME: home,
          XDG_STATE_HOME: undefined,
          AGENT_STACK_STATE_DIR: undefined,
          T3CODE_LOCAL_TELEMETRY_LOG: undefined,
          VITEST: undefined,
          NODE_ENV: undefined,
        },
        async () => {
          await appendLocalTelemetryEvent("standalone.noop", { ok: true });
          expect(NodeFS.existsSync(NodePath.join(home, ".local"))).toBe(false);
        },
      );
    } finally {
      await NodeFSP.rm(home, { recursive: true, force: true });
    }
  });

  it("resolves telemetry log priority: override > agent-stack > traka > harness-trace", async () => {
    const home = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-stack-priority-"));
    try {
      const legacyDir = NodePath.join(home, ".local", "share", "harness-trace");
      const trakaDir = NodePath.join(home, ".local", "share", "traka");
      const defaultStackDir = NodePath.join(home, ".local", "state", "agent-stack");
      const xdgStateHome = NodePath.join(home, "xdg-state");
      const xdgStackDir = NodePath.join(xdgStateHome, "agent-stack");
      const customStackDir = NodePath.join(home, "custom-stack");

      const baseEnv = {
        HOME: home,
        XDG_STATE_HOME: undefined,
        AGENT_STACK_STATE_DIR: undefined,
        T3CODE_LOCAL_TELEMETRY_LOG: undefined,
        VITEST: undefined,
        NODE_ENV: undefined,
      };

      // 1. Falls back to harness-trace when only harness-trace exists.
      await NodeFSP.mkdir(legacyDir, { recursive: true });
      await withEnv(baseEnv, async () => {
        await appendLocalTelemetryEvent("ev.legacy");
      });
      expect(NodeFS.existsSync(NodePath.join(legacyDir, "t3-events.ndjson"))).toBe(true);

      // 2. Falls back to traka before harness-trace when traka exists.
      await NodeFSP.mkdir(trakaDir, { recursive: true });
      await withEnv(baseEnv, async () => {
        await appendLocalTelemetryEvent("ev.traka");
      });
      expect(NodeFS.existsSync(NodePath.join(trakaDir, "t3-events.ndjson"))).toBe(true);

      // 3. Uses default ~/.local/state/agent-stack/events.ndjson when agent-stack exists.
      await NodeFSP.mkdir(defaultStackDir, { recursive: true });
      await withEnv(baseEnv, async () => {
        await appendLocalTelemetryEvent("ev.default-stack");
      });
      expect(NodeFS.existsSync(NodePath.join(defaultStackDir, "events.ndjson"))).toBe(true);

      // 4. Respects XDG_STATE_HOME/agent-stack.
      await NodeFSP.mkdir(xdgStackDir, { recursive: true });
      await withEnv({ ...baseEnv, XDG_STATE_HOME: xdgStateHome }, async () => {
        await appendLocalTelemetryEvent("ev.xdg-stack");
      });
      expect(NodeFS.existsSync(NodePath.join(xdgStackDir, "events.ndjson"))).toBe(true);

      // 5. Respects AGENT_STACK_STATE_DIR over XDG_STATE_HOME.
      await NodeFSP.mkdir(customStackDir, { recursive: true });
      await withEnv(
        { ...baseEnv, XDG_STATE_HOME: xdgStateHome, AGENT_STACK_STATE_DIR: customStackDir },
        async () => {
          await appendLocalTelemetryEvent("ev.custom-stack");
        },
      );
      expect(NodeFS.existsSync(NodePath.join(customStackDir, "events.ndjson"))).toBe(true);

      // 6. Respects T3CODE_LOCAL_TELEMETRY_LOG override even if parent dir does not exist yet.
      const overridePath = NodePath.join(home, "explicit", "nested", "custom.ndjson");
      await withEnv(
        {
          ...baseEnv,
          AGENT_STACK_STATE_DIR: customStackDir,
          T3CODE_LOCAL_TELEMETRY_LOG: overridePath,
        },
        async () => {
          await appendLocalTelemetryEvent("ev.override");
        },
      );
      expect(NodeFS.existsSync(overridePath)).toBe(true);
    } finally {
      await NodeFSP.rm(home, { recursive: true, force: true });
    }
  });

  it("mirrors claude-limits.json to agent-stack by default and gates missing dirs unless env-overridden", async () => {
    const home = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-claude-stack-"));
    try {
      const legacyHerthrudaDir = NodePath.join(home, "Library", "Application Support", "Herthruda");
      await NodeFSP.mkdir(legacyHerthrudaDir, { recursive: true });

      const baseEnv = {
        HOME: home,
        XDG_STATE_HOME: undefined,
        AGENT_STACK_STATE_DIR: undefined,
        AGENT_STACK_CLAUDE_LIMITS_PATH: undefined,
        HERTHRUDA_CLAUDE_LIMITS_PATH: undefined,
        VITEST: undefined,
        NODE_ENV: undefined,
      };

      // Does NOT fall back to dead Herthruda default, and no-ops when agent-stack dir is absent.
      await withEnv(baseEnv, async () => {
        const wrote = await mirrorClaudeUsageLimits([SAMPLE_CLAUDE_WINDOW]);
        expect(wrote).toBe(false);
      });
      expect(NodeFS.existsSync(NodePath.join(legacyHerthrudaDir, "claude-limits.json"))).toBe(
        false,
      );
      expect(NodeFS.existsSync(NodePath.join(home, ".local", "state", "agent-stack"))).toBe(false);

      // Writes to ${agentStackDir}/claude-limits.json when agent-stack dir exists.
      const stackDir = NodePath.join(home, ".local", "state", "agent-stack");
      await NodeFSP.mkdir(stackDir, { recursive: true });
      await withEnv(baseEnv, async () => {
        const wrote = await mirrorClaudeUsageLimits([SAMPLE_CLAUDE_WINDOW]);
        expect(wrote).toBe(true);
      });
      expect(NodeFS.existsSync(NodePath.join(stackDir, "claude-limits.json"))).toBe(true);

      // Honors explicit AGENT_STACK_CLAUDE_LIMITS_PATH over HERTHRUDA_CLAUDE_LIMITS_PATH and creates parent dir.
      const agentStackLimits = NodePath.join(home, "new-agent-stack", "claude-limits.json");
      const legacyLimits = NodePath.join(home, "new-legacy", "claude-limits.json");
      await withEnv(
        {
          ...baseEnv,
          AGENT_STACK_CLAUDE_LIMITS_PATH: agentStackLimits,
          HERTHRUDA_CLAUDE_LIMITS_PATH: legacyLimits,
        },
        async () => {
          const wrote = await mirrorClaudeUsageLimits([SAMPLE_CLAUDE_WINDOW]);
          expect(wrote).toBe(true);
        },
      );
      expect(NodeFS.existsSync(agentStackLimits)).toBe(true);
      expect(NodeFS.existsSync(legacyLimits)).toBe(false);

      // Honors legacy HERTHRUDA_CLAUDE_LIMITS_PATH when explicitly set in env.
      await withEnv({ ...baseEnv, HERTHRUDA_CLAUDE_LIMITS_PATH: legacyLimits }, async () => {
        const wrote = await mirrorClaudeUsageLimits([SAMPLE_CLAUDE_WINDOW]);
        expect(wrote).toBe(true);
      });
      expect(NodeFS.existsSync(legacyLimits)).toBe(true);
    } finally {
      await NodeFSP.rm(home, { recursive: true, force: true });
    }
  });
});

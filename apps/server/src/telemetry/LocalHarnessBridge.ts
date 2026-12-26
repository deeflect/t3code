// oxlint-disable effecttsgo/node-builtin-import -- fire-and-forget local file bridge called outside Effect service layers.
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import type { OrchestrationV2TurnItem } from "@t3tools/contracts/orchestrationV2";
import type {
  ServerProviderUsageLimits,
  ServerProviderUsageWindow,
} from "@t3tools/contracts/providerUsageLimits";
import * as DateTime from "effect/DateTime";

interface HerdtrudeWindow {
  readonly label: string;
  readonly left: number | null;
  readonly resets_at: number | null;
}

interface HerdtrudeClaudeLimits {
  readonly updated_at: number;
  readonly session_id?: string | null;
  readonly model?: string | null;
  readonly windows: ReadonlyArray<HerdtrudeWindow>;
  readonly window_observed: Readonly<Record<string, number>>;
}

function agentStackStateDir(): string {
  const override = process.env.AGENT_STACK_STATE_DIR?.trim();
  if (override) return override;
  const xdgStateHome = process.env.XDG_STATE_HOME?.trim();
  if (xdgStateHome) return NodePath.join(xdgStateHome, "agent-stack");
  return NodePath.join(NodeOS.homedir(), ".local", "state", "agent-stack");
}

function defaultTelemetryLogPath(): string | null {
  const override = process.env.T3CODE_LOCAL_TELEMETRY_LOG?.trim();
  if (override) return override;
  if (process.env.VITEST || process.env.NODE_ENV === "test") return null;
  const agentStackDir = agentStackStateDir();
  if (NodeFS.existsSync(agentStackDir)) {
    return NodePath.join(agentStackDir, "events.ndjson");
  }
  const shareDir = NodePath.join(NodeOS.homedir(), ".local", "share");
  const trakaDir = NodePath.join(shareDir, "traka");
  if (NodeFS.existsSync(trakaDir)) {
    return NodePath.join(trakaDir, "t3-events.ndjson");
  }
  const legacyDir = NodePath.join(shareDir, "harness-trace");
  if (NodeFS.existsSync(legacyDir)) {
    return NodePath.join(legacyDir, "t3-events.ndjson");
  }
  return null;
}

function defaultClaudeLimitsTarget(): { readonly path: string; readonly explicit: boolean } | null {
  const override =
    process.env.AGENT_STACK_CLAUDE_LIMITS_PATH?.trim() ||
    process.env.HERTHRUDA_CLAUDE_LIMITS_PATH?.trim();
  if (override) return { path: override, explicit: true };
  if (process.env.VITEST || process.env.NODE_ENV === "test") return null;
  const agentStackDir = agentStackStateDir();
  if (!NodeFS.existsSync(agentStackDir)) return null;
  return { path: NodePath.join(agentStackDir, "claude-limits.json"), explicit: false };
}

/** Local-only append of T3 orchestration/turn metadata beside herdr-trace's DB; never touches the network. */
export async function appendLocalTelemetryEvent(
  event: string,
  properties?: Readonly<Record<string, unknown>>,
  filePath = defaultTelemetryLogPath(),
): Promise<void> {
  if (!filePath) return;
  try {
    await NodeFSP.mkdir(NodePath.dirname(filePath), { recursive: true, mode: 0o700 });
    const line = `${JSON.stringify({
      ts: DateTime.formatIso(DateTime.nowUnsafe()),
      event,
      ...(properties ? { properties } : {}),
    })}\n`;
    await NodeFSP.appendFile(filePath, line, { encoding: "utf8", mode: 0o600 });
  } catch {
    // Best-effort local log; never fail a server turn.
  }
}

export type LocalTraceToolItem = Extract<
  OrchestrationV2TurnItem,
  {
    readonly type:
      | "command_execution"
      | "file_change"
      | "file_search"
      | "web_search"
      | "dynamic_tool";
  }
>;

export function isLocalTraceToolItem(item: OrchestrationV2TurnItem): item is LocalTraceToolItem {
  return (
    item.type === "command_execution" ||
    item.type === "file_change" ||
    item.type === "file_search" ||
    item.type === "web_search" ||
    item.type === "dynamic_tool"
  );
}

function byteSizeOf(value: unknown): number {
  if (value === undefined || value === null) return 0;
  if (typeof value === "string") return Buffer.byteLength(value, "utf8");
  try {
    return Buffer.byteLength(JSON.stringify(value), "utf8");
  } catch {
    return 0;
  }
}

/** Local-only tool-call metadata (with ids and timings) for herdr-trace; never sent to analytics. */
export function appendLocalToolTrace(
  driver: string,
  item: LocalTraceToolItem,
  filePath?: string | null,
): Promise<void> {
  const toolName =
    item.type === "dynamic_tool" ? (item.toolName ?? item.title ?? "dynamic_tool") : item.type;
  const isError =
    item.status === "failed" ||
    (item.type === "command_execution" &&
      (item.outputIndicatesFailure === true ||
        (item.exitCode !== undefined && item.exitCode !== 0)));
  const argBytes =
    item.type === "command_execution"
      ? byteSizeOf(item.input)
      : item.type === "file_change"
        ? byteSizeOf(item.fileName) + byteSizeOf(item.newStr)
        : item.type === "file_search"
          ? byteSizeOf(item.pattern)
          : item.type === "web_search"
            ? byteSizeOf(item.patterns)
            : byteSizeOf(item.input);
  const resultBytes =
    item.type === "command_execution"
      ? byteSizeOf(item.output)
      : item.type === "file_change"
        ? byteSizeOf(item.diffStr)
        : item.type === "file_search"
          ? byteSizeOf(item.results)
          : item.type === "web_search"
            ? byteSizeOf(item.results)
            : byteSizeOf(item.output);
  const durationMs =
    item.startedAt !== null && item.completedAt !== null
      ? Math.max(
          0,
          DateTime.toEpochMillis(item.completedAt) - DateTime.toEpochMillis(item.startedAt),
        )
      : null;
  return appendLocalTelemetryEvent(
    "provider.tool.trace",
    {
      driver,
      threadId: item.threadId,
      providerThreadId: item.providerThreadId,
      providerTurnId: item.providerTurnId,
      runId: item.runId,
      itemId: item.id,
      toolType: item.type,
      toolName,
      status: item.status,
      isError,
      startedAt: item.startedAt === null ? null : DateTime.formatIso(item.startedAt),
      completedAt: item.completedAt === null ? null : DateTime.formatIso(item.completedAt),
      durationMs,
      argBytes,
      resultBytes,
    },
    filePath,
  );
}

const USAGE_LIMITS_HEARTBEAT_MS = 5 * 60_000;
const lastUsageLimitsByKey = new Map<string, { readonly key: string; readonly atMs: number }>();

/** Local-only provider usage limits snapshot for herdr-trace across every driver; never sent to analytics. */
export function appendLocalUsageLimitsTrace(
  driver: string,
  instanceId: string,
  usageLimits: ServerProviderUsageLimits,
  filePath?: string | null,
): Promise<void> {
  const windows = usageLimits.windows
    .filter((window) => Number.isFinite(window.usedPercent))
    .map((window) => ({
      id: window.id,
      label: window.label,
      usedPercent: window.usedPercent,
      leftPercent: Math.max(0, Math.min(100, Math.round((100 - window.usedPercent) * 100) / 100)),
      resetsAt: window.resetsAt ?? null,
    }));
  if (windows.length === 0) return Promise.resolve();
  // Codex emits identical rate-limit windows on every turn with a fresh checkedAt; dedupe unchanged bursts.
  const target = filePath === undefined ? defaultTelemetryLogPath() : filePath;
  if (!target) return Promise.resolve();
  const dedupeKey = `${target}\0${driver}\0${instanceId}`;
  const fingerprint = JSON.stringify(windows);
  const parsedCheckedAt = Date.parse(usageLimits.checkedAt);
  const nowMs = Number.isFinite(parsedCheckedAt)
    ? parsedCheckedAt
    : DateTime.toEpochMillis(DateTime.nowUnsafe());
  const previous = lastUsageLimitsByKey.get(dedupeKey);
  if (
    previous !== undefined &&
    previous.key === fingerprint &&
    nowMs - previous.atMs >= 0 &&
    nowMs - previous.atMs < USAGE_LIMITS_HEARTBEAT_MS
  ) {
    return Promise.resolve();
  }
  lastUsageLimitsByKey.set(dedupeKey, { key: fingerprint, atMs: nowMs });
  return appendLocalTelemetryEvent(
    "provider.usage_limits.trace",
    {
      driver,
      instanceId,
      checkedAt: usageLimits.checkedAt,
      windows,
    },
    target,
  );
}

function mapClaudeWindowLabel(window: ServerProviderUsageWindow): string | null {
  if (window.id === "five_hour") return "5h";
  if (window.id === "seven_day") return "7d";
  if (window.id.startsWith("seven_day_")) {
    const scope = window.label.replace(/^Weekly\s*·\s*/i, "").trim();
    return scope ? `${scope} 7d` : null;
  }
  return null;
}

function toHerdtrudeWindow(window: ServerProviderUsageWindow): HerdtrudeWindow | null {
  const label = mapClaudeWindowLabel(window);
  if (!label || !Number.isFinite(window.usedPercent)) return null;
  const left = Math.max(0, Math.min(100, Math.round((100 - window.usedPercent) * 100) / 100));
  const parsedReset = window.resetsAt ? Date.parse(window.resetsAt) : Number.NaN;
  const resets_at =
    Number.isFinite(parsedReset) && parsedReset > 0 ? Math.floor(parsedReset / 1000) : null;
  return { label, left, resets_at };
}

/**
 * Mirrors T3's live Claude SDK usage limits into the shared `agent-stack` `claude-limits.json`
 * so local quota tools and `traka` stay current without terminal statusline.
 */
export async function mirrorClaudeUsageLimits(
  windows: ReadonlyArray<ServerProviderUsageWindow>,
  checkedAtIso?: string,
  filePath?: string | null,
): Promise<boolean> {
  if (windows.length === 0) return false;
  const target =
    filePath === undefined
      ? defaultClaudeLimitsTarget()
      : filePath
        ? { path: filePath, explicit: false }
        : null;
  if (!target) return false;
  const dir = NodePath.dirname(target.path);
  if (target.explicit) {
    try {
      await NodeFSP.mkdir(dir, { recursive: true, mode: 0o700 });
    } catch {
      return false;
    }
  } else if (!NodeFS.existsSync(dir)) {
    return false;
  }

  const incoming = windows
    .map(toHerdtrudeWindow)
    .filter((entry): entry is HerdtrudeWindow => entry !== null);
  if (incoming.length === 0) return false;

  const parsedChecked = checkedAtIso ? Date.parse(checkedAtIso) : Number.NaN;
  const nowMs = DateTime.toEpochMillis(DateTime.nowUnsafe());
  const nowSec = Math.floor((Number.isFinite(parsedChecked) ? parsedChecked : nowMs) / 1000);

  let existing: Partial<HerdtrudeClaudeLimits> = {};
  try {
    const raw = await NodeFSP.readFile(target.path, "utf8");
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === "object") {
      existing = parsed as Partial<HerdtrudeClaudeLimits>;
    }
  } catch {
    // Missing or unreadable prior cache starts clean.
  }

  const byLabel = new Map<string, HerdtrudeWindow>();
  for (const prev of existing.windows ?? []) {
    if (prev && typeof prev.label === "string") byLabel.set(prev.label, prev);
  }
  const observed: Record<string, number> = { ...existing.window_observed };
  for (const next of incoming) {
    byLabel.set(next.label, next);
    observed[next.label] = nowSec;
  }

  const payload: HerdtrudeClaudeLimits = {
    updated_at: Math.max(nowSec, typeof existing.updated_at === "number" ? existing.updated_at : 0),
    ...(existing.session_id ? { session_id: existing.session_id } : {}),
    ...(existing.model ? { model: existing.model } : {}),
    windows: [...byLabel.values()],
    window_observed: observed,
  };

  const tmpPath = `${target.path}.t3-${process.pid}-${nowMs}.tmp`;
  try {
    await NodeFSP.writeFile(tmpPath, `${JSON.stringify(payload)}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });
    await NodeFSP.rename(tmpPath, target.path);
    return true;
  } catch {
    await NodeFSP.rm(tmpPath, { force: true }).catch(() => {});
    return false;
  }
}

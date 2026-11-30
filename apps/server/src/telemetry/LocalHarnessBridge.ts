// @effect-diagnostics nodeBuiltinImport:off -- fire-and-forget local file bridge called outside Effect service layers.
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import type { ServerProviderUsageWindow } from "@t3tools/contracts";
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

function defaultTelemetryLogPath(): string | null {
  const override = process.env.T3CODE_LOCAL_TELEMETRY_LOG?.trim();
  if (override) return override;
  if (process.env.VITEST || process.env.NODE_ENV === "test") return null;
  return NodePath.join(NodeOS.homedir(), ".local", "share", "harness-trace", "t3-events.ndjson");
}

function defaultClaudeLimitsPath(): string | null {
  const override = process.env.HERTHRUDA_CLAUDE_LIMITS_PATH?.trim();
  if (override) return override;
  if (process.env.VITEST || process.env.NODE_ENV === "test") return null;
  return NodePath.join(
    NodeOS.homedir(),
    "Library",
    "Application Support",
    "Herthruda",
    "claude-limits.json",
  );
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
 * Mirrors T3's live Claude SDK usage limits into Herdtrude's `claude-limits.json` so
 * `herdtrude quota`, `quotacheck.py`, and `herdr-trace` stay current without terminal statusline.
 */
export async function mirrorClaudeUsageLimits(
  windows: ReadonlyArray<ServerProviderUsageWindow>,
  checkedAtIso?: string,
  filePath = defaultClaudeLimitsPath(),
): Promise<boolean> {
  if (!filePath || windows.length === 0) return false;
  const dir = NodePath.dirname(filePath);
  if (!NodeFS.existsSync(dir)) return false;

  const incoming = windows
    .map(toHerdtrudeWindow)
    .filter((entry): entry is HerdtrudeWindow => entry !== null);
  if (incoming.length === 0) return false;

  const parsedChecked = checkedAtIso ? Date.parse(checkedAtIso) : Number.NaN;
  const nowMs = DateTime.toEpochMillis(DateTime.nowUnsafe());
  const nowSec = Math.floor((Number.isFinite(parsedChecked) ? parsedChecked : nowMs) / 1000);

  let existing: Partial<HerdtrudeClaudeLimits> = {};
  try {
    const raw = await NodeFSP.readFile(filePath, "utf8");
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

  const tmpPath = `${filePath}.t3-${process.pid}-${nowMs}.tmp`;
  try {
    await NodeFSP.writeFile(tmpPath, `${JSON.stringify(payload)}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });
    await NodeFSP.rename(tmpPath, filePath);
    return true;
  } catch {
    await NodeFSP.rm(tmpPath, { force: true }).catch(() => {});
    return false;
  }
}

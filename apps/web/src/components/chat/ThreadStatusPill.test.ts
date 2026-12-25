import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { expect, it } from "vite-plus/test";

import { resolveThreadPromptCache, resolveThreadStatusLimits } from "./ThreadStatusPill";

const updatedAt = "2026-01-01T00:00:00Z";
const lastUsedAt = Date.parse(updatedAt);

function makeProvider(
  driver: string,
  windows: NonNullable<ServerProvider["usageLimits"]>["windows"],
): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make(driver),
    driver: ProviderDriverKind.make(driver),
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: updatedAt,
    models: [],
    slashCommands: [],
    skills: [],
    usageLimits: { checkedAt: updatedAt, windows },
  };
}

it("prefers the lifetime a provider reports over an estimate", () => {
  expect(
    resolveThreadPromptCache({ driver: "codex", updatedAt, promptCacheTtlMs: 300_000 }),
  ).toEqual({ kind: "exact", expiresAt: lastUsedAt + 300_000 });
});

it("estimates for drivers with cache thresholds and skips unknown ones", () => {
  expect(
    resolveThreadPromptCache({ driver: "antigravity", updatedAt, promptCacheTtlMs: undefined }),
  ).toEqual({
    kind: "estimated",
    lastUsedAt,
    fadingAfterMs: 5 * 60_000,
    coldAfterMs: 60 * 60_000,
  });
  expect(
    resolveThreadPromptCache({ driver: "grok", updatedAt, promptCacheTtlMs: undefined }),
  ).toEqual({
    kind: "estimated",
    lastUsedAt,
    fadingAfterMs: 5 * 60_000,
    coldAfterMs: 60 * 60_000,
  });
  expect(
    resolveThreadPromptCache({ driver: "opencode", updatedAt, promptCacheTtlMs: undefined }),
  ).toEqual({
    kind: "estimated",
    lastUsedAt,
    fadingAfterMs: 10 * 60_000,
    coldAfterMs: 60 * 60_000,
  });
  expect(
    resolveThreadPromptCache({ driver: "unknown", updatedAt, promptCacheTtlMs: undefined }),
  ).toBeNull();
  expect(
    resolveThreadPromptCache({
      driver: "codex",
      updatedAt: undefined,
      promptCacheTtlMs: undefined,
    }),
  ).toBeNull();
});

it("aligns Antigravity pill percentage and rows to the active model pool", () => {
  const antigravity = makeProvider("antigravity", [
    { id: "3p-5h", kind: "session", label: "Claude+GPT 5h", usedPercent: 100 },
    { id: "gemini-5h", kind: "session", label: "Gemini 5h", usedPercent: 10 },
    { id: "3p-7d", kind: "weekly", label: "Claude+GPT 7d", usedPercent: 50 },
    { id: "gemini-7d", kind: "weekly", label: "Gemini 7d", usedPercent: 23 },
  ]);

  const gemini = resolveThreadStatusLimits(
    {
      providerInstanceId: antigravity.instanceId,
      model: "gemini-4-neon",
      providers: [antigravity],
      sources: [],
    },
    lastUsedAt,
  );
  expect(gemini.limits.map((l) => [l.key, l.left])).toEqual([
    ["gemini-5h", 90],
    ["gemini-7d", 77],
  ]);
  expect(gemini.tightest?.left).toBe(77);

  const claude = resolveThreadStatusLimits(
    {
      providerInstanceId: antigravity.instanceId,
      model: "claude-opus-5-5",
      providers: [antigravity],
      sources: [],
    },
    lastUsedAt,
  );
  expect(claude.limits.map((l) => [l.key, l.left])).toEqual([
    ["3p-5h", 0],
    ["3p-7d", 50],
  ]);
  expect(claude.tightest?.key).toBe("3p-7d");
  expect(claude.tightest?.left).toBe(50);
});

it("prefers weekly over 5h session windows in the pill and falls back to monthly when no weekly exists", () => {
  const codex = makeProvider("codex", [
    { id: "primary", kind: "session", label: "Session", usedPercent: 90 },
    { id: "secondary", kind: "weekly", label: "Weekly", usedPercent: 25 },
    { id: "individual", kind: "monthly", label: "Monthly credit limit", usedPercent: 100 },
  ]);
  const codexResult = resolveThreadStatusLimits(
    {
      providerInstanceId: codex.instanceId,
      model: "gpt-6.2-astra",
      providers: [codex],
      sources: [],
    },
    lastUsedAt,
  );
  expect(codexResult.limits.map((l) => l.key)).toEqual(["primary", "secondary", "individual"]);
  expect(codexResult.tightest?.key).toBe("secondary");
  expect(codexResult.tightest?.left).toBe(75);

  const cursor = makeProvider("cursor", [
    { id: "autoPercentUsed", kind: "monthly", label: "Cursor Models", usedPercent: 15 },
  ]);
  const cursorResult = resolveThreadStatusLimits(
    {
      providerInstanceId: cursor.instanceId,
      model: "grok-4.7",
      providers: [cursor],
      sources: [],
    },
    lastUsedAt,
  );
  expect(cursorResult.tightest?.key).toBe("autoPercentUsed");
  expect(cursorResult.tightest?.left).toBe(85);
});

import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProviderUsageWindow } from "@t3tools/contracts/providerUsageLimits";
import type { ServerProvider } from "@t3tools/contracts/server";
import { describe, expect, it } from "vite-plus/test";

import { resolveThreadPromptCache, resolveThreadStatusLimits } from "./threadStatusUsage.ts";

function makeProvider(
  driver: ServerProvider["driver"],
  windows: readonly ServerProviderUsageWindow[],
): ServerProvider {
  const instanceId = ProviderInstanceId.make(driver);
  return {
    instanceId,
    driver,
    enabled: true,
    installed: true,
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-12-05T10:00:00.000Z",
    models: [],
    usageLimits: {
      checkedAt: "2026-12-05T10:00:00.000Z",
      windows: [...windows],
    },
  } as unknown as ServerProvider;
}

describe("resolveThreadPromptCache", () => {
  it("uses exact expiry when promptCacheTtlMs is reported", () => {
    const updatedAt = "2026-12-05T10:00:00.000Z";
    expect(
      resolveThreadPromptCache({
        driver: "claudeAgent",
        updatedAt,
        promptCacheTtlMs: 300_000,
      }),
    ).toEqual({
      kind: "exact",
      expiresAt: Date.parse(updatedAt) + 300_000,
    });
  });

  it("uses tuned idle thresholds for Antigravity and Codex", () => {
    const updatedAt = "2026-12-05T10:00:00.000Z";
    expect(
      resolveThreadPromptCache({
        driver: "antigravity",
        updatedAt,
        promptCacheTtlMs: undefined,
      }),
    ).toEqual({
      kind: "estimated",
      lastUsedAt: Date.parse(updatedAt),
      fadingAfterMs: 5 * 60_000,
      coldAfterMs: 60 * 60_000,
    });
    expect(
      resolveThreadPromptCache({
        driver: "codex",
        updatedAt,
        promptCacheTtlMs: undefined,
      }),
    ).toEqual({
      kind: "estimated",
      lastUsedAt: Date.parse(updatedAt),
      fadingAfterMs: 10 * 60_000,
      coldAfterMs: 90 * 60_000,
    });
  });
});

describe("resolveThreadStatusLimits", () => {
  it("prioritizes weekly over 5h session limits and scopes Antigravity windows to active model family", () => {
    const now = Date.parse("2026-12-05T10:05:00.000Z");
    const provider = makeProvider(ProviderDriverKind.make("antigravity"), [
      { id: "gemini-5h", kind: "session", label: "Gemini 5h", usedPercent: 90 },
      { id: "gemini-weekly", kind: "weekly", label: "Gemini 7d", usedPercent: 15 },
      { id: "3p-weekly", kind: "weekly", label: "Claude/GPT 7d", usedPercent: 98 },
    ]);

    const gemini = resolveThreadStatusLimits(
      {
        providerInstanceId: provider.instanceId,
        model: "gemini-4-neon",
        providers: [provider],
        sources: [],
      },
      now,
    );
    expect(gemini.limits.map((row) => row.key)).toEqual(["gemini-5h", "gemini-weekly"]);
    expect(gemini.tightest?.key).toBe("gemini-weekly");
    expect(gemini.tightest?.left).toBe(85);

    const claude = resolveThreadStatusLimits(
      {
        providerInstanceId: provider.instanceId,
        model: "claude-opus-5-5",
        providers: [provider],
        sources: [],
      },
      now,
    );
    expect(claude.limits.map((row) => row.key)).toEqual(["3p-weekly"]);
    expect(claude.tightest?.left).toBe(2);
  });
});

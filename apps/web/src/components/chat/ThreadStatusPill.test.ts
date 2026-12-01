import { expect, it } from "vite-plus/test";

import { resolveThreadPromptCache } from "./ThreadStatusPill";

const updatedAt = "2026-01-01T00:00:00Z";
const lastUsedAt = Date.parse(updatedAt);

it("prefers the lifetime a provider reports over an estimate", () => {
  expect(
    resolveThreadPromptCache({ driver: "codex", updatedAt, promptCacheTtlMs: 300_000 }),
  ).toEqual({ kind: "exact", expiresAt: lastUsedAt + 300_000 });
});

it("estimates only for drivers with measured thresholds", () => {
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
  ).toBeNull();
  expect(
    resolveThreadPromptCache({
      driver: "codex",
      updatedAt: undefined,
      promptCacheTtlMs: undefined,
    }),
  ).toBeNull();
});

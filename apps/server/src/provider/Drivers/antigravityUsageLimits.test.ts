import { describe, expect, it } from "@effect/vitest";

import * as DateTime from "effect/DateTime";

import {
  antigravityStatuslineQuotaToLimits,
  antigravityUsageCommandToLimits,
} from "./antigravityUsageLimits.ts";

describe("Antigravity usage limits", () => {
  it("maps the saved status line quota to Gemini and Claude+GPT windows", () => {
    expect(
      antigravityStatuslineQuotaToLimits({
        checkedAt: "2026-11-30T12:00:00Z",
        quota: {
          "gemini-weekly": { remaining_fraction: 1 },
          "gemini-5h": { remaining_fraction: 0.42, reset_in_seconds: 3600 },
          "3p-weekly": { remaining_fraction: 0.5, reset_in_seconds: 0 },
          "claude-5h": { remaining_fraction: 0.25 },
          "3p-5h": { remaining_fraction: 0, disabled: true },
          "gemini-argon-wtu-weekly": { remaining_fraction: 0.97 },
        },
      }),
    ).toEqual({
      checkedAt: "2026-11-30T12:00:00.000Z",
      windows: [
        {
          id: "claude-gpt-5h",
          kind: "session",
          label: "Claude+GPT 5h",
          usedPercent: 75,
          windowDurationMins: 300,
        },
        {
          id: "gemini-5h",
          kind: "session",
          label: "Gemini 5h",
          usedPercent: 58,
          windowDurationMins: 300,
          resetsAt: "2026-11-30T13:00:00.000Z",
        },
        {
          id: "claude-gpt-7d",
          kind: "weekly",
          label: "Claude+GPT 7d",
          usedPercent: 50,
          windowDurationMins: 10_080,
        },
        {
          id: "gemini-7d",
          kind: "weekly",
          label: "Gemini 7d",
          usedPercent: 0,
          windowDurationMins: 10_080,
        },
      ],
    });
    expect(
      antigravityStatuslineQuotaToLimits({ checkedAt: "2026-11-30T12:00:00Z", quota: {} }),
    ).toBeUndefined();
  });

  it("maps agy's /usage output, keeping only resets still ahead", () => {
    const stdout = JSON.stringify({
      status: "SUCCESS",
      command: {
        name: "usage",
        data: {
          groups: [
            {
              name: "Gemini Models",
              buckets: [
                {
                  id: "gemini-weekly",
                  remaining_fraction: 0.2,
                  reset_time: "2026-12-03T16:57:09Z",
                },
              ],
            },
            {
              name: "Claude and GPT models",
              buckets: [{ id: "3p-5h", remaining_fraction: 1, reset_time: "1970-01-01T00:00:00Z" }],
            },
          ],
        },
      },
    });
    const now = DateTime.makeUnsafe("2026-11-30T20:00:00Z");
    expect(antigravityUsageCommandToLimits(stdout, now)?.windows).toEqual([
      {
        id: "claude-gpt-5h",
        kind: "session",
        label: "Claude+GPT 5h",
        usedPercent: 0,
        windowDurationMins: 300,
      },
      {
        id: "gemini-7d",
        kind: "weekly",
        label: "Gemini 7d",
        usedPercent: 80,
        windowDurationMins: 10_080,
        resetsAt: "2026-12-03T16:57:09.000Z",
      },
    ]);
    expect(antigravityUsageCommandToLimits("You are not logged in", now)).toBeUndefined();
  });
});

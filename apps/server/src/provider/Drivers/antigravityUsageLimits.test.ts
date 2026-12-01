import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";

import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as TestClock from "effect/testing/TestClock";

import {
  antigravityStatuslineQuotaToLimits,
  antigravityUsageCommandEnv,
  antigravityUsageCommandToLimits,
  makeAntigravityUsageLimitsReader,
  readAntigravityUsageCommand,
  type AntigravityUsageProbeResult,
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

  it("suppresses browser launches in the /usage probe environment", () => {
    const env = antigravityUsageCommandEnv(
      { PATH: "/usr/bin", DISPLAY: ":0", WAYLAND_DISPLAY: "wayland-0" },
      "darwin",
    );
    expect(env.DISPLAY).toBeUndefined();
    expect(env.WAYLAND_DISPLAY).toBeUndefined();
    expect(env.SSH_TTY).toBe("1");
    expect(env.SSH_CONNECTION).toBe("1");
    expect(env.SSH_CLIENT).toBe("1");
    expect(env.NO_BROWSER).toBe("1");
    expect(env.BROWSER).toBe("/usr/bin/false");
  });

  it.layer(NodeServices.layer)("headless /usage probe and backoff", (it) => {
    it.effect("aborts immediately on an auth prompt instead of waiting for timeout", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-auth-prompt-" });
        const script = path.join(dir, "fake-agy.sh");
        yield* fs.writeFileString(
          script,
          [
            "#!/bin/sh",
            'printf "Authentication required. Please visit the URL to log in:\\n  https://accounts.google.com/o/oauth2/auth\\n"',
            "sleep 30",
            "",
          ].join("\n"),
        );
        yield* fs.chmod(script, 0o755);
        const result = yield* readAntigravityUsageCommand(script, { PATH: "/usr/bin:/bin" });
        expect(result).toEqual({ status: "auth_required" });
      }),
    );

    it.effect(
      "backs off on auth_required, falls back to statusline-quota.json, and re-probes when the file updates",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const home = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-backoff-" });
          const quotaDir = path.join(home, ".gemini", "antigravity-cli");
          const quotaFile = path.join(quotaDir, "statusline-quota.json");
          yield* fs.makeDirectory(quotaDir, { recursive: true });
          yield* fs.writeFileString(
            quotaFile,
            JSON.stringify({
              checkedAt: "2026-11-30T12:00:00Z",
              quota: { "gemini-5h": { remaining_fraction: 0.8 } },
            }),
          );
          const initialTime = DateTime.toDateUtc(DateTime.makeUnsafe("2026-11-30T12:00:00Z"));
          yield* fs.utimes(quotaFile, initialTime, initialTime);

          let probeCalls = 0;
          let nextResult: AntigravityUsageProbeResult = { status: "auth_required" };
          const read = yield* makeAntigravityUsageLimitsReader({
            userHome: home,
            probe: Effect.sync(() => {
              probeCalls += 1;
              return nextResult;
            }),
          });

          const first = yield* read;
          expect(probeCalls).toBe(1);
          expect(first?.windows.map((w) => [w.id, w.usedPercent])).toEqual([["gemini-5h", 20]]);

          // Within the 30-minute auth backoff, no second probe runs.
          yield* TestClock.adjust("5 minutes");
          const second = yield* read;
          expect(probeCalls).toBe(1);
          expect(second?.windows.map((w) => [w.id, w.usedPercent])).toEqual([["gemini-5h", 20]]);

          // Updating statusline-quota.json (new mtime) proves standalone agy ran again and unlocks live probing.
          const liveLimits = antigravityStatuslineQuotaToLimits({
            checkedAt: "2026-11-30T12:06:00Z",
            quota: { "gemini-5h": { remaining_fraction: 0.95 } },
          })!;
          nextResult = { status: "ok", limits: liveLimits };
          yield* fs.writeFileString(
            quotaFile,
            JSON.stringify({
              checkedAt: "2026-11-30T12:06:00Z",
              quota: { "gemini-5h": { remaining_fraction: 0.9 } },
            }),
          );
          const updatedTime = DateTime.toDateUtc(DateTime.makeUnsafe("2026-11-30T12:06:00Z"));
          yield* fs.utimes(quotaFile, updatedTime, updatedTime);

          const third = yield* read;
          expect(probeCalls).toBe(2);
          expect(third).toEqual(liveLimits);
        }),
    );
  });
});

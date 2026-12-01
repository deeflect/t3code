import * as Schema from "effect/Schema";

import { NonNegativeInt } from "./baseSchemas.ts";

const Days = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 90 }));
export const HarnessTraceSummaryInput = Schema.Struct({ days: Days });

const PromptMetrics = {
  prompts: NonNegativeInt,
  avgTurns: Schema.Number,
  avgBurn: NonNegativeInt,
  errPct: Schema.Number,
  bustPct: Schema.Number,
};

const Friction = Schema.Struct({
  harnessLengthMatrix: Schema.Array(
    Schema.Struct({
      harness: Schema.String,
      bucket: Schema.String,
      ...PromptMetrics,
      intPct: Schema.Number,
    }),
  ),
  sessionDepth: Schema.Array(
    Schema.Struct({
      depth: Schema.String,
      ...PromptMetrics,
      avgChars: NonNegativeInt,
      compactPct: Schema.Number,
    }),
  ),
  permissionRequests: Schema.Array(
    Schema.Struct({
      harness: Schema.String,
      tool: Schema.String,
      requests: NonNegativeInt,
      avgWaitS: Schema.NullOr(Schema.Number),
    }),
  ),
  repeatedCount: NonNegativeInt,
  repeatedTotalBurn: NonNegativeInt,
  afterInterruptCount: NonNegativeInt,
  afterInterruptBurn: NonNegativeInt,
  oneShotWinCount: NonNegativeInt,
});

export const HarnessTraceSummary = Schema.Struct({
  available: Schema.Boolean,
  generatedAt: Schema.optionalKey(Schema.String),
  days: Days,
  harnesses: Schema.Array(
    Schema.Struct({
      harness: Schema.String,
      turns: NonNegativeInt,
      cacheHitPct: Schema.Number,
      cacheWriteTok: NonNegativeInt,
      busts: NonNegativeInt,
    }),
  ),
  bustBreakdown: Schema.Array(
    Schema.Struct({
      reason: Schema.String,
      count: NonNegativeInt,
      cacheWriteTok: NonNegativeInt,
      sharePct: Schema.Number,
    }),
  ),
  topTools: Schema.Array(
    Schema.Struct({
      tool: Schema.String,
      calls: NonNegativeInt,
      avgDeltaTok: Schema.Number,
      totalDeltaTok: Schema.Int,
      maxDeltaTok: Schema.Int,
    }),
  ),
  duplicateReads: Schema.Array(
    Schema.Struct({
      basename: Schema.NullOr(Schema.String),
      reads: NonNegativeInt,
      totalDeltaTok: Schema.Int,
    }),
  ),
  worstSessions: Schema.Array(
    Schema.Struct({
      harness: Schema.String,
      project: Schema.String,
      turns: NonNegativeInt,
      busts: NonNegativeInt,
      cacheWriteTok: NonNegativeInt,
      cacheHitPct: Schema.Number,
    }),
  ),
  liveCounts: Schema.Record(Schema.String, NonNegativeInt),
  friction: Schema.optionalKey(Friction),
});
export type HarnessTraceSummary = typeof HarnessTraceSummary.Type;

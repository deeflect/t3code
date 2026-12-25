import type { ServerProviderUsageWindow } from "@t3tools/contracts/providerUsageLimits";
import type { ServerProvider } from "@t3tools/contracts/server";
import { isOverflowUsageWindow, remainingPercent } from "@t3tools/shared/usageLimits";
import { formatDuration, limitsNotice } from "@t3tools/shared/usageLimitsCopy";
import { Link } from "@tanstack/react-router";
import { useGT, useMessages } from "gt-react";
import { FlameIcon, SnowflakeIcon } from "lucide-react";

import { useNowMinute } from "../../hooks/useNowMinute";
import { useNowSecond } from "../../hooks/useNowSecond";
import { useFormattingLocale } from "../../i18n/I18nProvider";
import { formatContextWindowTokens } from "../../lib/contextWindow";
import { cn } from "../../lib/utils";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { UsageBar, UsageRing, type UsageTone } from "./ComposerContextUsage";
import type { ThreadDetailsUsageInput } from "./ThreadDetailsUsage";
import {
  nextPoolReset,
  resolveThreadDetailsLimits,
  resolveThreadHttpQuotas,
} from "./ThreadDetailsUsage.logic";

function toneClass(left: number) {
  return left <= 10 ? "text-error-foreground" : left <= 20 ? "text-warning-foreground" : null;
}

function barTone(left: number): UsageTone {
  return left <= 10 ? "error" : left <= 20 ? "warning" : null;
}

/** Exact when the provider reports a cache lifetime; otherwise idle thresholds measured from local traces. */
export type ThreadPromptCache =
  | { readonly kind: "exact"; readonly expiresAt: number }
  | {
      readonly kind: "estimated";
      readonly lastUsedAt: number;
      readonly fadingAfterMs: number;
      readonly coldAfterMs: number;
    };

// Idle gaps after which cached reads fell below ~85% and ~25% of requests in local session traces.
const ESTIMATED_CACHE_BY_DRIVER: Readonly<
  Record<string, { readonly fadingAfterMs: number; readonly coldAfterMs: number }>
> = {
  codex: { fadingAfterMs: 10 * 60_000, coldAfterMs: 90 * 60_000 },
  antigravity: { fadingAfterMs: 5 * 60_000, coldAfterMs: 60 * 60_000 },
  // shortcut: opencode.db has sparse >10m gaps (10-30m 92%, 30-60m 84%); refine once herdr-trace gathers more.
  opencode: { fadingAfterMs: 10 * 60_000, coldAfterMs: 60 * 60_000 },
  // shortcut: xAI publishes no fixed KV TTL and local ~/.grok has 0 multi-turn gaps; refine from herdr-trace turns.
  grok: { fadingAfterMs: 5 * 60_000, coldAfterMs: 60 * 60_000 },
  cursor: { fadingAfterMs: 5 * 60_000, coldAfterMs: 60 * 60_000 },
};

export function resolveThreadPromptCache(input: {
  readonly driver: string | null | undefined;
  readonly updatedAt: string | undefined;
  readonly promptCacheTtlMs: number | undefined;
}): ThreadPromptCache | null {
  if (input.updatedAt === undefined) return null;
  const lastUsedAt = Date.parse(input.updatedAt);
  if (input.promptCacheTtlMs)
    return { kind: "exact", expiresAt: lastUsedAt + input.promptCacheTtlMs };
  const estimate = input.driver ? ESTIMATED_CACHE_BY_DRIVER[input.driver] : undefined;
  return estimate ? { kind: "estimated", lastUsedAt, ...estimate } : null;
}

function ColdCache({ spelledOut }: { readonly spelledOut: boolean }) {
  const gt = useGT();
  return (
    <span
      className="flex items-center gap-1.5"
      aria-label={gt({ context: "the prompt cache has expired" })`Cold`}
    >
      <SnowflakeIcon aria-hidden="true" className="size-3.5 text-muted-foreground/70" />
      {spelledOut ? gt({ context: "the prompt cache has expired" })`Expired` : null}
    </span>
  );
}

/** Counts an exact prompt cache down each second; a separate component so only it re-renders. */
function ExactCacheWarmth({
  expiresAt,
  spelledOut,
}: {
  readonly expiresAt: number;
  readonly spelledOut: boolean;
}) {
  const gt = useGT();
  const seconds = Math.floor((expiresAt - useNowSecond()) / 1_000);
  if (seconds <= 0) return <ColdCache spelledOut={spelledOut} />;
  const minutes = Math.floor(seconds / 60);
  return (
    <span
      className="flex items-center gap-1.5"
      aria-label={gt({ context: "the prompt cache is still valid" })`Warm`}
    >
      <FlameIcon aria-hidden="true" className="size-3.5 text-success" />
      <span className="text-foreground tabular-nums">
        {minutes}:{String(seconds % 60).padStart(2, "0")}
      </span>
    </span>
  );
}

function CacheWarmth({
  cache,
  now,
  spelledOut = false,
}: {
  readonly cache: ThreadPromptCache;
  readonly now: number;
  readonly spelledOut?: boolean;
}) {
  const gt = useGT();
  if (cache.kind === "exact") {
    return <ExactCacheWarmth expiresAt={cache.expiresAt} spelledOut={spelledOut} />;
  }
  const idle = now - cache.lastUsedAt;
  if (idle >= cache.coldAfterMs) return <ColdCache spelledOut={spelledOut} />;
  const fading = idle >= cache.fadingAfterMs;
  const label = fading
    ? gt({ context: "the prompt cache may have partly expired" })`Fading`
    : gt({ context: "the prompt cache is still valid" })`Warm`;
  return (
    <span className="flex items-center gap-1.5" aria-label={label}>
      <FlameIcon
        aria-hidden="true"
        className={cn("size-3.5", fading ? "text-warning" : "text-success")}
      />
      {spelledOut
        ? fading
          ? gt({ context: "estimated prompt cache state" })`Likely fading`
          : gt({ context: "estimated prompt cache state" })`Likely warm`
        : null}
    </span>
  );
}

export interface ThreadStatusLimitRow {
  readonly key: string;
  readonly kind: ServerProviderUsageWindow["kind"];
  readonly label: string;
  readonly left: number;
  readonly resetsAt: number | null;
  readonly overflow: boolean;
}

function lowestRemaining(rows: readonly ThreadStatusLimitRow[]): ThreadStatusLimitRow | null {
  return rows.reduce<ThreadStatusLimitRow | null>(
    (lowest, limit) => (lowest === null || limit.left < lowest.left ? limit : lowest),
    null,
  );
}

export type ThreadStatusPillUsageInput = ThreadDetailsUsageInput & {
  readonly providers: readonly ServerProvider[];
};

export function resolveThreadStatusLimits(
  usage: Omit<ThreadStatusPillUsageInput, "contextWindow">,
  now: number,
): {
  readonly limits: readonly ThreadStatusLimitRow[];
  readonly tightest: ThreadStatusLimitRow | null;
} {
  const provider = usage.providers.find((entry) => entry.instanceId === usage.providerInstanceId);
  const resolved = resolveThreadDetailsLimits(
    usage.providerInstanceId,
    usage.model,
    usage.providers,
    usage.sources,
    now,
  );
  const limits: ThreadStatusLimitRow[] = [
    ...(resolved?.kind === "pool"
      ? resolved.windows.map((window) => {
          const driver = window.members[0]?.account.driver ?? provider?.driver;
          return {
            key: window.id,
            kind: window.kind,
            label: window.label,
            left: window.remainingPercent,
            resetsAt: nextPoolReset(window, now)?.at ?? null,
            overflow: driver ? isOverflowUsageWindow(driver, window, resolved.windows) : false,
          };
        })
      : resolved && limitsNotice(resolved.limits) === null
        ? resolved.limits.windows.map((window) => ({
            key: window.id,
            kind: window.kind,
            label: window.label,
            left: remainingPercent(window),
            resetsAt: window.resetsAt ? Date.parse(window.resetsAt) : null,
            overflow: provider
              ? isOverflowUsageWindow(provider.driver, window, resolved.limits.windows)
              : false,
          }))
        : []),
    ...resolveThreadHttpQuotas(usage.providerInstanceId, usage.sources).map(({ key, window }) => ({
      key,
      kind: window.kind,
      label: window.label,
      left: remainingPercent(window),
      resetsAt: window.resetsAt ? Date.parse(window.resetsAt) : null,
      overflow: false,
    })),
  ];
  const primary = limits.filter((limit) => !limit.overflow);
  const candidates = primary.length > 0 ? primary : limits;
  const tightest =
    lowestRemaining(candidates.filter((limit) => limit.kind === "weekly")) ??
    lowestRemaining(candidates.filter((limit) => limit.kind === "monthly")) ??
    lowestRemaining(candidates);
  return { limits, tightest };
}

/** The thread's prompt cache and primary (weekly-first) usage limit in the title bar; opens every limit, its reset, and the context window. */
export function ThreadStatusPill({
  usage,
  cache,
}: {
  readonly usage: ThreadStatusPillUsageInput;
  readonly cache: ThreadPromptCache | null;
}) {
  const gt = useGT();
  const m = useMessages();
  const formattingLocale = useFormattingLocale();
  const now = Date.parse(`${useNowMinute()}:00Z`);
  const { limits, tightest } = resolveThreadStatusLimits(usage, now);
  const context = usage.contextWindow;
  if (cache === null && tightest === null) return null;

  return (
    <Popover>
      <PopoverTrigger
        aria-label={gt`Usage limits and prompt cache`}
        render={
          <button
            type="button"
            className="flex h-7 shrink-0 cursor-pointer items-center gap-2 rounded-full border border-border/60 px-2.5 text-xs text-muted-foreground outline-none [-webkit-app-region:no-drag] hover:bg-foreground/[0.06] hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring data-popup-open:bg-foreground/[0.06] max-sm:hidden"
          />
        }
      >
        {cache !== null ? <CacheWarmth cache={cache} now={now} /> : null}
        {cache !== null && tightest ? (
          <span aria-hidden="true" className="h-3 w-px bg-border" />
        ) : null}
        {tightest ? (
          <span className={cn("flex items-center gap-1.5", toneClass(tightest.left))}>
            <UsageRing value={tightest.left} />
            <span className="tabular-nums">{tightest.left}%</span>
          </span>
        ) : null}
      </PopoverTrigger>
      <PopoverPopup side="bottom" align="end" sideOffset={8} initialFocus={false}>
        <div className="flex w-72 flex-col gap-3 text-xs">
          {limits.map((limit) => (
            <div key={limit.key} className="flex flex-col gap-1.5">
              <div className="flex items-baseline gap-2">
                <span className="min-w-0 truncate font-medium text-foreground">{limit.label}</span>
                {limit.resetsAt !== null && limit.resetsAt > now ? (
                  <span className="shrink-0 text-muted-foreground">
                    {gt`resets in ${{ duration: formatDuration(limit.resetsAt - now, m) }}`}
                  </span>
                ) : null}
                <span
                  className={cn(
                    "ms-auto shrink-0 tabular-nums text-foreground",
                    toneClass(limit.left),
                  )}
                >
                  {gt`${{ left: limit.left }}% left`}
                </span>
              </div>
              <UsageBar value={limit.left} tone={barTone(limit.left)} />
            </div>
          ))}
          {limits.length > 0 && (context || cache !== null) ? (
            <span aria-hidden="true" className="h-px bg-border/60" />
          ) : null}
          {context ? (
            <div className="flex flex-col gap-1.5">
              <div className="flex items-baseline gap-2">
                <span className="font-medium text-foreground">
                  {gt({ context: "context window row label" })`Context`}
                </span>
                <span className="ms-auto shrink-0 tabular-nums text-muted-foreground">
                  {context.maxTokens != null && context.maxTokens > 0
                    ? `${formatContextWindowTokens(context.usedTokens, formattingLocale)} / ${formatContextWindowTokens(context.maxTokens, formattingLocale)}`
                    : formatContextWindowTokens(context.usedTokens, formattingLocale)}
                </span>
              </div>
              {context.usedPercentage != null ? (
                <UsageBar
                  value={context.usedPercentage}
                  tone={barTone(100 - context.usedPercentage)}
                />
              ) : null}
            </div>
          ) : null}
          {cache !== null ? (
            <div className="flex items-center gap-2">
              <span className="font-medium text-foreground">{gt`Prompt cache`}</span>
              <span className="ms-auto shrink-0 text-muted-foreground">
                <CacheWarmth cache={cache} now={now} spelledOut />
              </span>
            </div>
          ) : null}
          <Link
            to="/usage"
            className="self-start rounded-sm text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
          >
            {gt`Open usage`}
          </Link>
        </div>
      </PopoverPopup>
    </Popover>
  );
}

import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type {
  ServerProviderUsageLimits,
  ServerProviderUsageWindow,
  UsageLimitSourceSnapshots,
} from "@t3tools/contracts/providerUsageLimits";
import type { ServerProvider } from "@t3tools/contracts/server";
import {
  collectLimitAccounts,
  collectLimitPools,
  collectProviderUsageLimits,
  displayLimitWindows,
  hubRoutes,
  instanceHubs,
  isOverflowUsageWindow,
  remainingPercent,
  usageWindowsForModel,
  type LimitPoolWindow,
} from "@t3tools/shared/usageLimits";
import { limitsNotice } from "@t3tools/shared/usageLimitsCopy";

import type { ContextWindowSnapshot } from "./contextWindow.ts";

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
  if (!Number.isFinite(lastUsedAt)) return null;
  if (input.promptCacheTtlMs)
    return { kind: "exact", expiresAt: lastUsedAt + input.promptCacheTtlMs };
  const estimate = input.driver ? ESTIMATED_CACHE_BY_DRIVER[input.driver] : undefined;
  return estimate ? { kind: "estimated", lastUsedAt, ...estimate } : null;
}

export type ThreadDetailsLimits =
  | { readonly kind: "instance"; readonly limits: ServerProviderUsageLimits }
  | { readonly kind: "pool"; readonly windows: readonly LimitPoolWindow[] };

const CARD_ENVIRONMENT = EnvironmentId.make("thread-details");

function resolveThreadDetailsLimits(
  providerInstanceId: ProviderInstanceId | null,
  model: string | null,
  providers: readonly ServerProvider[],
  sources: UsageLimitSourceSnapshots,
  now: number,
): ThreadDetailsLimits | null {
  const provider = providers.find((entry) => entry.instanceId === providerInstanceId);
  if (!provider) return null;
  const report = collectProviderUsageLimits(provider.instanceId, providers, sources, now, model);
  const own =
    report?.accounts.find((entry) => entry.instanceId === provider.instanceId)?.limits ??
    provider.usageLimits;
  if (!own) return null;
  const hubs = instanceHubs(provider, sources);
  const scopedOwn = () => {
    const windows = usageWindowsForModel(provider.driver, own.windows, model);
    return windows.length === own.windows.length ? own : { ...own, windows };
  };
  if (limitsNotice(own) === null || hubs.length === 0) {
    return { kind: "instance", limits: scopedOwn() };
  }
  return (
    hubPool(provider.driver, model, providers, hubs, now) ?? {
      kind: "instance",
      limits: scopedOwn(),
    }
  );
}

function resolveThreadHttpQuotas(
  providerInstanceId: ProviderInstanceId | null,
  sources: UsageLimitSourceSnapshots,
) {
  if (providerInstanceId === null) return [];
  return sources.flatMap((source) =>
    source.kind === "http"
      ? (source.quotaAccounts ?? []).flatMap((account) =>
          account.providerInstanceId === providerInstanceId
            ? account.windows.map((window) => ({
                key: JSON.stringify([source.id, account.id, window.id]),
                accountLabel: account.label,
                window,
              }))
            : [],
        )
      : [],
  );
}

function nextPoolReset(window: LimitPoolWindow, now: number) {
  const pooled = window.members.length > 1;
  return (
    window.resets.find((reset) => reset.at > now && (!pooled || reset.restoresPercent > 0)) ?? null
  );
}

function hubPool(
  driver: ServerProvider["driver"],
  model: string | null,
  providers: readonly ServerProvider[],
  sources: UsageLimitSourceSnapshots,
  now: number,
): ThreadDetailsLimits | null {
  const routes = hubRoutes(sources, driver, model);
  const routed = sources.map((source) => ({
    ...source,
    accounts: source.accounts.filter(routes),
  }));
  const readable = routed
    .flatMap((source) => source.accounts)
    .filter((account) => limitsNotice(account.usageLimits) === null);
  if (readable.length === 0) return null;
  const signedIn = providers.filter((provider) =>
    readable.some(
      (account) =>
        account.driver === provider.driver &&
        account.workspaceId === provider.auth.workspaceId &&
        account.email !== undefined &&
        account.email.toLowerCase() === provider.auth.email?.toLowerCase(),
    ),
  );
  const presentations = new Map([
    [
      CARD_ENVIRONMENT,
      {
        entry: { target: { label: "" } },
        serverConfig: { providers: signedIn, usageLimitSources: routed },
      },
    ],
  ]);
  const pools = collectLimitPools(collectLimitAccounts(presentations), now);
  return pools.length > 0
    ? {
        kind: "pool",
        windows: pools.flatMap((pool) =>
          usageWindowsForModel(pool.driver, displayLimitWindows(pool), model),
        ),
      }
    : null;
}

export interface ThreadStatusUsageInput {
  readonly providerInstanceId: ProviderInstanceId | null;
  readonly model: string | null;
  readonly providers: readonly ServerProvider[];
  readonly sources: UsageLimitSourceSnapshots;
  readonly contextWindow: ContextWindowSnapshot | null;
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

export function resolveThreadStatusLimits(
  usage: Omit<ThreadStatusUsageInput, "contextWindow">,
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

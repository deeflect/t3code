import { remainingPercent } from "@t3tools/shared/usageLimits";
import { formatDuration, limitsNotice } from "@t3tools/shared/usageLimitsCopy";
import { Link } from "@tanstack/react-router";
import { useGT, useMessages } from "gt-react";
import { FlameIcon, SnowflakeIcon } from "lucide-react";

import { useNowMinute } from "../../hooks/useNowMinute";
import { useNowSecond } from "../../hooks/useNowSecond";
import { formatContextWindowTokens } from "../../lib/contextWindow";
import { cn } from "../../lib/utils";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { UsageRing } from "./ComposerContextUsage";
import type { ThreadDetailsUsageInput } from "./ThreadDetailsUsage";
import {
  nextPoolReset,
  resolveThreadDetailsLimits,
  resolveThreadHttpQuotas,
} from "./ThreadDetailsUsage.logic";

function toneClass(left: number) {
  return left <= 10 ? "text-error-foreground" : left <= 20 ? "text-warning-foreground" : null;
}

/** Counts the prompt cache down each second; a separate component so only it re-renders. */
function CacheWarmth({ expiresAt }: { readonly expiresAt: number }) {
  const gt = useGT();
  const seconds = Math.floor((expiresAt - useNowSecond()) / 1_000);
  if (seconds <= 0) {
    return (
      <span
        className="flex items-center"
        aria-label={gt("Cold", { $context: "the prompt cache has expired" })}
      >
        <SnowflakeIcon aria-hidden="true" className="size-3.5 text-muted-foreground/70" />
      </span>
    );
  }
  const minutes = Math.floor(seconds / 60);
  return (
    <span
      className="flex items-center gap-1.5"
      aria-label={gt("Warm", { $context: "the prompt cache is still valid" })}
    >
      <FlameIcon aria-hidden="true" className="size-3.5 text-success" />
      <span className="text-foreground tabular-nums">
        {minutes}:{String(seconds % 60).padStart(2, "0")}
      </span>
    </span>
  );
}

/** The thread's prompt cache and tightest usage limit in the title bar; opens every limit, its reset, and the context window. */
export function ThreadStatusPill({
  usage,
  cacheExpiresAt,
}: {
  readonly usage: ThreadDetailsUsageInput;
  readonly cacheExpiresAt: number | null;
}) {
  const gt = useGT();
  const m = useMessages();
  const now = Date.parse(`${useNowMinute()}:00Z`);
  const resolved = resolveThreadDetailsLimits(
    usage.providerInstanceId,
    usage.model,
    usage.providers,
    usage.sources,
    now,
  );
  const limits = [
    ...(resolved?.kind === "pool"
      ? resolved.windows.map((window) => ({
          key: window.id,
          label: window.label,
          left: window.remainingPercent,
          resetsAt: nextPoolReset(window, now)?.at ?? null,
        }))
      : resolved && limitsNotice(resolved.limits) === null
        ? resolved.limits.windows.map((window) => ({
            key: window.id,
            label: window.label,
            left: remainingPercent(window),
            resetsAt: window.resetsAt ? Date.parse(window.resetsAt) : null,
          }))
        : []),
    ...resolveThreadHttpQuotas(usage.providerInstanceId, usage.sources).map(({ key, window }) => ({
      key,
      label: window.label,
      left: remainingPercent(window),
      resetsAt: window.resetsAt ? Date.parse(window.resetsAt) : null,
    })),
  ];
  const tightest = limits.reduce<(typeof limits)[number] | null>(
    (lowest, limit) => (lowest === null || limit.left < lowest.left ? limit : lowest),
    null,
  );
  const context = usage.contextWindow;
  if (cacheExpiresAt === null && tightest === null) return null;

  return (
    <Popover>
      <PopoverTrigger
        aria-label={gt("Usage limits and prompt cache")}
        render={
          <button
            type="button"
            className="flex h-7 shrink-0 cursor-pointer items-center gap-2 rounded-full border border-border/60 px-2.5 text-xs text-muted-foreground outline-none [-webkit-app-region:no-drag] hover:bg-foreground/[0.06] hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring data-popup-open:bg-foreground/[0.06] max-sm:hidden"
          />
        }
      >
        {cacheExpiresAt !== null ? <CacheWarmth expiresAt={cacheExpiresAt} /> : null}
        {cacheExpiresAt !== null && tightest ? (
          <span aria-hidden="true" className="h-3 w-px bg-border" />
        ) : null}
        {tightest ? (
          <span className={cn("flex items-center gap-1.5", toneClass(tightest.left))}>
            <UsageRing value={tightest.left} />
            <span className="tabular-nums">{tightest.left}%</span>
          </span>
        ) : null}
      </PopoverTrigger>
      <PopoverPopup side="bottom" align="end" sideOffset={8}>
        <div className="flex min-w-60 flex-col gap-2.5 text-xs">
          {limits.map((limit) => (
            <div key={limit.key} className="flex items-center gap-2">
              <UsageRing value={limit.left} className={toneClass(limit.left)} />
              <span className="min-w-0 truncate text-foreground">{limit.label}</span>
              <span className="ms-auto shrink-0 ps-4 tabular-nums text-muted-foreground">
                {limit.resetsAt !== null && limit.resetsAt > now
                  ? gt("{left}% left · resets in {duration}", {
                      left: limit.left,
                      duration: formatDuration(limit.resetsAt - now, m),
                    })
                  : gt("{left}% left", { left: limit.left })}
              </span>
            </div>
          ))}
          {context ? (
            <div className="flex items-center gap-2">
              <UsageRing value={context.usedPercentage ?? 0} />
              <span className="text-foreground">
                {gt("Context", { $context: "context window row label" })}
              </span>
              <span className="ms-auto shrink-0 ps-4 tabular-nums text-muted-foreground">
                {context.maxTokens != null && context.maxTokens > 0
                  ? `${formatContextWindowTokens(context.usedTokens)} / ${formatContextWindowTokens(context.maxTokens)}`
                  : formatContextWindowTokens(context.usedTokens)}
              </span>
            </div>
          ) : null}
          {cacheExpiresAt !== null ? (
            <div className="flex items-center gap-2">
              <span className="text-foreground">{gt("Prompt cache")}</span>
              <span className="ms-auto shrink-0 ps-4 text-muted-foreground">
                <CacheWarmth expiresAt={cacheExpiresAt} />
              </span>
            </div>
          ) : null}
          <Link to="/usage" className="text-muted-foreground hover:text-foreground">
            {gt("Open usage")}
          </Link>
        </div>
      </PopoverPopup>
    </Popover>
  );
}

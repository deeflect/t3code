import { defaultInstanceIdForDriver } from "@t3tools/contracts/providerInstance";
import type { ServerProviderUsageWindow } from "@t3tools/contracts/providerUsageLimits";
import type { ServerProvider } from "@t3tools/contracts/server";
import { useAtomValue } from "@effect/atom-react";
import { refreshUsageLimits } from "@t3tools/client-runtime/state/usage";
import { providersWithLimits, remainingPercent } from "@t3tools/shared/usageLimits";
import { formatResetsIn, limitsNotice } from "@t3tools/shared/usageLimitsCopy";
import { useNavigate } from "@tanstack/react-router";
import { T, useGT, useMessages } from "gt-react";
import { AlertTriangleIcon, HourglassIcon, RefreshCwIcon } from "lucide-react";
import { memo, useState } from "react";

import { cn } from "../../lib/utils";
import { primaryEnvironmentIdAtom } from "../../state/primaryEnvironment";
import { primaryServerProvidersAtom, serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";
import { Button } from "../ui/button";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { useSidebar } from "../ui/sidebar";
import { PROVIDER_ORDER, PROVIDER_PRESENTATION } from "../usage/usageProviders";

function mainWindow(provider: ServerProvider): ServerProviderUsageWindow | undefined {
  const windows = provider.usageLimits?.windows ?? [];
  // Prefer a provider's primary pool over model-specific or third-party add-on pools;
  // those still appear as dots in the row and full bars in the popover.
  if (provider.driver === "antigravity") {
    const gemini =
      windows.find((w) => w.id === "gemini-weekly" || w.id === "gemini-7d") ??
      windows.find((w) => w.id === "gemini-5h");
    if (gemini) return gemini;
  }
  if (provider.driver === "claudeAgent") {
    const overall = windows.find((w) => w.id === "seven_day");
    if (overall) return overall;
  }
  if (provider.driver === "cursor") {
    const cursorPool =
      windows.find((w) => w.id === "autoPercentUsed") ??
      windows.find((w) => w.id === "totalPercentUsed");
    if (cursorPool) return cursorPool;
  }
  // The tightest weekly limit is the one that stops work first.
  const tightest = (kind: ServerProviderUsageWindow["kind"]) =>
    windows.filter((w) => w.kind === kind).toSorted((a, b) => b.usedPercent - a.usedPercent)[0];
  return tightest("weekly") ?? tightest("monthly") ?? windows[0];
}

function MiniBar({
  value,
  color,
  className,
}: {
  readonly value: number;
  readonly color: string;
  readonly className?: string;
}) {
  return (
    <span className={cn("block h-1.5 w-full overflow-hidden rounded-full bg-muted", className)}>
      <span
        className="block h-full rounded-full transition-[width] duration-200"
        style={{ width: `${value}%`, backgroundColor: value === 0 ? "var(--warning)" : color }}
      />
    </span>
  );
}

export const SidebarUsageWidget = memo(function SidebarUsageWidget() {
  const gt = useGT();
  const m = useMessages();
  const { state: sidebarState } = useSidebar();
  const navigate = useNavigate();
  const environmentId = useAtomValue(primaryEnvironmentIdAtom);
  const providers = useAtomValue(primaryServerProvidersAtom);
  const refreshProviders = useAtomCommand(serverEnvironment.refreshProviders, {
    reportFailure: false,
  });
  const [refreshing, setRefreshing] = useState(false);
  const [openDriver, setOpenDriver] = useState<string | null>(null);
  const [now, setNow] = useState(Date.now);

  const groups = PROVIDER_ORDER.flatMap((kind) => {
    const { label, color, driverKind } = PROVIDER_PRESENTATION[kind];
    const defaultId = defaultInstanceIdForDriver(driverKind);
    const instances = providersWithLimits(providers)
      .filter(
        (p) =>
          p.driver === driverKind &&
          (p.usageLimits!.windows.length > 0 ||
            p.usageLimits!.unavailable?.reason === "probeFailed"),
      )
      .toSorted((a, b) => Number(b.instanceId === defaultId) - Number(a.instanceId === defaultId));
    return instances.length > 0 ? [{ kind, label, color, driverKind, instances }] : [];
  });

  if (sidebarState === "collapsed" || groups.length === 0) return null;

  const handleRefresh = () => {
    if (environmentId === null) return;
    setRefreshing(true);
    void refreshUsageLimits(environmentId, () =>
      refreshProviders({ environmentId, input: { limitsOnly: true, fresh: true } }),
    )
      .catch((error) => {
        console.warn("Failed to refresh usage limits", error);
      })
      .finally(() => {
        setRefreshing(false);
        setNow(Date.now());
      });
  };

  return (
    <section aria-label={gt`Usage`} className="border-t border-border/60 pt-1">
      <div className="flex h-7 items-center justify-between px-2">
        <button
          type="button"
          className="text-xs font-medium text-muted-foreground transition-colors hover:text-foreground"
          onClick={() => void navigate({ to: "/usage" })}
        >
          <T>Usage</T>
        </button>
        <button
          type="button"
          disabled={refreshing || environmentId === null}
          aria-label={refreshing ? gt`Refreshing usage...` : gt`Refresh usage`}
          className="inline-flex size-5 items-center justify-center rounded text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:opacity-40"
          onClick={handleRefresh}
        >
          <RefreshCwIcon className="size-3" />
        </button>
      </div>

      {groups.map(({ kind, label, color, driverKind, instances }) => {
        const primary = instances[0]!;
        const main = mainWindow(primary);
        const extras = primary.usageLimits!.windows.filter((w) => w !== main);
        const pct = main ? remainingPercent(main) : null;
        const credits = primary.usageLimits!.resetCredits?.availableCount ?? 0;
        return (
          <Popover
            key={kind}
            open={openDriver === kind}
            onOpenChange={(next) => {
              setOpenDriver(next ? kind : null);
              if (next) setNow(Date.now());
            }}
          >
            <PopoverTrigger
              render={
                <button
                  type="button"
                  className={cn(
                    "flex h-7 w-full items-center gap-2 rounded-md px-2 text-left text-xs transition-colors hover:bg-accent",
                    !main && "opacity-75",
                  )}
                />
              }
            >
              <ProviderInstanceIcon
                driverKind={driverKind}
                displayName={label}
                size="compact"
                className="shrink-0"
              />
              <span className="min-w-0 flex-1 truncate text-xs text-foreground">{label}</span>
              {credits > 0 ? (
                <span className="shrink-0 text-2xs tabular-nums text-muted-foreground">
                  ↻{credits}
                </span>
              ) : null}
              {extras.length > 0 ? (
                <span className="flex shrink-0 items-center gap-0.5" aria-hidden="true">
                  {extras.map((w) => (
                    <span
                      key={w.id}
                      className={cn(
                        "size-1.5 rounded-full",
                        remainingPercent(w) === 0 ? "bg-warning" : "bg-muted-foreground/45",
                      )}
                    />
                  ))}
                </span>
              ) : null}
              {pct === null ? (
                <span className="flex shrink-0 items-center gap-0.5 text-3xs text-warning-foreground">
                  <AlertTriangleIcon className="size-3" />
                  <T>Error</T>
                </span>
              ) : (
                <span className="flex w-[4.5rem] shrink-0 items-center gap-2">
                  <MiniBar value={pct} color={color} className="h-1 flex-1" />
                  <span
                    className={cn(
                      "w-8 text-right text-xs tabular-nums",
                      pct === 0 ? "text-warning-foreground" : "text-muted-foreground",
                    )}
                  >
                    {pct}%
                  </span>
                </span>
              )}
            </PopoverTrigger>

            <PopoverPopup side="right" align="end">
              <div className="w-72 space-y-3 text-xs">
                <div className="flex items-center gap-2">
                  <ProviderInstanceIcon
                    driverKind={driverKind}
                    displayName={label}
                    size="compact"
                  />
                  <span className="font-semibold text-foreground">{label}</span>
                </div>

                {instances.map((instance) => {
                  const limits = instance.usageLimits!;
                  const notice = limits.windows.length === 0 ? limitsNotice(limits, m) : null;
                  const instanceCredits = limits.resetCredits?.availableCount ?? 0;
                  return (
                    <div
                      key={instance.instanceId}
                      className="space-y-1.5 rounded-md border border-border/60 bg-muted/20 p-2"
                    >
                      {instances.length > 1 ? (
                        <div className="truncate font-medium text-foreground">
                          {instance.displayName ?? instance.auth.email ?? instance.instanceId}
                        </div>
                      ) : null}
                      {notice ? (
                        <div className="flex items-center gap-1.5 text-2xs text-warning-foreground">
                          <AlertTriangleIcon className="size-3 shrink-0" />
                          <span className="truncate">{notice}</span>
                        </div>
                      ) : null}
                      {limits.windows.map((w) => {
                        const left = remainingPercent(w);
                        const resets = formatResetsIn(w, now, m, "refill");
                        return (
                          <div key={w.id} className="space-y-0.5">
                            <div className="flex items-center justify-between gap-2 text-2xs">
                              <span className="truncate text-muted-foreground">{w.label}</span>
                              <span className="flex items-center gap-1.5 tabular-nums">
                                <span className="font-medium text-foreground">{left}%</span>
                                {resets ? (
                                  <span className="text-3xs text-muted-foreground">{resets}</span>
                                ) : null}
                              </span>
                            </div>
                            <MiniBar value={left} color={color} />
                          </div>
                        );
                      })}
                      {instanceCredits > 0 ? (
                        <div className="flex items-center gap-1.5 pt-0.5 text-3xs text-muted-foreground">
                          <HourglassIcon className="size-3 shrink-0" />
                          <span>{gt`${{ count: instanceCredits }} free resets`}</span>
                        </div>
                      ) : null}
                    </div>
                  );
                })}

                <div className="flex justify-end border-t border-border/50 pt-2">
                  <Button
                    size="xs"
                    variant="ghost"
                    onClick={() => {
                      setOpenDriver(null);
                      void navigate({ to: "/usage" });
                    }}
                  >
                    <T>Open full Usage</T>
                  </Button>
                </div>
              </div>
            </PopoverPopup>
          </Popover>
        );
      })}
    </section>
  );
});

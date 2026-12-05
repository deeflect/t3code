import { useAtomValue } from "@effect/atom-react";
import { useNavigation } from "@react-navigation/native";
import { refreshUsageLimits } from "@t3tools/client-runtime/state/usage";
import {
  defaultInstanceIdForDriver,
  ProviderDriverKind,
  type EnvironmentId,
  type ServerProvider,
  type ServerProviderUsageWindow,
  type UsageProviderKind,
} from "@t3tools/contracts";
import { providersWithLimits, remainingPercent } from "@t3tools/shared/usageLimits";
import { formatResetsIn, limitsNotice } from "@t3tools/shared/usageLimitsCopy";
import { useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { Pressable, ScrollView, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { ProviderIcon } from "../../components/ProviderIcon";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { Sheet } from "../../components/ui/Sheet";
import { useNowMinuteMs } from "../../lib/clock";
import { cn } from "../../lib/cn";
import { environmentPresentations } from "../../state/presentation";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { openSettings } from "../settings/settings-navigation";
import { UsageBar } from "../threads/ComposerContextUsage";
import { PROVIDER_LABEL, PROVIDER_ORDER, useProviderColors } from "../usage/usageProviders";

function driverForKind(kind: UsageProviderKind): ServerProvider["driver"] | null {
  switch (kind) {
    case "claude":
      return ProviderDriverKind.make("claudeAgent");
    case "codex":
    case "grok":
    case "cursor":
    case "opencode":
    case "antigravity":
    case "pi":
    case "muse":
      return ProviderDriverKind.make(kind);
    default:
      return null;
  }
}

function mainWindow(provider: ServerProvider): ServerProviderUsageWindow | undefined {
  const windows = provider.usageLimits?.windows ?? [];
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
  const tightest = (kind: ServerProviderUsageWindow["kind"]) =>
    [...windows].filter((w) => w.kind === kind).sort((a, b) => b.usedPercent - a.usedPercent)[0];
  return tightest("weekly") ?? tightest("monthly") ?? windows[0];
}

export function HomeUsageStrip(props: {
  readonly gutter: number;
  readonly selectedEnvironmentId: EnvironmentId | null;
}) {
  const gt = useGT();
  const m = useMessages();
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  const now = useNowMinuteMs();
  const colors = useProviderColors();
  const presentations = useAtomValue(environmentPresentations.presentationsWithProvidersAtom);
  const refreshProviders = useAtomCommand(serverEnvironment.refreshProviders, {
    reportFailure: false,
  });
  const [openKind, setOpenKind] = useState<UsageProviderKind | null>(null);
  const [refreshing, setRefreshing] = useState(false);

  const entries = [...presentations.entries()].filter(
    ([envId, presentation]) =>
      (props.selectedEnvironmentId === null || envId === props.selectedEnvironmentId) &&
      presentation.connection.phase === "connected" &&
      presentation.serverConfig != null,
  );

  const providers = entries.flatMap(
    ([, presentation]) => presentation.serverConfig?.providers ?? [],
  );
  const groups = PROVIDER_ORDER.flatMap((kind) => {
    const driverKind = driverForKind(kind);
    if (driverKind === null) return [];
    const defaultId = defaultInstanceIdForDriver(driverKind);
    const instances = [...providersWithLimits(providers)]
      .filter(
        (p) =>
          p.driver === driverKind &&
          (p.usageLimits!.windows.length > 0 ||
            p.usageLimits!.unavailable?.reason === "probeFailed"),
      )
      .sort((a, b) => Number(b.instanceId === defaultId) - Number(a.instanceId === defaultId));
    return instances.length > 0
      ? [{ kind, label: PROVIDER_LABEL[kind], color: colors[kind], driverKind, instances }]
      : [];
  });

  if (groups.length === 0) return null;

  const activeGroup = openKind !== null ? (groups.find((g) => g.kind === openKind) ?? null) : null;
  const environmentIds = entries.map(([envId]) => envId);

  const handleRefresh = () => {
    if (refreshing || environmentIds.length === 0) return;
    setRefreshing(true);
    void Promise.allSettled(
      environmentIds.map((environmentId) =>
        refreshUsageLimits(environmentId, () => refreshProviders({ environmentId, input: {} })),
      ),
    ).finally(() => setRefreshing(false));
  };

  return (
    <>
      <ScrollView
        horizontal
        showsHorizontalScrollIndicator={false}
        style={{ marginHorizontal: -props.gutter, overflow: "visible" }}
        contentContainerStyle={{ paddingHorizontal: 20, paddingBottom: 8, gap: 8 }}
      >
        {groups.map(({ kind, label, color, driverKind, instances }) => {
          const primary = instances[0]!;
          const main = mainWindow(primary);
          const extras = primary.usageLimits!.windows.filter((w) => w !== main);
          const pct = main ? remainingPercent(main) : null;
          const credits = primary.usageLimits!.resetCredits?.availableCount ?? 0;
          return (
            <Pressable
              key={kind}
              accessibilityRole="button"
              accessibilityLabel={
                pct !== null ? gt`${{ label }}: ${{ pct }}% left` : gt`${{ label }}: Error`
              }
              onPress={() => setOpenKind(kind)}
              className="h-8 flex-row items-center gap-1.5 rounded-full border border-border-subtle bg-grouped-card px-2.5 active:opacity-70"
            >
              <ProviderIcon provider={driverKind} size={13} />
              {credits > 0 ? (
                <Text className="text-[11px] tabular-nums text-foreground-muted">↻{credits}</Text>
              ) : null}
              {extras.length > 0 ? (
                <View className="flex-row items-center gap-0.5">
                  {extras.map((w) => (
                    <View
                      key={w.id}
                      className={cn(
                        "size-1.5 rounded-full",
                        remainingPercent(w) === 0 ? "bg-amber-500" : "bg-foreground-tertiary/50",
                      )}
                    />
                  ))}
                </View>
              ) : null}
              {pct === null ? (
                <SymbolView
                  name="exclamationmark.triangle"
                  size={12}
                  tintColorClassName="accent-warning-foreground"
                  type="monochrome"
                />
              ) : (
                <View className="flex-row items-center gap-1.5">
                  <View className="h-1 w-7 overflow-hidden rounded-full bg-subtle">
                    <View
                      className="h-full rounded-full"
                      style={{
                        width: `${pct}%`,
                        backgroundColor: pct === 0 ? "#f59e0b" : color,
                      }}
                    />
                  </View>
                  <Text
                    className={cn(
                      "text-xs font-t3-medium tabular-nums",
                      pct === 0 ? "text-warning-foreground" : "text-foreground-muted",
                    )}
                  >
                    {pct}%
                  </Text>
                </View>
              )}
            </Pressable>
          );
        })}
      </ScrollView>

      {activeGroup !== null ? (
        <Sheet title={activeGroup.label} onClose={() => setOpenKind(null)}>
          <ScrollView
            contentInsetAdjustmentBehavior="automatic"
            showsVerticalScrollIndicator={false}
            contentContainerClassName="gap-4 px-5 pt-4"
            contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 16) + 16 }}
          >
            {activeGroup.instances.map((instance) => {
              const limits = instance.usageLimits!;
              const notice = limits.windows.length === 0 ? limitsNotice(limits, m) : null;
              const instanceCredits = limits.resetCredits?.availableCount ?? 0;
              return (
                <View
                  key={instance.instanceId}
                  className="gap-3 rounded-[20px] border-continuous bg-grouped-card p-4"
                >
                  {activeGroup.instances.length > 1 ? (
                    <Text className="text-sm font-t3-semibold text-foreground" numberOfLines={1}>
                      {instance.displayName ?? instance.auth.email ?? instance.instanceId}
                    </Text>
                  ) : null}
                  {notice ? (
                    <View className="flex-row items-center gap-1.5">
                      <SymbolView
                        name="exclamationmark.triangle"
                        size={14}
                        tintColorClassName="accent-warning-foreground"
                        type="monochrome"
                      />
                      <Text className="min-w-0 flex-1 text-xs text-warning-foreground">
                        {notice}
                      </Text>
                    </View>
                  ) : null}
                  {limits.windows.map((w) => {
                    const left = remainingPercent(w);
                    const resets = formatResetsIn(w, now, m, "refill");
                    return (
                      <View key={w.id} className="gap-1.5">
                        <View className="flex-row items-baseline justify-between gap-2">
                          <Text
                            className="min-w-0 flex-1 text-sm text-foreground"
                            numberOfLines={1}
                          >
                            {w.label}
                          </Text>
                          <View className="shrink-0 flex-row items-baseline gap-1.5">
                            <Text className="text-sm font-t3-medium tabular-nums text-foreground">
                              {left}%
                            </Text>
                            {resets ? (
                              <Text className="text-xs text-foreground-muted">{resets}</Text>
                            ) : null}
                          </View>
                        </View>
                        <UsageBar
                          value={left}
                          tone={left === 0 ? "warning" : null}
                          color={activeGroup.color}
                        />
                      </View>
                    );
                  })}
                  {instanceCredits > 0 ? (
                    <Text className="text-xs text-foreground-muted">
                      {gt`${{ count: instanceCredits }} free resets`}
                    </Text>
                  ) : null}
                </View>
              );
            })}

            <View className="flex-row gap-3">
              <View className="flex-1">
                <Button
                  label={refreshing ? gt`Refreshing…` : gt`Refresh usage`}
                  tone="secondary"
                  disabled={refreshing}
                  onPress={handleRefresh}
                />
              </View>
              <View className="flex-1">
                <Button
                  label={gt`Open full Usage`}
                  onPress={() => {
                    setOpenKind(null);
                    openSettings(navigation, "SettingsUsage");
                  }}
                />
              </View>
            </View>
          </ScrollView>
        </Sheet>
      ) : null}
    </>
  );
}

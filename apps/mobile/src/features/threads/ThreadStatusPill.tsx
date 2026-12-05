import {
  resolveThreadStatusLimits,
  type ThreadPromptCache,
  type ThreadStatusUsageInput,
} from "@t3tools/client-runtime/state/thread-status-usage";
import { formatTokens } from "@t3tools/shared/usageFormat";
import { formatDuration } from "@t3tools/shared/usageLimitsCopy";
import { useGT, useMessages } from "gt-react-native";
import { Pressable, ScrollView, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { Sheet } from "../../components/ui/Sheet";
import { useNowMinuteMs } from "../../lib/clock";
import { cn } from "../../lib/cn";
import { useAppearancePreferences } from "../settings/appearance/AppearancePreferencesProvider";
import { UsageBar, UsageRing, usageToneColor, type UsageTone } from "./ComposerContextUsage";
import { useVisibleSecondClock } from "./use-visible-second-clock";

function limitTone(left: number): UsageTone {
  return left <= 10 ? "error" : left <= 20 ? "warning" : null;
}

function ColdCache(props: { readonly spelledOut: boolean }) {
  const gt = useGT();
  return (
    <View
      className="flex-row items-center gap-1"
      accessibilityLabel={gt({ context: "the prompt cache has expired" })`Cold`}
    >
      <SymbolView
        name="snowflake"
        size={13}
        tintColorClassName="accent-icon-muted"
        type="monochrome"
      />
      {props.spelledOut ? (
        <Text className="text-sm text-foreground-muted">
          {gt({ context: "the prompt cache has expired" })`Expired`}
        </Text>
      ) : null}
    </View>
  );
}

/** Counts an exact prompt cache down each second; isolated so only it re-renders. */
function ExactCacheWarmth(props: { readonly expiresAt: number; readonly spelledOut: boolean }) {
  const gt = useGT();
  const now = useVisibleSecondClock(true);
  const seconds = Math.floor((props.expiresAt - now) / 1_000);
  if (seconds <= 0) return <ColdCache spelledOut={props.spelledOut} />;
  const minutes = Math.floor(seconds / 60);
  return (
    <View
      className="flex-row items-center gap-1"
      accessibilityLabel={gt({ context: "the prompt cache is still valid" })`Warm`}
    >
      <SymbolView
        name="flame.fill"
        size={13}
        tintColorClassName="accent-emerald-500"
        type="monochrome"
      />
      <Text className="text-xs font-t3-medium tabular-nums text-foreground">
        {minutes}:{String(seconds % 60).padStart(2, "0")}
      </Text>
    </View>
  );
}

function CacheWarmth(props: {
  readonly cache: ThreadPromptCache;
  readonly now: number;
  readonly spelledOut?: boolean;
}) {
  const gt = useGT();
  const spelledOut = props.spelledOut === true;
  if (props.cache.kind === "exact") {
    return <ExactCacheWarmth expiresAt={props.cache.expiresAt} spelledOut={spelledOut} />;
  }
  const idle = props.now - props.cache.lastUsedAt;
  if (idle >= props.cache.coldAfterMs) return <ColdCache spelledOut={spelledOut} />;
  const fading = idle >= props.cache.fadingAfterMs;
  const label = fading
    ? gt({ context: "the prompt cache may have partly expired" })`Fading`
    : gt({ context: "the prompt cache is still valid" })`Warm`;
  return (
    <View className="flex-row items-center gap-1" accessibilityLabel={label}>
      <SymbolView
        name="flame.fill"
        size={13}
        tintColorClassName={fading ? "accent-warning-foreground" : "accent-emerald-500"}
        type="monochrome"
      />
      {spelledOut ? (
        <Text className="text-sm text-foreground-muted">
          {fading
            ? gt({ context: "estimated prompt cache state" })`Likely fading`
            : gt({ context: "estimated prompt cache state" })`Likely warm`}
        </Text>
      ) : null}
    </View>
  );
}

export function ThreadStatusPillButton(props: {
  readonly usage: ThreadStatusUsageInput;
  readonly cache: ThreadPromptCache | null;
  readonly onPress: () => void;
}) {
  const gt = useGT();
  const now = useNowMinuteMs();
  const { themeVariables } = useAppearancePreferences();
  const { tightest } = resolveThreadStatusLimits(props.usage, now);
  if (props.cache === null && tightest === null) return null;

  const tone = tightest ? limitTone(tightest.left) : null;
  const ringColor = usageToneColor(tone, themeVariables);

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={gt`Usage limits and prompt cache`}
      onPress={props.onPress}
      className="h-8 flex-row items-center gap-1.5 rounded-full px-2 active:opacity-65"
    >
      {props.cache !== null ? <CacheWarmth cache={props.cache} now={now} /> : null}
      {props.cache !== null && tightest !== null ? (
        <View className="h-3 w-px bg-border-subtle" />
      ) : null}
      {tightest !== null ? (
        <View className="flex-row items-center gap-1">
          <UsageRing value={tightest.left} size={13} color={ringColor} />
          <Text
            className={cn(
              "text-xs font-t3-medium tabular-nums",
              tone === "error"
                ? "text-danger-foreground"
                : tone === "warning"
                  ? "text-warning-foreground"
                  : "text-foreground-muted",
            )}
          >
            {tightest.left}%
          </Text>
        </View>
      ) : null}
    </Pressable>
  );
}

export function ThreadStatusSheet(props: {
  readonly usage: ThreadStatusUsageInput;
  readonly cache: ThreadPromptCache | null;
  readonly onCompact: (() => void) | null;
  readonly onOpenUsage: () => void;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const insets = useSafeAreaInsets();
  const now = useNowMinuteMs();
  const { limits } = resolveThreadStatusLimits(props.usage, now);
  const context = props.usage.contextWindow;
  const contextUsed =
    context?.usedPercentage != null
      ? Math.round(Math.max(0, Math.min(100, context.usedPercentage)))
      : null;

  return (
    <Sheet title={gt`Usage limits and prompt cache`} onClose={props.onClose}>
      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        showsVerticalScrollIndicator={false}
        contentContainerClassName="gap-4 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 16) + 16 }}
      >
        {limits.length > 0 ? (
          <View className="gap-3.5 rounded-[20px] border-continuous bg-grouped-card p-4">
            {limits.map((limit) => {
              const tone = limitTone(limit.left);
              return (
                <View key={limit.key} className="gap-1.5">
                  <View className="flex-row items-baseline justify-between gap-2">
                    <View className="min-w-0 flex-1 flex-row items-baseline gap-1.5">
                      <Text
                        className="shrink text-sm font-t3-medium text-foreground"
                        numberOfLines={1}
                      >
                        {limit.label}
                      </Text>
                      {limit.resetsAt !== null && limit.resetsAt > now ? (
                        <Text className="shrink-0 text-xs text-foreground-muted" numberOfLines={1}>
                          {gt`resets in ${{ duration: formatDuration(limit.resetsAt - now, m) }}`}
                        </Text>
                      ) : null}
                    </View>
                    <Text
                      className={cn(
                        "shrink-0 text-sm font-t3-medium tabular-nums",
                        tone === "error"
                          ? "text-danger-foreground"
                          : tone === "warning"
                            ? "text-warning-foreground"
                            : "text-foreground",
                      )}
                    >
                      {gt`${{ left: limit.left }}% left`}
                    </Text>
                  </View>
                  <UsageBar value={limit.left} tone={tone} />
                </View>
              );
            })}
          </View>
        ) : null}

        {context !== null || props.cache !== null ? (
          <View className="gap-3.5 rounded-[20px] border-continuous bg-grouped-card p-4">
            {context !== null ? (
              <View className="gap-2">
                <View className="flex-row items-baseline justify-between gap-3">
                  <Text className="text-sm font-t3-medium text-foreground">
                    {gt({ context: "context window row label" })`Context`}
                  </Text>
                  <Text className="text-sm tabular-nums text-foreground-muted">
                    {context.maxTokens != null && context.maxTokens > 0
                      ? `${formatTokens(context.usedTokens)} / ${formatTokens(context.maxTokens)}`
                      : formatTokens(context.usedTokens)}
                  </Text>
                </View>
                {contextUsed !== null ? (
                  <UsageBar value={contextUsed} tone={limitTone(100 - contextUsed)} />
                ) : null}
                {props.onCompact !== null ? (
                  <View className="items-end pt-1">
                    <Button
                      label={gt({ context: "button, compact the thread's context now" })`Compact`}
                      onPress={() => {
                        props.onClose();
                        props.onCompact?.();
                      }}
                    />
                  </View>
                ) : null}
              </View>
            ) : null}

            {context !== null && props.cache !== null ? (
              <View className="h-px bg-border-subtle" />
            ) : null}

            {props.cache !== null ? (
              <View className="flex-row items-center justify-between gap-3">
                <Text className="text-sm font-t3-medium text-foreground">{gt`Prompt cache`}</Text>
                <CacheWarmth cache={props.cache} now={now} spelledOut />
              </View>
            ) : null}
          </View>
        ) : null}

        <Button
          label={gt`Open usage`}
          tone="secondary"
          onPress={() => {
            props.onClose();
            props.onOpenUsage();
          }}
        />
      </ScrollView>
    </Sheet>
  );
}

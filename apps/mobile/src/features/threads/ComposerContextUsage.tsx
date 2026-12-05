import { formatTokens } from "@t3tools/shared/usageFormat";
import { useGT } from "gt-react-native";
import { useState } from "react";
import { Pressable, ScrollView, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { Circle, Svg } from "react-native-svg";

import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { Sheet } from "../../components/ui/Sheet";
import { cn } from "../../lib/cn";
import { useAppearancePreferences } from "../settings/appearance/AppearancePreferencesProvider";

const RING_RADIUS = 6;
const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS;

export type UsageTone = "error" | "warning" | null;

export function usageToneColor(
  tone: UsageTone,
  themeVariables: Readonly<Record<string, string>>,
): string {
  if (tone === "error") return themeVariables["--color-danger-foreground"] ?? "#ef4444";
  if (tone === "warning") return themeVariables["--color-warning-foreground"] ?? "#f59e0b";
  return themeVariables["--color-foreground-muted"] ?? "#737373";
}

export function UsageRing(props: {
  readonly value: number;
  readonly size?: number;
  readonly color: string;
}) {
  const size = props.size ?? 14;
  const clamped = Math.max(0, Math.min(100, props.value));
  const filled = (clamped / 100) * RING_CIRCUMFERENCE;
  return (
    <Svg width={size} height={size} viewBox="0 0 16 16" accessible={false}>
      <Circle
        cx={8}
        cy={8}
        r={RING_RADIUS}
        fill="none"
        stroke={props.color}
        strokeWidth={2}
        opacity={0.25}
      />
      <Circle
        cx={8}
        cy={8}
        r={RING_RADIUS}
        fill="none"
        stroke={props.color}
        strokeWidth={2}
        strokeLinecap="round"
        strokeDasharray={`${filled} ${RING_CIRCUMFERENCE}`}
        rotation={-90}
        origin="8, 8"
      />
    </Svg>
  );
}

export function UsageBar(props: {
  readonly value: number;
  readonly tone: UsageTone;
  readonly color?: string | null;
}) {
  const clamped = Math.max(0, Math.min(100, props.value));
  return (
    <View className="h-1.5 flex-row overflow-hidden rounded-full bg-subtle">
      <View
        className={cn(
          "h-full rounded-full",
          props.tone === "error"
            ? "bg-red-500"
            : props.tone === "warning"
              ? "bg-amber-500"
              : "bg-foreground",
        )}
        style={[
          { flex: clamped },
          props.tone === null && props.color ? { backgroundColor: props.color } : undefined,
        ]}
      />
      <View style={{ flex: 100 - clamped }} />
    </View>
  );
}

export function ComposerContextUsage(props: {
  readonly usedTokens: number;
  readonly usedPercentage: number | null;
  readonly maxTokens: number | null;
  readonly size?: "regular" | "large";
  /** Null while the thread cannot be compacted right now. */
  readonly onCompact: (() => void) | null;
}) {
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const { themeVariables } = useAppearancePreferences();
  const [sheetOpen, setSheetOpen] = useState(false);

  const used =
    props.usedPercentage === null
      ? null
      : Math.round(Math.max(0, Math.min(100, props.usedPercentage)));
  const usedTokens = formatTokens(props.usedTokens);
  const tone: UsageTone =
    used === null ? null : used >= 90 ? "error" : used >= 80 ? "warning" : null;
  const ringColor = usageToneColor(tone, themeVariables);
  const compactButtonLabel = gt({ context: "button, compact the thread's context now" })`Compact`;

  return (
    <>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={
          used !== null
            ? gt`Context: ${{ used }}% used`
            : gt`Context: ${{ usedTokens }} tokens used`
        }
        onPress={() => setSheetOpen(true)}
        className="h-[44px] shrink-0 flex-row items-center gap-1 rounded-xl px-1.5 active:bg-subtle"
      >
        {used !== null ? (
          <UsageRing value={used} size={props.size === "large" ? 16 : 14} color={ringColor} />
        ) : null}
        <Text
          className={cn(
            props.size === "large" ? "text-sm font-t3-medium" : "text-xs font-t3-medium",
            "tabular-nums",
            tone === "error"
              ? "text-danger-foreground"
              : tone === "warning"
                ? "text-warning-foreground"
                : "text-foreground-muted",
          )}
          numberOfLines={1}
        >
          {used !== null ? `${used}%` : usedTokens}
        </Text>
      </Pressable>

      {sheetOpen ? (
        <Sheet
          title={gt({ context: "context window sheet title" })`Context`}
          onClose={() => setSheetOpen(false)}
        >
          <ScrollView
            contentInsetAdjustmentBehavior="automatic"
            showsVerticalScrollIndicator={false}
            contentContainerClassName="gap-4 px-5 pt-4"
            contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 16) + 16 }}
          >
            <View className="gap-3 rounded-[20px] border-continuous bg-grouped-card p-4">
              <View className="flex-row items-baseline justify-between gap-3">
                <Text className="text-sm font-t3-medium text-foreground">
                  {gt({ context: "context window row label" })`Context`}
                </Text>
                <Text className="text-sm tabular-nums text-foreground-muted">
                  {props.maxTokens !== null && props.maxTokens > 0
                    ? `${usedTokens} / ${formatTokens(props.maxTokens)}`
                    : usedTokens}
                </Text>
              </View>
              {used !== null ? <UsageBar value={used} tone={tone} /> : null}
              <View className="flex-row items-center justify-between gap-3 pt-1">
                <Text className="text-xs tabular-nums text-foreground-muted">
                  {used !== null ? gt`${{ used }}% used` : gt`${{ usedTokens }} tokens used`}
                </Text>
                <Button
                  label={compactButtonLabel}
                  disabled={props.onCompact === null}
                  onPress={() => {
                    setSheetOpen(false);
                    props.onCompact?.();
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

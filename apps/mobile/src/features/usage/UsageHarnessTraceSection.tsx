import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { formatCount, formatPercent, formatTokens } from "@t3tools/shared/usageFormat";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { T, useGT } from "gt-react-native";
import { View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { useFormattingLocale } from "../../i18n/formattingLocale";
import { cn } from "../../lib/cn";
import { serverEnvironment } from "../../state/server";
import { SettingsSection } from "../settings/components/SettingsSection";

interface MetricRow {
  readonly key: string;
  readonly label: string;
  readonly value: string;
  readonly detail?: string;
}

function MetricsCard(props: {
  readonly title: string;
  readonly rows: readonly MetricRow[];
  readonly footer?: string;
}) {
  if (props.rows.length === 0) return null;
  return (
    <SettingsSection title={props.title} footer={props.footer}>
      {props.rows.map((row, index) => (
        <View
          key={row.key}
          className={cn("gap-0.5 px-4 py-3", index > 0 && "border-t border-border-subtle")}
        >
          <View className="flex-row items-baseline justify-between gap-3">
            <Text
              className="min-w-0 flex-1 text-sm font-t3-medium text-foreground"
              numberOfLines={1}
            >
              {row.label}
            </Text>
            <Text className="shrink-0 text-sm font-t3-medium tabular-nums text-foreground">
              {row.value}
            </Text>
          </View>
          {row.detail ? (
            <Text className="text-xs tabular-nums text-foreground-muted" numberOfLines={1}>
              {row.detail}
            </Text>
          ) : null}
        </View>
      ))}
    </SettingsSection>
  );
}

export function UsageHarnessTraceSection(props: {
  readonly environmentId: EnvironmentId;
  readonly days: number;
  readonly label?: string | undefined;
}) {
  const gt = useGT();
  const locale = useFormattingLocale();
  const result = useAtomValue(
    serverEnvironment.harnessTraceSummary({
      environmentId: props.environmentId,
      input: { days: props.days },
    }),
  );
  const data = AsyncResult.getOrElse(result, () => null);
  if (!data?.available) return null;

  const count = (n: number) => formatCount(n, locale);
  const pct = (n: number) => formatPercent(n / 100, undefined, locale);
  const namedReads = data.duplicateReads.filter((row) => row.basename !== null);
  const { friction } = data;
  const stores = Object.entries(data.liveCounts)
    .map(([name, n]) => `${name} ${count(n)}`)
    .join(" · ");

  return (
    <View className="gap-4 border-t border-border-subtle pt-4">
      <View className="flex-row items-baseline justify-between gap-2 px-1">
        <Text className="text-base font-t3-semibold text-foreground">
          <T>Cache &amp; Friction</T>
        </Text>
        {props.label ? (
          <Text className="text-xs text-foreground-muted" numberOfLines={1}>
            {props.label}
          </Text>
        ) : null}
      </View>

      <MetricsCard
        title={gt`Cache efficiency`}
        rows={data.harnesses.map((h) => ({
          key: h.harness,
          label: h.harness,
          value: pct(h.cacheHitPct),
          detail: gt`${{ turns: count(h.turns) }} turns · ${{ tokens: formatTokens(h.cacheWriteTok) }} written · ${{ busts: count(h.busts) }} busts`,
        }))}
      />

      <MetricsCard
        title={gt`Cache busts`}
        rows={data.bustBreakdown.map((b) => ({
          key: b.reason,
          label: b.reason,
          value: pct(b.sharePct),
          detail: gt`${{ busts: count(b.count) }} busts · ${{ tokens: formatTokens(b.cacheWriteTok) }} written`,
        }))}
      />

      <MetricsCard
        title={gt`Top context-growing tools`}
        rows={data.topTools.slice(0, 5).map((t) => ({
          key: t.tool,
          label: t.tool,
          value: formatTokens(t.totalDeltaTok),
          detail: gt`${{ calls: count(t.calls) }} calls`,
        }))}
      />

      <MetricsCard
        title={gt`Most re-read files`}
        rows={namedReads.slice(0, 5).map((r, index) => ({
          key: `${r.basename ?? ""}:${index}`,
          label: r.basename ?? "",
          value: formatTokens(r.totalDeltaTok),
          detail: gt`${{ reads: count(r.reads) }} reads`,
        }))}
        footer={
          namedReads.length < data.duplicateReads.length
            ? gt`Earlier repeated reads have no recorded filename.`
            : undefined
        }
      />

      {friction ? (
        <>
          <MetricsCard
            title={gt`Session depth`}
            rows={friction.sessionDepth.map((d) => ({
              key: d.depth,
              label: d.depth.match(/\(([^)]+)\)/)?.[1] ?? d.depth,
              value: formatTokens(d.avgBurn),
              detail: gt`${{ prompts: count(d.prompts) }} prompts · ${{ bustRate: pct(d.bustPct) }} bust rate`,
            }))}
          />

          <MetricsCard
            title={gt`Permission stalls`}
            rows={friction.permissionRequests.slice(0, 5).map((p, index) => ({
              key: `${p.harness}:${p.tool}:${index}`,
              label: `${p.harness} · ${p.tool}`,
              value: p.avgWaitS === null ? gt`Unknown` : gt`${{ seconds: p.avgWaitS }}s`,
              detail: gt`${{ requests: count(p.requests) }} requests`,
            }))}
          />

          <MetricsCard
            title={gt`Prompt friction`}
            rows={[
              {
                key: "repeated",
                label: gt`Repeated`,
                value: formatTokens(friction.repeatedTotalBurn),
                detail: gt`${{ count: count(friction.repeatedCount) }} prompts`,
              },
              {
                key: "after-interrupt",
                label: gt`After interruption`,
                value: formatTokens(friction.afterInterruptBurn),
                detail: gt`${{ count: count(friction.afterInterruptCount) }} prompts`,
              },
            ]}
          />
        </>
      ) : null}

      {stores ? (
        <Text className="px-1 text-xs text-foreground-muted">
          {gt`All-time store counts · ${{ stores }}`}
        </Text>
      ) : null}
    </View>
  );
}

import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts";
import { formatCount, formatPercent, formatTokens } from "@t3tools/shared/usageFormat";
import { AsyncResult } from "effect/reactivity";
import { T, useGT, useLocale } from "gt-react";

import { serverEnvironment } from "../../state/server";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "../ui/table";

function MetricsTable({
  title,
  headers,
  rows,
}: {
  title: string;
  headers: readonly string[];
  rows: readonly (readonly string[])[];
}) {
  if (rows.length === 0) return null;
  return (
    <div className="min-w-0 space-y-1">
      <h3 className="text-sm font-medium">{title}</h3>
      <Table aria-label={title}>
        <TableHeader>
          <TableRow>
            {headers.map((header) => (
              <TableHead key={header} scope="col">
                {header}
              </TableHead>
            ))}
          </TableRow>
        </TableHeader>
        <TableBody>
          {rows.map((row, index) => (
            // oxlint-disable-next-line react/no-array-index-key -- read-only rank slots can have identical basenames and counts.
            <TableRow key={index}>
              {row.map((cell, column) => (
                <TableCell key={headers[column]}>{cell}</TableCell>
              ))}
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </div>
  );
}

export function UsageHarnessTraceSection({
  environmentId,
  days,
  label,
}: {
  environmentId: EnvironmentId;
  days: number;
  label?: string | undefined;
}) {
  const gt = useGT();
  const locale = useLocale();
  const result = useAtomValue(
    serverEnvironment.harnessTraceSummary({ environmentId, input: { days } }),
  );
  const data = AsyncResult.getOrElse(result, () => null);
  if (!data?.available) return null;
  const count = (n: number) => formatCount(n, locale);
  const pct = (n: number) => formatPercent(n / 100);
  const namedReads = data.duplicateReads.filter((row) => row.basename !== null);
  const { friction } = data;
  const stores = Object.entries(data.liveCounts)
    .map(([name, n]) => `${name} ${count(n)}`)
    .join(" · ");
  return (
    <section className="mt-6 space-y-4 border-t pt-5">
      <div className="flex items-baseline justify-between gap-2">
        <h2 className="text-base font-semibold">
          <T>Cache &amp; Friction</T>
        </h2>
        {label && <span className="text-xs text-muted-foreground">{label}</span>}
      </div>
      <div className="grid gap-x-8 gap-y-5 tabular-nums xl:grid-cols-2">
        <MetricsTable
          title={gt("Cache efficiency")}
          headers={[gt("Harness"), gt("Turns"), gt("Cache hit"), gt("Write tokens"), gt("Busts")]}
          rows={data.harnesses.map((h) => [
            h.harness,
            count(h.turns),
            pct(h.cacheHitPct),
            formatTokens(h.cacheWriteTok),
            count(h.busts),
          ])}
        />
        <MetricsTable
          title={gt("Cache busts")}
          headers={[gt("Reason"), gt("Busts"), gt("Write tokens"), gt("Share")]}
          rows={data.bustBreakdown.map((b) => [
            b.reason,
            count(b.count),
            formatTokens(b.cacheWriteTok),
            pct(b.sharePct),
          ])}
        />
        <MetricsTable
          title={gt("Top context-growing tools")}
          headers={[gt("Tool"), gt("Calls"), gt("Added tokens")]}
          rows={data.topTools
            .slice(0, 5)
            .map((t) => [t.tool, count(t.calls), formatTokens(t.totalDeltaTok)])}
        />
        <div>
          <MetricsTable
            title={gt("Most re-read files")}
            headers={[gt("File"), gt("Reads"), gt("Added tokens")]}
            rows={namedReads
              .slice(0, 5)
              .map((r) => [r.basename ?? "", count(r.reads), formatTokens(r.totalDeltaTok)])}
          />
          {namedReads.length < data.duplicateReads.length && (
            <p className="text-xs text-muted-foreground">
              <T>Earlier repeated reads have no recorded filename.</T>
            </p>
          )}
        </div>
        {friction && (
          <>
            <MetricsTable
              title={gt("Session depth")}
              headers={[
                gt("Prior prompts"),
                gt("Prompts"),
                gt("Avg. uncached tokens"),
                gt("Bust rate"),
              ]}
              rows={friction.sessionDepth.map((d) => [
                d.depth.match(/\(([^)]+)\)/)?.[1] ?? d.depth,
                count(d.prompts),
                formatTokens(d.avgBurn),
                pct(d.bustPct),
              ])}
            />
            <MetricsTable
              title={gt("Permission stalls")}
              headers={[gt("Harness"), gt("Tool"), gt("Requests"), gt("Avg. wait")]}
              rows={friction.permissionRequests
                .slice(0, 5)
                .map((p) => [
                  p.harness,
                  p.tool,
                  count(p.requests),
                  p.avgWaitS === null ? gt("Unknown") : gt("{seconds}s", { seconds: p.avgWaitS }),
                ])}
            />
            <MetricsTable
              title={gt("Prompt friction")}
              headers={[gt("Prompts"), gt("Count"), gt("Uncached tokens")]}
              rows={[
                [
                  gt("Repeated"),
                  count(friction.repeatedCount),
                  formatTokens(friction.repeatedTotalBurn),
                ],
                [
                  gt("After interruption"),
                  count(friction.afterInterruptCount),
                  formatTokens(friction.afterInterruptBurn),
                ],
              ]}
            />
          </>
        )}
      </div>
      {stores && (
        <p className="text-xs text-muted-foreground">
          {gt("All-time store counts · {stores}", { stores })}
        </p>
      )}
    </section>
  );
}

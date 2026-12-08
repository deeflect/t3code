import { useGT } from "gt-react";

import { useFormattingLocale } from "../../i18n/I18nProvider";
import { formatContextWindowTokens } from "../../lib/contextWindow";
import { cn } from "../../lib/utils";
import { Button } from "../ui/button";
import { Popover, PopoverClose, PopoverPopup, PopoverTrigger } from "../ui/popover";

const RING_LENGTH = 2 * Math.PI * 6;

/** A static ring filled clockwise from the top to `value` percent, in the current text color. */
export function UsageRing({
  value,
  className,
}: {
  readonly value: number;
  readonly className?: string | null;
}) {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 16 16"
      fill="none"
      strokeWidth="2"
      className={cn("size-3.5 shrink-0 -rotate-90", className)}
    >
      <circle cx="8" cy="8" r="6" stroke="currentColor" opacity="0.25" />
      <circle
        cx="8"
        cy="8"
        r="6"
        stroke="currentColor"
        strokeLinecap="round"
        strokeDasharray={`${(Math.max(0, Math.min(100, value)) / 100) * RING_LENGTH} ${RING_LENGTH}`}
      />
    </svg>
  );
}

export type UsageTone = "error" | "warning" | null;

/** A thin static bar filled to `value` percent. */
export function UsageBar({ value, tone }: { readonly value: number; readonly tone: UsageTone }) {
  return (
    <span aria-hidden="true" className="block h-1 overflow-hidden rounded-full bg-foreground/10">
      <span
        className={cn(
          "block h-full rounded-full",
          tone === "error" ? "bg-error" : tone === "warning" ? "bg-warning" : "bg-foreground/70",
        )}
        style={{ width: `${Math.max(0, Math.min(100, value))}%` }}
      />
    </span>
  );
}

/** The thread's context usage beside the composer's send controls; opens the token count and a compact action. */
export function ComposerContextUsage(props: {
  readonly usedTokens: number;
  readonly usedPercentage: number | null;
  readonly maxTokens: number | null;
  /** Null while the thread cannot be compacted right now. */
  readonly onCompact: (() => void) | null;
}) {
  const gt = useGT();
  const formattingLocale = useFormattingLocale();
  const used =
    props.usedPercentage === null
      ? null
      : Math.round(Math.max(0, Math.min(100, props.usedPercentage)));
  const usedTokens = formatContextWindowTokens(props.usedTokens, formattingLocale);
  const tone: UsageTone =
    used === null ? null : used >= 90 ? "error" : used >= 80 ? "warning" : null;
  return (
    <Popover>
      <PopoverTrigger
        aria-label={
          used !== null
            ? gt`Context: ${{ used }}% used`
            : gt`Context: ${{ usedTokens }} tokens used`
        }
        render={
          <button
            type="button"
            data-composer-context-usage
            className={cn(
              "flex h-7 shrink-0 cursor-pointer items-center gap-1.5 rounded-md px-1.5 text-sm tabular-nums text-muted-foreground outline-none hover:bg-foreground/[0.06] focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring data-popup-open:bg-foreground/[0.06]",
              tone === "error"
                ? "text-error-foreground"
                : tone === "warning" && "text-warning-foreground",
            )}
          />
        }
      >
        {used !== null ? <UsageRing value={used} className="size-4" /> : null}
        {used !== null ? `${used}%` : usedTokens}
      </PopoverTrigger>
      <PopoverPopup side="top" align="end" sideOffset={8} initialFocus={false}>
        <div className="flex w-56 flex-col gap-2.5 text-xs">
          <div className="flex items-baseline gap-2">
            <span className="font-medium text-foreground">
              {gt({ context: "context window row label" })`Context`}
            </span>
            <span className="ms-auto tabular-nums text-muted-foreground">
              {props.maxTokens !== null && props.maxTokens > 0
                ? `${usedTokens} / ${formatContextWindowTokens(props.maxTokens, formattingLocale)}`
                : usedTokens}
            </span>
          </div>
          {used !== null ? <UsageBar value={used} tone={tone} /> : null}
          <div className="flex items-center gap-2">
            {used !== null ? (
              <span className="tabular-nums text-muted-foreground">{gt`${{ used }}% used`}</span>
            ) : null}
            <span className="ms-auto">
              <PopoverClose
                render={<Button size="xs" variant="outline" />}
                disabled={props.onCompact === null}
                onClick={() => props.onCompact?.()}
              >
                {gt({ context: "button, compact the thread's context now" })`Compact`}
              </PopoverClose>
            </span>
          </div>
        </div>
      </PopoverPopup>
    </Popover>
  );
}

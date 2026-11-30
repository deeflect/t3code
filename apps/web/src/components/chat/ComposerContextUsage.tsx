import { useGT } from "gt-react";

import { formatContextWindowTokens } from "../../lib/contextWindow";
import { cn } from "../../lib/utils";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";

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

/** The thread's context usage beside the composer's send controls: a ring and percentage when the window size is known. */
export function ComposerContextUsage(props: {
  readonly usedTokens: number;
  readonly usedPercentage: number | null;
}) {
  const gt = useGT();
  const used =
    props.usedPercentage === null
      ? null
      : Math.round(Math.max(0, Math.min(100, props.usedPercentage)));
  const usedTokens = formatContextWindowTokens(props.usedTokens);
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <span
            tabIndex={0}
            data-composer-context-usage
            className={cn(
              "flex shrink-0 cursor-default items-center gap-1.5 px-1 text-sm tabular-nums text-muted-foreground",
              used !== null && used >= 90
                ? "text-error-foreground"
                : used !== null && used >= 80 && "text-warning-foreground",
            )}
          />
        }
      >
        {used !== null ? <UsageRing value={used} className="size-4" /> : null}
        {used !== null ? `${used}%` : usedTokens}
      </TooltipTrigger>
      <TooltipPopup side="top">
        {used !== null
          ? gt("Context: {used}% used", { used })
          : gt("Context: {usedTokens} tokens used", { usedTokens })}
      </TooltipPopup>
    </Tooltip>
  );
}

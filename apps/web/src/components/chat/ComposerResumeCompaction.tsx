import { mSource, msg } from "gt-react";
import { Minimize2Icon } from "lucide-react";

import type { MessageResolver } from "../../i18n/messages";
import { formatContextWindowTokens } from "~/lib/contextWindow";
import type { ComposerBannerStackItem } from "./ComposerBannerStack";

export function resumeCompactionBannerItem(
  usedTokens: number,
  onKeepFullHistory: () => void,
  resolve: MessageResolver = mSource,
  locale?: string,
): ComposerBannerStackItem {
  const tokens = formatContextWindowTokens(usedTokens, locale);
  return {
    id: "resume-compaction",
    variant: "info",
    icon: <Minimize2Icon />,
    title: resolve(msg`Prompt cache expired: next message compacts ${{ tokens }} tokens first`),
    description: resolve(msg("Your message sends right after compaction finishes.")),
    dismissLabel: resolve(msg("Keep full history")),
    onDismiss: onKeepFullHistory,
  };
}

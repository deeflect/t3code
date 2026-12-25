import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { expect, it, vi } from "vite-plus/test";

import { render } from "../../../test/render";
import { UsageHarnessTraceSection } from "./UsageHarnessTraceSection";

// oxlint-disable-next-line t3code/no-mock-soup-in-tests -- fork browser test provides static harness trace atoms.
vi.mock("../../state/server", async () => {
  const AsyncResult = await import("effect/reactivity/AsyncResult");
  const Atom = await import("effect/reactivity/Atom");
  return {
    serverEnvironment: {
      harnessTraceSummary: ({ input }: { input: { days: number } }) =>
        Atom.make(
          AsyncResult.success({
            days: input.days,
            available: input.days === 7,
            harnesses: [
              { harness: "claude", turns: 10, busts: 2, cacheWriteTok: 35, cacheHitPct: 84.5 },
            ],
            bustBreakdown: [],
            duplicateReads: [],
            worstSessions: [],
            topTools: [],
            liveCounts: { prompts: 12 },
          }),
        ),
    },
  };
});

it("shows the selected window and removes the section when its collector is unavailable", async () => {
  const environmentId = EnvironmentId.make("desk");
  await using screen = await render(
    <UsageHarnessTraceSection environmentId={environmentId} days={7} />,
  );
  await expect.element(screen.getByRole("heading", { name: "Cache & Friction" })).toBeVisible();
  await expect.element(screen.getByRole("cell", { name: "84.5%" })).toBeVisible();
  await screen.rerender(<UsageHarnessTraceSection environmentId={environmentId} days={30} />);
  await expect
    .element(screen.getByRole("heading", { name: "Cache & Friction" }))
    .not.toBeInTheDocument();
});

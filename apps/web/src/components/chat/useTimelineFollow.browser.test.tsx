import { createRef, useImperativeHandle, type Ref } from "react";
import { expect, it, vi } from "vite-plus/test";

import { fakeTimers, render } from "../../../test/render";
import { attachTimelineViewport } from "./timelineViewport";
import { useTimelineFollow } from "./useTimelineFollow";

type Follow = ReturnType<typeof useTimelineFollow>;

function Timeline({ ref }: { ref: Ref<Follow> }) {
  const follow = useTimelineFollow({
    legendListRef: { current: null },
    composerTimelineInset: 0,
    routeThreadKey: "page-scroll",
    activeThreadKey: "page-scroll",
    isServerThread: false,
    detailLoaded: false,
    conversationRows: [],
    workRows: [],
    threadStatus: "live",
    activeActivityRun: null,
    activeRunningTurnId: null,
    timelineEntries: [],
    timelineAnchorMessageId: null,
    setTimelineAnchor: vi.fn(),
  });
  useImperativeHandle(ref, () => follow);
  return <div style={{ height: 8000 }} />;
}

it("lets a wheel gesture interrupt a released PageDown but keeps command scrolling", async () => {
  const ref = createRef<Follow>();
  await using screen = await render(<Timeline ref={ref} />);
  const node = screen.container;
  node.style.cssText = "height: 500px; overflow: auto";
  node.scrollTop = 1200;
  const viewport = attachTimelineViewport(node);
  using _viewport = { [Symbol.dispose]: viewport.dispose };
  using _detach = { [Symbol.dispose]: ref.current!.attachTimelineViewport(viewport) };
  using _timers = fakeTimers();
  const tapPageDown = () => {
    ref.current!.onComposerPageScrollKeyDownStable("PageDown", false);
    ref.current!.onComposerPageScrollKeyUpStable("PageDown");
  };

  tapPageDown();
  node.dispatchEvent(new WheelEvent("wheel", { deltaY: -100 }));
  node.scrollTop -= 100;
  vi.advanceTimersByTime(200);
  expect(node.scrollTop).toBe(1100);

  tapPageDown();
  viewport.navigate({ releasesFollow: false });
  vi.advanceTimersByTime(200);
  expect(node.scrollTop).toBeGreaterThan(1100);
});

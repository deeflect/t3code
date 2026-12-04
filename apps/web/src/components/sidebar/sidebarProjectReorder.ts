import { flushSync } from "react-dom";
import { createSidebarListMotion } from "../Sidebar.motion";
import { SidebarPointerSensor } from "../Sidebar.pointer";

const ROW = "[data-reorder-project]";

function measureBucket(list: HTMLElement, source: HTMLElement) {
  const rows = Array.from(list.querySelectorAll<HTMLElement>(ROW));
  const index = rows.indexOf(source);
  if (index === -1) return [];
  // Pinning while the picker is open can leave a different bucket between two peers.
  let first = index;
  let last = index;
  while (first > 0 && rows[first - 1]!.dataset.pinBucket === source.dataset.pinBucket) first--;
  while (last + 1 < rows.length && rows[last + 1]!.dataset.pinBucket === source.dataset.pinBucket)
    last++;

  return rows.slice(first, last + 1).map((row) => {
    const folder = row.dataset.sidebarRow;
    const head = folder ? row.closest("li")! : row;
    const nodes: HTMLElement[] = [head];
    if (folder) {
      const child = `[data-sidebar-parent="${CSS.escape(folder)}"]`;
      for (
        let next = head.nextElementSibling;
        next instanceof HTMLElement;
        next = next.nextElementSibling
      ) {
        if (!next.querySelector(child)) break;
        nodes.push(next);
      }
    }
    const rect = head.getBoundingClientRect();
    const bottom = nodes.length === 1 ? rect.bottom : nodes.at(-1)!.getBoundingClientRect().bottom;
    return {
      row,
      nodes,
      top: rect.top,
      bottom,
      midpoint: (rect.top + bottom) / 2,
      left: rect.left,
      right: rect.right,
    };
  });
}

export function attachProjectReorder(
  list: HTMLElement,
  onDrop: (source: string, target: string) => void,
  listMotion?: ReturnType<typeof createSidebarListMotion> | null,
) {
  const motion = listMotion ?? createSidebarListMotion(list);
  const scroller = list.closest<HTMLElement>('[data-slot="scroll-area-viewport"]');
  let sensor: SidebarPointerSensor | null = null;

  function start(event: PointerEvent) {
    if (!event.isPrimary || event.button !== 0 || !(event.target instanceof Element)) return;
    const source = event.target.closest<HTMLElement>(ROW);
    if (!source) return;
    // Picker row actions own their presses, even though the option surrounds them.
    const button = event.target.closest("button");
    if (button && button !== source) return;
    sensor?.cancel();
    let blocks: ReturnType<typeof measureBucket> = [];
    let sourceIndex = -1;
    let targetIndex = -1;
    let commit: (() => void) | undefined;
    let initialScroll = 0;
    let point = { x: event.clientX, y: event.clientY };

    function move() {
      const dragged = blocks[sourceIndex];
      if (!dragged) return;
      const y = point.y + (scroller?.scrollTop ?? 0) - initialScroll;
      const first = blocks[0]!;
      const last = blocks.at(-1)!;
      const dy = Math.max(
        first.top - dragged.top,
        Math.min(last.bottom - dragged.bottom, y - event.clientY),
      );
      for (const node of dragged.nodes) node.style.transform = `translate3d(0, ${dy}px, 0)`;
      let next = sourceIndex;
      if (
        point.x >= dragged.left &&
        point.x <= dragged.right &&
        y >= first.top &&
        y <= last.bottom
      ) {
        while (next > 0 && y < blocks[next - 1]!.midpoint) next--;
        while (next + 1 < blocks.length && y >= blocks[next + 1]!.midpoint) next++;
      }
      if (next === targetIndex) return;
      const up = dragged.bottom - (blocks[sourceIndex - 1]?.bottom ?? dragged.top);
      const down = dragged.top - (blocks[sourceIndex + 1]?.top ?? dragged.bottom);
      blocks.forEach((block, index) => {
        if (block === dragged) return;
        const shift =
          index >= next && index < sourceIndex
            ? up
            : index > sourceIndex && index <= next
              ? down
              : 0;
        for (const node of block.nodes)
          node.style.transform = shift ? `translate3d(0, ${shift}px, 0)` : "";
      });
      targetIndex = next;
    }

    sensor = new SidebarPointerSensor({
      active: source.dataset.reorderProject!,
      event,
      options: {
        distance: 6,
        onAttach: () => {},
        onFinish: (started) => {
          sensor = null;
          if (!started) return;
          scroller?.removeEventListener("scroll", move);
          motion.settle(() => {
            delete list.dataset.projectSorting;
            for (const block of blocks) {
              for (const node of block.nodes) {
                node.style.removeProperty("transform");
                delete node.dataset.projectDragging;
                delete node.dataset.projectSibling;
              }
            }
            blocks[sourceIndex]?.nodes[0]?.style.removeProperty("--project-drag-height");
            if (commit) flushSync(commit);
          });
        },
        onDrop: (release) => {
          point = release;
          move();
          const target = blocks[targetIndex]?.row;
          const sourceKey = source.dataset.reorderProject;
          const targetKey = target?.dataset.reorderProject;
          if (
            sourceIndex !== targetIndex &&
            sourceKey &&
            targetKey &&
            list.contains(source) &&
            list.contains(target) &&
            list.contains(list.ownerDocument.elementFromPoint(point.x, point.y))
          ) {
            commit = () => onDrop(sourceKey, targetKey);
          }
          return true;
        },
      },
      onStart: () => {
        motion.hold();
        blocks = measureBucket(list, source);
        sourceIndex = blocks.findIndex((block) => block.row === source);
        targetIndex = sourceIndex;
        initialScroll = scroller?.scrollTop ?? 0;
        list.dataset.projectSorting = "";
        for (const [index, block] of blocks.entries()) {
          if (index === sourceIndex) {
            block.nodes[0]!.style.setProperty(
              "--project-drag-height",
              `${block.bottom - block.top}px`,
            );
            for (const node of block.nodes)
              node.dataset.projectDragging = node === block.nodes[0] ? "head" : "child";
          } else {
            for (const node of block.nodes) node.dataset.projectSibling = "";
          }
        }
        scroller?.addEventListener("scroll", move, { passive: true });
      },
      onMove: (next) => {
        point = next;
        move();
      },
      onEnd: () => {},
      onCancel: () => {},
      onPending: () => {},
      onAbort: () => {},
    });
  }

  list.addEventListener("pointerdown", start);
  return () => {
    list.removeEventListener("pointerdown", start);
    sensor?.cancel();
    if (!listMotion) motion.dispose();
  };
}

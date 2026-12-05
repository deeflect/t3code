import { createMemoryHistory } from "@tanstack/react-router";
import { ProjectId } from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import type * as Context from "effect/Context";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { AppRoot } from "~/AppRoot";
// The thread route loads ChatView lazily; its first transform would eat the test's timeout.
import "~/components/ChatView";
import { __setClientSettingsForTests, getClientSettings } from "~/hooks/useSettings";
import { useUiStateStore } from "~/uiStateStore";
import { getRouter } from "~/router";
import {
  ENVIRONMENT_ID,
  installFakeEnvironment,
  threadWithHistory,
  type FakeDriver,
} from "../../test/fakeEnvironment";
import { act, render } from "../../test/render";

// The socket is the only fake layer.
vi.mock("../../../../packages/client-runtime/src/connection/driver.ts", async (importOriginal) => {
  const [actual, { fakeDriver }, Layer] = await Promise.all([
    importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
    import("../../test/fakeEnvironment"),
    import("effect/Layer"),
  ]);
  return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
});

vi.mock(import("~/rpc/requestLatencyState"), async (original) => ({
  ...(await original()),
  trackRpcRequestSent: () => {},
}));

function pointer(type: string, x: number, y: number) {
  return new PointerEvent(type, {
    bubbles: true,
    cancelable: true,
    pointerId: 1,
    isPrimary: true,
    button: 0,
    buttons: type === "pointerup" ? 0 : 1,
    clientX: x,
    clientY: y,
  });
}

it.each(["folders", "picker"] as const)(
  "reorders projects from the %s and switches to manual",
  async (surface) => {
    await page.viewport(1400, 900);
    const extra = { id: ProjectId.make("second-project"), title: "second" };
    const pinned = {
      id: ProjectId.make("pinned"),
      title: "pinned project",
      pinnedAt: "2026-01-01T00:00:00.000Z",
    };
    const archived = {
      id: ProjectId.make("archived"),
      title: "archived project",
      archivedAt: "2026-01-01T00:00:00.000Z",
    };
    const first = threadWithHistory("first-thread", 1);
    using _environment = installFakeEnvironment(
      [
        first,
        threadWithHistory("another-first-thread", 1),
        { ...threadWithHistory("second-thread", 1), projectId: extra.id },
        { ...threadWithHistory("archived-thread", 1), projectId: archived.id },
      ],
      { extraProjects: [extra, pinned, archived] },
    );
    using cleanup = new DisposableStack();
    const original = useUiStateStore.getState();
    const settings = getClientSettings();
    cleanup.defer(() => useUiStateStore.setState(original));
    cleanup.defer(() => __setClientSettingsForTests(settings));
    useUiStateStore.setState({ projectExpandedById: {} });
    const picker = surface === "picker";
    const sort = picker ? "created_at" : "updated_at";
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      boringSidebarEnabled: !picker,
      sidebarProjectSortOrder: sort,
      onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
    });
    const router = getRouter(
      createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${first.id}`] }),
    );
    await router.load();
    await using _app = await render(<AppRoot router={router} />, {
      // AppRoot brings its own router.
      router: false,
    });
    if (picker) await userEvent.click(page.getByLabelText("Projects", { exact: true }));
    const role = picker ? "option" : "button";
    const source = page.getByRole(role, { name: /^render/ });
    const target = page.getByRole(role, { name: /^second\b/ });
    await expect.element(source).toBeVisible();
    await expect.element(target).toBeVisible();
    const sourceAbove = () =>
      Boolean(
        source.element().compareDocumentPosition(target.element()) &
        Node.DOCUMENT_POSITION_FOLLOWING,
      );
    const before = sourceAbove();
    const expanded = source.element().getAttribute("aria-expanded");
    const pinnedRow = page.getByRole(role, { name: /^pinned project/ });
    await userEvent.dragAndDrop(source, pinnedRow, { steps: 10 });
    expect(getClientSettings().sidebarProjectSortOrder).toBe(sort);
    if (picker) {
      const search = page.getByRole("combobox", { name: "Search projects" });
      await userEvent.fill(search, "e");
      await userEvent.dragAndDrop(source, target, { steps: 10 });
      expect(getClientSettings().sidebarProjectSortOrder).toBe(sort);
      await userEvent.fill(search, "");
    } else {
      const archivedRow = page.getByRole(role, { name: /^archived project/ });
      await userEvent.dragAndDrop(source, archivedRow, { steps: 10 });
      expect(getClientSettings().sidebarProjectSortOrder).toBe(sort);
    }
    const block = (row: HTMLElement) => {
      if (picker) return [row];
      const head = row.closest("li")!;
      const children = head.parentElement!.querySelectorAll(
        `:scope > :not([inert]) [data-sidebar-parent="${CSS.escape(row.dataset.sidebarRow!)}"]`,
      );
      return [head, ...Array.from(children, (child) => child.closest("li")!)];
    };
    const dragged = block(source.element() as HTMLElement);
    const displaced = block(target.element() as HTMLElement);
    if (!picker) expect(dragged.length).toBeGreaterThan(1);
    await Promise.allSettled(
      [...dragged, ...displaced].flatMap((row) =>
        row.getAnimations().map((animation) => animation.finished),
      ),
    );
    const rect = dragged[0]!.getBoundingClientRect();
    const x = rect.left + 12;
    const startY = Math.round(rect.top + rect.height / 2);
    const sign = before ? 1 : -1;
    const limit = before
      ? displaced.at(-1)!.getBoundingClientRect().bottom -
        dragged.at(-1)!.getBoundingClientRect().bottom
      : displaced[0]!.getBoundingClientRect().top - rect.top;
    const across =
      Math.round(
        (displaced[0]!.getBoundingClientRect().top +
          displaced.at(-1)!.getBoundingClientRect().bottom) /
          2,
      ) +
      sign * 2;
    const press = () => source.element().dispatchEvent(pointer("pointerdown", x, startY));
    const move = (y: number) => document.dispatchEvent(pointer("pointermove", x, y));
    const clean = () => {
      expect(dragged[0]!.closest("[data-project-sorting]")).toBeNull();
      for (const row of [...dragged, ...displaced]) {
        expect(row.style.transform).toBe("");
        expect(row.hasAttribute("data-project-dragging")).toBe(false);
        expect(row.hasAttribute("data-project-sibling")).toBe(false);
        expect(row.style.getPropertyValue("--project-drag-height")).toBe("");
      }
    };
    for (const finish of ["Escape", "pointercancel", "original"]) {
      await act(() => {
        press();
        move(startY + sign * 8);
      });
      for (const row of dragged)
        expect(row.style.transform).toBe(`translate3d(0px, ${sign * 8}px, 0px)`);
      await act(() => move(across));
      for (const row of displaced) {
        expect(row.style.transform).toContain("translate3d(");
        expect(Math.sign(new DOMMatrix(row.style.transform).m42)).toBe(-sign);
      }
      if (finish === "pointercancel") {
        await act(() => move(startY + window.innerHeight * sign));
        expect(new DOMMatrix(dragged[0]!.style.transform).m42).toBeCloseTo(limit, 2);
      }
      await act(() => {
        if (finish === "Escape") {
          document.dispatchEvent(
            new KeyboardEvent("keydown", {
              key: "Escape",
              code: "Escape",
              bubbles: true,
              cancelable: true,
            }),
          );
        } else if (finish === "pointercancel") {
          document.dispatchEvent(pointer("pointercancel", x, across));
        } else {
          const y = startY + sign * 8;
          move(y);
          document.dispatchEvent(pointer("pointerup", x, y));
        }
      });
      clean();
      expect(sourceAbove()).toBe(before);
      expect(getClientSettings().sidebarProjectSortOrder).toBe(sort);
    }
    const landing = before ? displaced.at(-1)! : displaced[0]!;
    await userEvent.dragAndDrop(source, page.elementLocator(landing), {
      steps: 10,
      targetPosition: { x: 12, y: before ? landing.offsetHeight - 2 : 2 },
    });
    await vi.waitFor(() => {
      expect(getClientSettings().sidebarProjectSortOrder).toBe("manual");
      expect(sourceAbove()).toBe(!before);
    });
    clean();
    if (picker) {
      expect(useUiStateStore.getState().sidebarProjectScopeKeys).toEqual([]);
      const search = page.getByRole("combobox", { name: "Search projects" });
      await expect.element(search).toHaveFocus();
      await userEvent.click(target, { modifiers: ["Shift"] });
      await expect.element(target).toHaveAttribute("aria-selected", "true");
      await userEvent.fill(search, "render");
      await userEvent.keyboard("{ArrowDown}{Enter}");
      await expect.element(page.getByLabelText("Projects: render", { exact: true })).toBeVisible();
    } else {
      await expect.element(source).toHaveAttribute("aria-expanded", expanded!);
      await userEvent.click(source);
      await expect.element(source).toHaveAttribute("aria-expanded", String(expanded !== "true"));
    }
  },
);

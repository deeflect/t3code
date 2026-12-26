import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { act, render } from "../../test/render";
import { AppSidebarLayout } from "./AppSidebarLayout";

it("consumes repeated Mod+B without reversing the sidebar toggle", async () => {
  await page.viewport(1280, 800);
  using _platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("Linux x86_64");
  await using screen = await render(<AppSidebarLayout>{null}</AppSidebarLayout>);
  const wrapper = screen.container.querySelector('[data-slot="sidebar-wrapper"]')!;
  const press = async (repeat: boolean) => {
    const event = new KeyboardEvent("keydown", {
      key: "b",
      ctrlKey: true,
      repeat,
      bubbles: true,
      cancelable: true,
    });
    await act(() => wrapper.dispatchEvent(event));
    expect(event.defaultPrevented).toBe(true);
  };

  expect(wrapper.getAttribute("data-sidebar-state")).toBe("expanded");
  await press(false);
  expect(wrapper.getAttribute("data-sidebar-state")).toBe("collapsed");
  await press(true);
  expect(wrapper.getAttribute("data-sidebar-state")).toBe("collapsed");
});

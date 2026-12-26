import { expect, it } from "vite-plus/test";

import { isCommentSubmitShortcut } from "./commentSubmitShortcut";

it.each([
  { ctrlKey: true, metaKey: false },
  { ctrlKey: false, metaKey: true },
])("submits only on the initial Enter press with %o", (modifiers) => {
  const event = { key: "Enter", shiftKey: false, altKey: false, ...modifiers };

  expect(isCommentSubmitShortcut(event, "reply", false)).toBe(true);
  expect(isCommentSubmitShortcut({ ...event, repeat: false }, "reply", false)).toBe(true);
  expect(isCommentSubmitShortcut({ ...event, repeat: true }, "reply", false)).toBe(false);
});

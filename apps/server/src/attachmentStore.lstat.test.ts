// oxlint-disable effecttsgo/node-builtin-import -- builds temp attachment directories and backdates symlink and file mtimes synchronously
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { describe, expect, it } from "vite-plus/test";

import { sweepStalePendingAttachments } from "./attachmentStore.ts";

describe("sweepStalePendingAttachments lstat symlink handling", () => {
  it("judges symlinks by their own mtime, prunes dangling/expired symlinks, and never touches targets or directories", () => {
    const tempRoot = NodeFS.mkdtempSync(
      NodePath.join(NodeOS.tmpdir(), "t3code-attachment-symlink-sweep-"),
    );
    const attachmentsDir = NodePath.join(tempRoot, "attachments");
    const externalDir = NodePath.join(tempRoot, "external");
    NodeFS.mkdirSync(attachmentsDir);
    NodeFS.mkdirSync(externalDir);

    try {
      const now = 1_800_000_000_000;
      const freshTimeSeconds = (now - 10_000) / 1000;
      const oldTimeSeconds = (now - 2 * 24 * 60 * 60 * 1000) / 1000;
      const oldTargetPath = NodePath.join(externalDir, "old-target.png");
      NodeFS.writeFileSync(oldTargetPath, Buffer.from("keep-old-target"));
      NodeFS.utimesSync(oldTargetPath, oldTimeSeconds, oldTimeSeconds);

      const freshSymlinkPath = NodePath.join(
        attachmentsDir,
        "pending-00000000-0000-4000-8000-000000000011.png",
      );
      NodeFS.symlinkSync(oldTargetPath, freshSymlinkPath);
      NodeFS.lutimesSync(freshSymlinkPath, freshTimeSeconds, freshTimeSeconds);

      const danglingPartialSymlinkPath = NodePath.join(
        attachmentsDir,
        "00000000-0000-4000-8000-000000000012.part",
      );
      NodeFS.symlinkSync(
        NodePath.join(externalDir, "does-not-exist.png"),
        danglingPartialSymlinkPath,
      );
      NodeFS.lutimesSync(danglingPartialSymlinkPath, freshTimeSeconds, freshTimeSeconds);

      const partialDirPath = NodePath.join(
        attachmentsDir,
        "00000000-0000-4000-8000-000000000013.part",
      );
      NodeFS.mkdirSync(partialDirPath);
      NodeFS.utimesSync(partialDirPath, oldTimeSeconds, oldTimeSeconds);

      expect(sweepStalePendingAttachments({ attachmentsDir, nowMs: now })).toEqual({ deleted: 0 });
      expect(NodeFS.lstatSync(freshSymlinkPath).isSymbolicLink()).toBe(true);
      expect(NodeFS.lstatSync(danglingPartialSymlinkPath).isSymbolicLink()).toBe(true);

      const futureNow = now + 2 * 24 * 60 * 60 * 1000;
      expect(sweepStalePendingAttachments({ attachmentsDir, nowMs: futureNow })).toEqual({
        deleted: 2,
      });
      expect(() => NodeFS.lstatSync(freshSymlinkPath)).toThrow();
      expect(() => NodeFS.lstatSync(danglingPartialSymlinkPath)).toThrow();
      expect(NodeFS.readFileSync(oldTargetPath, "utf8")).toBe("keep-old-target");
      expect(NodeFS.lstatSync(partialDirPath).isDirectory()).toBe(true);
    } finally {
      NodeFS.rmSync(tempRoot, { recursive: true, force: true });
    }
  });
});

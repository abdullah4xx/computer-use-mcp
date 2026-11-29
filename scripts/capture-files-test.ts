/**
 * Phase 10 pure/local tests. No mouse movement, no typing, no desktop input.
 * Files are created in a temporary directory and removed at the end.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  captureFilename, clampRegion, grimArgs, magickAnnotateArgs, magickCropArgs,
  parseSlurpRegion,
} from "../src/capture.js";
import {
  detectConflictDialog, safeMove, sha256File, verifyTransferItem,
} from "../src/transfer.js";

const root = mkdtempSync(join(tmpdir(), "computer-capture-"));
const sourceDir = join(root, "source");
const destDir = join(root, "dest");

try {
  // 10.3 verify_transfer: exists/size/sha256 with the source kept.
  mkdirSync(sourceDir, { recursive: true });
  mkdirSync(destDir, { recursive: true });
  const source = join(sourceDir, "ملف تجربة (1).txt");
  const destination = join(destDir, "ملف تجربة (1).txt");
  writeFileSync(source, "مرحبا % # 100%");
  const exists = await verifyTransferItem(source, destDir, "exists", "kept", 1000);
  assert.equal(exists.exists, false);
  assert.equal(exists.match, false);

  copyFileSync(source, destination);
  const size = await verifyTransferItem(source, destDir, "size", "kept", 1000);
  assert.equal(size.exists, true);
  assert.equal(size.match, true);
  assert.equal(size.size, Buffer.byteLength("مرحبا % # 100%"));

  const hash = await verifyTransferItem(source, destDir, "sha256", "kept", 1000);
  assert.equal(hash.match, true);
  const expectedHash = createHash("sha256").update("مرحبا % # 100%").digest("hex");
  assert.equal(await sha256File(source), expectedHash);

  writeFileSync(destination, "different");
  const mismatch = await verifyTransferItem(source, destDir, "sha256", "kept", 1000);
  assert.equal(mismatch.match, false);
  assert.match(mismatch.reason || "", /sha256/i);

  // 10.3 safe move: verify before deleting the source.
  const moveSource = join(sourceDir, "move.txt");
  const moveDest = join(destDir, "move.txt");
  writeFileSync(moveSource, "safe move");
  assert.equal((await safeMove(moveSource, moveDest, 1000)).ok, true);
  assert.equal((await verifyTransferItem(moveSource, destDir, "size", "removed", 1000)).match, true);
  assert.equal((await verifyTransferItem(moveDest, destDir, "size", "kept", 1000)).match, true);

  // 10.3 conflict dialog detection from fake window data.
  assert.equal(detectConflictDialog([{ title: "Replace file?" }])?.matched, "replace");
  assert.equal(detectConflictDialog([{ title: "تعارض في الملف" }])?.matched, "تعارض");
  assert.equal(detectConflictDialog([{ title: "Downloads" }]), null);

  // 10.1 screenshot command builders and slurp output parsing.
  assert.deepEqual(
    grimArgs({ region: { x: 10, y: 20, width: 300, height: 200 }, format: "jpeg", includeCursor: false }),
    ["-t", "jpeg", "-g", "10,20 300x200", "-"]
  );
  assert.deepEqual(
    grimArgs({ output: "/tmp/a.png", format: "png", scale: 0.5, includeCursor: true }),
    ["-c", "-o", "/tmp/a.png", "-t", "png", "-s", "0.5"]
  );
  assert.deepEqual(parseSlurpRegion("10,20 300×200\n"), { x: 10, y: 20, width: 300, height: 200 });
  assert.deepEqual(parseSlurpRegion("bad output"), null);
  assert.deepEqual(clampRegion({ x: 190, y: 190, width: 100, height: 100 }, 200, 200), {
    x: 190, y: 190, width: 10, height: 10,
  });
  assert.deepEqual(magickCropArgs({ x: 5, y: 6, width: 40, height: 30 }, "png"), [
    "-", "-crop", "40x30+5+6", "+repage", "png:-",
  ]);

  // 10.1 annotation builders keep the source untouched and support all shapes.
  const drawn = magickAnnotateArgs([
    { type: "rect", x: 1, y: 2, w: 30, h: 20 },
    { type: "number", x: 50, y: 50, label: "2" },
    { type: "arrow", x: 0, y: 0, x2: 100, y2: 100 },
    { type: "highlight", x: 4, y: 5, w: 10, h: 10 },
    { type: "text", x: 8, y: 9, label: "label" },
  ]).join(" ");
  for (const fragment of ["rectangle 1,2 31,22", "circle 50,50", "text", "line 0,0 100,100", "polygon"]) {
    assert.match(drawn, new RegExp(fragment.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  }
  assert.match(captureFilename("shot", "jpg", new Date("2026-11-29T09:05:07Z").getTime()), /^shot-\d{8}-\d{6}\.jpg$/);

  console.log("CAPTURE FS TESTS PASSED");
} finally {
  rmSync(root, { recursive: true, force: true });
}

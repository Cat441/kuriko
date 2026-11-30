import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readIfExists, writeNew } from "./files.ts";

const dir = () => mkdtempSync(join(tmpdir(), "kuriko-files-"));

test("readIfExists: the text, or null for no file", () => {
  const d = dir();
  assert.equal(readIfExists(join(d, "nope")), null);
  writeFileSync(join(d, "f"), "hi");
  assert.equal(readIfExists(join(d, "f")), "hi");
  assert.throws(() => readIfExists(d), /EISDIR/);
});

test("writeNew: writes a new file, and never over one that's there", () => {
  const d = dir();
  assert.equal(writeNew(join(d, "f"), "first"), true);
  assert.equal(writeNew(join(d, "f"), "second"), false);
  assert.equal(readFileSync(join(d, "f"), "utf8"), "first");
});

test("writeNew: never through a link put in the file's place", () => {
  const d = dir();
  writeFileSync(join(d, "target"), "keep");
  symlinkSync(join(d, "target"), join(d, "f"));
  assert.equal(writeNew(join(d, "f"), "planted"), false);
  assert.equal(readFileSync(join(d, "target"), "utf8"), "keep");
});

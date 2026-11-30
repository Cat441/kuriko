// Reading and writing the CLI's own files without checking first and acting later: a file can appear,
// change or be replaced in between (another run of the CLI, an editor, a git pull).
import { readFileSync, writeFileSync } from "node:fs";

/** The file's text, or null if there's no such file. */
export function readIfExists(file: string): string | null {
  try {
    return readFileSync(file, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw e;
  }
}

/** Writes a new file: false, and nothing written, if one is already there (or a link in its place). */
export function writeNew(file: string, text: string): boolean {
  try {
    writeFileSync(file, text, { flag: "wx" });
    return true;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw e;
  }
}

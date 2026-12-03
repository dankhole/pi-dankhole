import { symlinkSync } from "node:fs";
import type { TestContext } from "vitest";

export function linkFixtureDirectory(target: string, path: string): void {
  symlinkSync(target, path, process.platform === "win32" ? "junction" : "dir");
}

export function linkFixtureFile(target: string, path: string, { skip }: TestContext): void {
  try {
    symlinkSync(target, path, "file");
  } catch (error) {
    if (process.platform === "win32" && (error as NodeJS.ErrnoException).code === "EPERM") {
      skip("Creating a file symlink requires Windows Developer Mode or elevated privileges");
    }
    throw error;
  }
}

import { getProjectRoot } from "./workspace.js";
import { readdir } from "node:fs/promises";
import path from "node:path";

const IGNORED_DIRECTORIES = new Set([
  "node_modules",
  ".git",
  // System/user folders that are never project sources and may be unreadable.
  ".Trash",
  "Library",
  "Applications",
  ".cache",
  ".npm",
  ".nvm",
  ".gradle",
  ".venv",
  "venv",
  "__pycache__",
  ".next",
  ".turbo",
]);

const IGNORED_FILES = new Set([
  ".DS_Store",
]);

/** Guards against opening a huge folder (a home directory, say). */
export const MAX_FILES = 4000;
const MAX_DEPTH = 12;

export async function listProjectFiles(
  directory = "."
): Promise<string[]> {
  const root = getProjectRoot();
  const absolutePath = path.resolve(root, directory);
  const relativeToRoot = path.relative(root, absolutePath);

  if (
    relativeToRoot.startsWith("..") ||
    path.isAbsolute(relativeToRoot)
  ) {
    throw new Error(
      "Path is outside the project root."
    );
  }

  const results: string[] = [];
  await walk(directory, 0, results);
  return results;
}

async function walk(
  directory: string,
  depth: number,
  results: string[]
): Promise<void> {
  if (depth > MAX_DEPTH || results.length >= MAX_FILES) return;

  const absolutePath = path.resolve(getProjectRoot(), directory);

  let entries;
  try {
    entries = await readdir(absolutePath, { withFileTypes: true });
  } catch (error: any) {
    // Unreadable folders (permissions, race with a delete) are skipped, not fatal.
    if (depth === 0) {
      throw new Error(
        error?.code === "EACCES" || error?.code === "EPERM"
          ? `Cannot read this folder: ${error.code}. Choose a folder you have access to.`
          : error?.message ?? "Folder could not be read."
      );
    }
    return;
  }

  for (const entry of entries) {
    if (results.length >= MAX_FILES) return;
    if (IGNORED_FILES.has(entry.name)) continue;

    // Never follow symlinks: they can escape the root or loop.
    if (entry.isSymbolicLink()) continue;

    const relativePath = directory === "."
      ? entry.name
      : path.join(directory, entry.name);

    if (entry.isDirectory()) {
      if (IGNORED_DIRECTORIES.has(entry.name)) continue;
      await walk(relativePath, depth + 1, results);
    } else if (entry.isFile()) {
      results.push(relativePath);
    }
  }
}

import { getProjectRoot } from "./workspace.js";

import {
  access,
  mkdir,
  readFile,
  writeFile,
} from "node:fs/promises";
import path from "node:path";



const BLOCKED_PATHS = [
  "node_modules",
  ".git",
];

export function resolveProjectPath(
  filePath: string
): string {
  if (typeof filePath !== "string" || !filePath.trim()) {
    throw new Error("File path is required.");
  }

  const absolutePath = path.resolve(
    getProjectRoot(),
    filePath.replaceAll("\\", "/")
  );

  const relativeToRoot = path.relative(
    getProjectRoot(),
    absolutePath
  );

  if (
    relativeToRoot.startsWith("..") ||
    path.isAbsolute(relativeToRoot)
  ) {
    throw new Error(
      "Access denied: path is outside the project root."
    );
  }

  /*
   * Check blocked directories on the resolved path so
   * "src/../node_modules/x" cannot bypass the rule.
   */
  const segments = relativeToRoot.split(path.sep);

  for (const blockedPath of BLOCKED_PATHS) {
    if (segments.includes(blockedPath)) {
      throw new Error(
        `Access denied: "${blockedPath}" is excluded from the project context.`
      );
    }
  }

  return absolutePath;
}

export async function readProjectFile(
  filePath: string
): Promise<string> {
  const absolutePath =
    resolveProjectPath(filePath);

  return await readFile(
    absolutePath,
    "utf-8"
  );
}

export async function writeProjectFile(
  filePath: string,
  content: string,
  options: { overwrite?: boolean } = {}
): Promise<string> {
  const absolutePath =
    resolveProjectPath(filePath);

  let existed = false;

  try {
    await access(absolutePath);
    existed = true;
  } catch {
    existed = false;
  }

  if (existed && !options.overwrite) {
    throw new Error(
      `File already exists: ${filePath}. Use edit_file to modify an existing file.`
    );
  }

  await mkdir(
    path.dirname(absolutePath),
    { recursive: true }
  );

  await writeFile(
    absolutePath,
    content,
    "utf-8"
  );

  const relativePath = path.relative(
    getProjectRoot(),
    absolutePath
  );

  return existed
    ? `File replaced successfully: ${relativePath}`
    : `File created successfully: ${relativePath}`;
}

export async function editProjectFile(
  filePath: string,
  oldText: string,
  newText: string
): Promise<string> {
  if (!oldText) {
    throw new Error(
      "oldText is required."
    );
  }

  if (typeof newText !== "string") {
    throw new Error(
      "newText is required."
    );
  }

  /*
   * A replacement where oldText and newText are
   * identical can never change the file.
   *
   * Reject it immediately so the agent does not
   * enter a pointless edit → read → edit loop.
   */
  if (oldText === newText) {
    return (
      `NO-OP EDIT: ${filePath}\n` +
      `oldText and newText are identical. ` +
      `No changes were made.`
    );
  }

  const absolutePath =
    resolveProjectPath(filePath);

  const currentContent =
    await readFile(
      absolutePath,
      "utf-8"
    );

  /*
   * If oldText is missing but newText is already
   * present, the requested change has already
   * been applied.
   */
  if (
    !currentContent.includes(oldText) &&
    currentContent.includes(newText)
  ) {
    const relativePath = path.relative(
      getProjectRoot(),
      absolutePath
    );

    return (
      `EDIT ALREADY APPLIED: ${relativePath}\n` +
      `The file already contains the requested newText. ` +
      `No changes were made.`
    );
  }

  const firstIndex =
    currentContent.indexOf(oldText);

  if (firstIndex === -1) {
    throw new Error(
      `The specified oldText was not found in ${filePath}.`
    );
  }

  const secondIndex =
    currentContent.indexOf(
      oldText,
      firstIndex + oldText.length
    );

  if (secondIndex !== -1) {
    throw new Error(
      `The specified oldText appears multiple times in ${filePath}. Edit aborted to prevent an ambiguous change.`
    );
  }

  const updatedContent =
    currentContent.replace(
      oldText,
      // Function replacer: "$&", "$$" etc. in newText are literal code.
      () => newText
    );

  await writeFile(
    absolutePath,
    updatedContent,
    "utf-8"
  );

  const relativePath = path.relative(
    getProjectRoot(),
    absolutePath
  );

  return `File edited successfully: ${relativePath}`;
}


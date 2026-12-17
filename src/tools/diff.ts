
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const MAX_UNTRACKED_FILES = 30;
const MAX_DIFF_SIZE = 5 * 1024 * 1024;

export type FileSnapshot = {
  path: string;
  before: string;
  after: string;
};

type DiffLine = {
  prefix: " " | "+" | "-";
  text: string;
};

function splitLines(content: string): string[] {
  return content.split("\n");
}

function createDiffLines(
  beforeLines: string[],
  afterLines: string[]
): DiffLine[] {
  const table = Array.from(
    { length: beforeLines.length + 1 },
    () => Array<number>(afterLines.length + 1).fill(0)
  );

  for (let beforeIndex = beforeLines.length - 1; beforeIndex >= 0; beforeIndex--) {
    for (let afterIndex = afterLines.length - 1; afterIndex >= 0; afterIndex--) {
      table[beforeIndex]![afterIndex] =
        beforeLines[beforeIndex] === afterLines[afterIndex]
          ? table[beforeIndex + 1]![afterIndex + 1]! + 1
          : Math.max(
              table[beforeIndex + 1]![afterIndex]!,
              table[beforeIndex]![afterIndex + 1]!
            );
    }
  }

  const diffLines: DiffLine[] = [];
  let beforeIndex = 0;
  let afterIndex = 0;

  while (
    beforeIndex < beforeLines.length ||
    afterIndex < afterLines.length
  ) {
    if (
      beforeIndex < beforeLines.length &&
      afterIndex < afterLines.length &&
      beforeLines[beforeIndex] === afterLines[afterIndex]
    ) {
      diffLines.push({
        prefix: " ",
        text: beforeLines[beforeIndex]!,
      });
      beforeIndex++;
      afterIndex++;
      continue;
    }

    if (
      beforeIndex < beforeLines.length &&
      (afterIndex === afterLines.length ||
        table[beforeIndex + 1]![afterIndex]! >= table[beforeIndex]![afterIndex + 1]!)
    ) {
      diffLines.push({
        prefix: "-",
        text: beforeLines[beforeIndex]!,
      });
      beforeIndex++;
      continue;
    }

    diffLines.push({
      prefix: "+",
      text: afterLines[afterIndex]!,
    });
    afterIndex++;
  }

  return diffLines;
}

export function createLocalDiff(
  snapshot: FileSnapshot
): string {
  if (snapshot.before === snapshot.after) {
    return "";
  }

  const lines = createDiffLines(
    splitLines(snapshot.before),
    splitLines(snapshot.after)
  );

  return [
    `--- a/${snapshot.path}`,
    `+++ b/${snapshot.path}`,
    ...toHunks(lines),
  ].join("\n");
}

const DIFF_CONTEXT_LINES = 3;

/** Unified-diff hunks: changed lines plus a few lines of context each side. */
function toHunks(
  lines: DiffLine[]
): string[] {
  const keep = new Set<number>();
  lines.forEach((line, index) => {
    if (line.prefix === " ") return;
    for (
      let near = Math.max(0, index - DIFF_CONTEXT_LINES);
      near <= Math.min(lines.length - 1, index + DIFF_CONTEXT_LINES);
      near++
    ) {
      keep.add(near);
    }
  });

  const output: string[] = [];
  let oldLine = 1;
  let newLine = 1;
  let previous = -2;

  lines.forEach((line, index) => {
    if (keep.has(index)) {
      if (index !== previous + 1) {
        output.push(`@@ -${oldLine} +${newLine} @@`);
      }
      output.push(`${line.prefix}${line.text}`);
      previous = index;
    }
    if (line.prefix !== "+") oldLine++;
    if (line.prefix !== "-") newLine++;
  });

  return output;
}

export function createLocalDiffs(
  snapshots: FileSnapshot[]
): string {
  return snapshots
    .map(createLocalDiff)
    .filter(Boolean)
    .join("\n\n");
}

async function runGit(
  args: string[]
): Promise<{
  stdout: string;
  stderr: string;
  exitCode: number;
}> {
  try {
    const {
      stdout,
      stderr,
    } = await execFileAsync(
      "git",
      args,
      {
        cwd: process.cwd(),
        maxBuffer:
          MAX_DIFF_SIZE,
      }
    );

    return {
      stdout,
      stderr,
      exitCode: 0,
    };
  } catch (error: any) {
    return {
      stdout:
        error?.stdout ?? "",
      stderr:
        error?.stderr ?? "",
      exitCode:
        typeof error?.code === "number"
          ? error.code
          : 1,
    };
  }
}

function isGitRepositoryError(
  result: {
    stdout: string;
    stderr: string;
    exitCode: number;
  }
): boolean {
  const output = (
    result.stderr ||
    result.stdout ||
    ""
  ).toLowerCase();

  return (
    result.exitCode === 128 &&
    (
      output.includes(
        "not a git repository"
      ) ||
      output.includes(
        "not a git repository"
      )
    )
  );
}

export async function getProjectDiff(
  snapshots: FileSnapshot[] = []
): Promise<string> {
  const localDiff = createLocalDiffs(snapshots);

  if (localDiff) {
    return localDiff;
  }

  const repositoryCheck =
    await runGit([
      "rev-parse",
      "--is-inside-work-tree",
    ]);

  if (
    isGitRepositoryError(
      repositoryCheck
    ) ||
    repositoryCheck.stdout.trim() !==
      "true"
  ) {
    return (
      "Git repository not detected. " +
      "Diff is unavailable."
    );
  }

  /*
   * First get normal tracked-file changes.
   *
   * We deliberately use:
   *
   *   git diff -- .
   *
   * instead of manually adding pathspec
   * exclusions. Git's ignore rules already
   * prevent ignored files from appearing here.
   */
  const trackedDiff =
    await runGit([
      "diff",
      "--",
      ".",
    ]);

  if (
    trackedDiff.exitCode !== 0 &&
    !trackedDiff.stdout
  ) {
    return (
      trackedDiff.stderr ||
      "Failed to generate Git diff."
    );
  }

  let diff =
    trackedDiff.stdout.trim();

  /*
   * Git diff does not show untracked files.
   *
   * Find untracked files that are not ignored
   * and generate a /dev/null -> file diff for
   * each one.
   */
  const untrackedResult =
    await runGit([
      "ls-files",
      "--others",
      "--exclude-standard",
    ]);

  if (
    untrackedResult.exitCode === 0 &&
    untrackedResult.stdout.trim()
  ) {
    const untrackedFiles =
      untrackedResult.stdout
        .split("\n")
        .map((file) =>
          file.trim()
        )
        .filter(Boolean)
        .slice(
          0,
          MAX_UNTRACKED_FILES
        );

    for (
      const filePath of untrackedFiles
    ) {
      /*
       * Ask Git for a diff between an empty
       * file and the untracked file.
       *
       * git diff --no-index returns exit code 1
       * when differences exist, which is expected.
       */
      const result =
        await runGit([
          "diff",
          "--no-index",
          "--",
          "/dev/null",
          filePath,
        ]);

      if (
        result.stdout.trim()
      ) {
        if (diff) {
          diff += "\n\n";
        }

        diff += result.stdout.trim();
      }
    }

    if (
      untrackedFiles.length ===
      MAX_UNTRACKED_FILES
    ) {
      if (diff) {
        diff += "\n\n";
      }

      diff +=
        `... additional untracked files omitted after ${MAX_UNTRACKED_FILES} files.`;
    }
  }

  if (!diff.trim()) {
    return "No Git changes detected.";
  }

  return diff;
}

export async function getGitStatus(): Promise<string> {
  const repositoryCheck =
    await runGit([
      "rev-parse",
      "--is-inside-work-tree",
    ]);

  if (
    isGitRepositoryError(
      repositoryCheck
    ) ||
    repositoryCheck.stdout.trim() !==
      "true"
  ) {
    return (
      "Git repository not detected."
    );
  }

  const result =
    await runGit([
      "status",
      "--short",
    ]);

  if (
    result.exitCode !== 0
  ) {
    return (
      result.stderr ||
      "Failed to read Git status."
    );
  }

  return (
    result.stdout.trim() ||
    "Working tree is clean."
  );
}


import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const BLOCKED_COMMANDS = [
  "rm -rf",
  "rm -r",
  "mkfs",
  "diskutil erase",
  "diskutil partitionDisk",
  "shutdown",
  "reboot",
  "halt",
  "poweroff",
  "sudo",
  "chmod 777",
  "git reset --hard",
  "git clean -fd",
  "git clean -fdx",
  "git push",
  "npm publish",
  "node -e",
  "node --eval",
];

const TERMINAL_TIMEOUT_MS = 120_000;

const ALLOWED_COMMANDS = new Set([
  "npm",
  "npx",
  "node",
  "tsx",
  "tsc",
  "git",
  "eslint",
  "prettier",
  "vitest",
  "jest",
  "pnpm",
  "yarn",
]);

function getCommandName(
  command: string
): string {
  return command.trim().split(/\s+/)[0] ?? "";
}

function isBlockedCommand(
  command: string
): boolean {
  const normalized =
    command
      .toLowerCase()
      .replace(/\s+/g, " ")
      .trim();

  return BLOCKED_COMMANDS.some(
    (blocked) =>
      normalized.includes(
        blocked.toLowerCase()
      )
  );
}

/**
 * Runtime policy check shared by the agent (before asking for approval)
 * and runTerminal (before executing). Returns an error message or null.
 */
export function checkTerminalCommand(
  command: string
): string | null {
  if (!command || !command.trim()) {
    return "Terminal command is required.";
  }

  const trimmed = command.trim();

  if (isBlockedCommand(trimmed)) {
    return "Command blocked for safety.";
  }

  const commandName =
    getCommandName(trimmed);

  if (!ALLOWED_COMMANDS.has(commandName)) {
    return `Command "${commandName}" is not allowed.`;
  }

  return null;
}

export async function runTerminal(
  command: string
): Promise<string> {
  const problem = checkTerminalCommand(command);

  if (problem) {
    throw new Error(problem);
  }

  const trimmed = command.trim();

  const args =
    trimmed.match(/(?:[^\s"]+|"[^"]*")+/g)
      ?.map((value) =>
        value.replace(/^"(.*)"$/, "$1")
      ) ?? [];

  const executable = args.shift();

  if (!executable) {
    throw new Error(
      "Invalid terminal command."
    );
  }

  try {
    const {
      stdout,
      stderr,
    } = await execFileAsync(
      executable,
      args,
      {
        cwd: process.cwd(),
        timeout: TERMINAL_TIMEOUT_MS,
        maxBuffer:
          5 * 1024 * 1024,
      }
    );

    return [
      "COMMAND:",
      trimmed,
      "",
      "EXIT CODE: 0",
      "",
      "STDOUT:",
      stdout || "(empty)",
      "",
      "STDERR:",
      stderr || "(empty)",
    ].join("\n");
  } catch (error: any) {
    return [
      "COMMAND:",
      trimmed,
      "",
      `EXIT CODE: ${
        typeof error.code === "number"
          ? error.code
          : error.killed
            ? `timeout after ${TERMINAL_TIMEOUT_MS / 1000}s`
            : "unknown"
      }`,
      "",
      "STDOUT:",
      error.stdout || "(empty)",
      "",
      "STDERR:",
      error.stderr ||
        error.message ||
        "(empty)",
    ].join("\n");
  }
}


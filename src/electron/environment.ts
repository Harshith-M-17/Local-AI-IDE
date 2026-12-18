import "../env.js";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { app } from "electron";

/*
 * main.ts imports this first, because other modules read process.env while
 * they load. The repository's .env applies when running from source; the
 * installed app reads one from its data folder instead.
 */

/**
 * Apps opened from Finder get a minimal PATH without npm, node or Homebrew,
 * which the agent and the project runner need. Ask the login shell for it.
 */
function loginShellPath(): string | undefined {
  try {
    const output = execFileSync(
      process.env.SHELL ?? "/bin/zsh",
      // Markers: shell startup files may print text of their own.
      ["-ilc", 'printf "<PATH>%s</PATH>" "$PATH"'],
      { encoding: "utf8", timeout: 5000, stdio: ["ignore", "pipe", "ignore"] }
    );
    return output.match(/<PATH>(.+)<\/PATH>/)?.[1];
  } catch {
    return undefined;
  }
}

if (app.isPackaged) {
  const settings = path.join(app.getPath("userData"), ".env");

  if (existsSync(settings)) {
    process.loadEnvFile(settings);
  }

  process.env.PATH =
    loginShellPath() ??
    `${process.env.PATH}:/usr/local/bin:/opt/homebrew/bin`;
}

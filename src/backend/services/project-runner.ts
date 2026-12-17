import { execFile, spawn, type ChildProcess } from "node:child_process";
import { promisify } from "node:util";
import { getProjectRoot } from "../../tools/workspace.js";

const execFileAsync = promisify(execFile);

const INSTALL_TIMEOUT_MS = 10 * 60 * 1000;
const MAX_OUTPUT_LINES = 400;

export type RunnerStatus = {
  running: boolean;
  script?: string;
  root?: string;
  startedAt?: number;
  exitCode?: number | null;
  output: string[];
};

/**
 * Runs `npm install` and the project's own start script for the current
 * workspace. One process at a time; output is buffered for the UI.
 */
export class ProjectRunner {
  private child: ChildProcess | null = null;
  private script = "";
  private root = "";
  private startedAt = 0;
  private exitCode: number | null | undefined;
  private output: string[] = [];

  private push(line: string): void {
    for (const part of line.split("\n")) {
      if (!part.trim()) continue;
      this.output.push(part.replace(/\u001b\[[0-9;]*m/g, ""));
    }
    if (this.output.length > MAX_OUTPUT_LINES) {
      this.output = this.output.slice(-MAX_OUTPUT_LINES);
    }
  }

  async install(): Promise<{ success: boolean; output: string }> {
    const root = getProjectRoot();
    this.push(`$ npm install  (in ${root})`);

    try {
      const { stdout, stderr } = await execFileAsync("npm", ["install"], {
        cwd: root,
        timeout: INSTALL_TIMEOUT_MS,
        maxBuffer: 8 * 1024 * 1024,
      });
      const output = `${stdout}${stderr}`.trim() || "Dependencies installed.";
      this.push(output);
      return { success: true, output };
    } catch (error: any) {
      const output = `${error?.stdout ?? ""}${error?.stderr ?? error?.message ?? ""}`.trim();
      this.push(output || "npm install failed.");
      return { success: false, output: output || "npm install failed." };
    }
  }

  start(script: string, port?: string): RunnerStatus {
    if (this.child) {
      throw new Error("A project process is already running. Stop it first.");
    }

    const root = getProjectRoot();
    this.script = script;
    this.root = root;
    this.startedAt = Date.now();
    this.exitCode = undefined;
    this.push(`$ npm run ${script}${port ? ` (PORT=${port})` : ""}`);

    // PORT is the IDE's own port; inheriting it would make the project collide.
    const { PORT: _idePort, ...env } = process.env;
    const child = spawn("npm", ["run", script], {
      cwd: root,
      env: { ...env, ...(port ? { PORT: port } : {}) },
      // Own process group, so stopping kills the dev server's children too.
      detached: true,
    });
    this.child = child;

    child.stdout?.on("data", (chunk) => this.push(String(chunk)));
    child.stderr?.on("data", (chunk) => this.push(String(chunk)));
    child.on("exit", (code) => {
      this.exitCode = code;
      this.child = null;
      this.push(`process exited with code ${code}`);
    });

    return this.status();
  }

  async stop(): Promise<RunnerStatus> {
    const child = this.child;
    if (!child?.pid) return this.status();

    this.push("stopping process...");
    const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
    this.killGroup(child.pid, "SIGTERM");

    // Escalate if the group ignores SIGTERM.
    const timer = setTimeout(() => this.killGroup(child.pid!, "SIGKILL"), 3000);
    await Promise.race([
      exited,
      new Promise<void>((resolve) => setTimeout(resolve, 6000)),
    ]);
    clearTimeout(timer);

    if (this.child === child) {
      this.child = null;
    }
    return this.status();
  }

  private killGroup(
    pid: number,
    signal: NodeJS.Signals
  ): void {
    try {
      process.kill(-pid, signal);
    } catch {
      try {
        process.kill(pid, signal);
      } catch {
        // Already gone.
      }
    }
  }

  status(): RunnerStatus {
    return {
      running: Boolean(this.child),
      ...(this.script ? { script: this.script } : {}),
      ...(this.root ? { root: this.root } : {}),
      ...(this.startedAt ? { startedAt: this.startedAt } : {}),
      ...(this.exitCode === undefined ? {} : { exitCode: this.exitCode }),
      output: this.output.slice(-120),
    };
  }
}

import os from "node:os";
import path from "node:path";
import { dialog, ipcMain, shell, type BrowserWindow } from "electron";
import { checkModelHealth } from "../ai/model.js";
import { projectFolderName, wantsProject } from "../ai/new-project.js";
import type { IpcResult } from "../api/types.js";
import { EventBus } from "../backend/events/event-bus.js";
import { ApplicationService } from "../backend/services/application-service.js";
import type { ProjectRunner } from "../backend/services/project-runner.js";
import type { AgentEvent, ApprovalDecision } from "../events/agent-events.js";
import { MAX_FILES } from "../tools/project.js";
import {
  createWorkspaceFolder,
  scaffoldProject,
  type ProjectTemplate,
} from "../tools/workspace.js";
import { checkPage } from "./page-check.js";
import {
  createProjectFolder,
  currentWorkspace,
  isWorkspaceOpen,
  lastWorkspace,
  openWorkspace,
} from "./workspace-state.js";

// Everything else reads or changes the open folder.
const WITHOUT_WORKSPACE = new Set([
  "health",
  "getWorkspace",
  "openFolder",
  "reopenFolder",
  "createProject",
  "startNewProject",
  "listFiles",
  "projectStatus",
  "stopProject",
]);

/** The methods the interface can call. src/api/client.ts mirrors them. */
function createHandlers(window: BrowserWindow, runner: ProjectRunner) {
  const service = new ApplicationService(new EventBus(), checkPage);
  let stopWatching: (() => void) | undefined;

  const sendEvent = (event: AgentEvent) => {
    if (!window.isDestroyed()) {
      window.webContents.send("ide:agent-event", event);
    }
  };

  return {
    health: () => checkModelHealth(),

    getWorkspace: () => currentWorkspace(),

    async openFolder() {
      const { filePaths } = await dialog.showOpenDialog(window, {
        defaultPath: isWorkspaceOpen() ? process.cwd() : os.homedir(),
        properties: ["openDirectory", "createDirectory"],
      });
      return filePaths[0] ? await openWorkspace(filePaths[0]) : null;
    },

    async reopenFolder() {
      const last = await lastWorkspace();
      if (!last) throw new Error("That folder no longer exists.");
      return openWorkspace(last);
    },

    async createProject(template: ProjectTemplate) {
      const { canceled, filePath } = await dialog.showSaveDialog(window, {
        title: "New project",
        buttonLabel: "Create",
        nameFieldLabel: "Project name:",
        defaultPath: path.join(os.homedir(), "my-app"),
        properties: ["createDirectory"],
      });
      if (canceled || !filePath) return null;

      const folder = await createWorkspaceFolder(filePath);
      await scaffoldProject(folder, template);
      return openWorkspace(folder);
    },

    async listFiles() {
      const files = isWorkspaceOpen() ? await service.listFiles() : [];
      return { files, truncated: files.length >= MAX_FILES };
    },

    readFile: (file: string) => service.readFile(file),
    editFile: (file: string, oldText: string, newText: string) =>
      service.editFile(file, oldText, newText),
    getDiff: () => service.getDiff(),
    getGitStatus: () => service.getGitStatus(),

    /** Builds what the prompt describes in a new folder of its own. */
    async startNewProject(prompt: string) {
      if (!wantsProject(prompt)) {
        throw new Error('Open a folder first, or describe something to build, such as "make a todo app".');
      }

      // Checked first, so a failed start does not leave an empty folder behind.
      const { ollama, model, modelInstalled } = await checkModelHealth();
      if (!ollama) {
        throw new Error("Ollama is not running. Open the Ollama app, then try again.");
      }
      if (!modelInstalled) {
        throw new Error(`The model is not installed. Run in Terminal: ollama pull ${model}`);
      }

      const workspace = await openWorkspace(
        await createProjectFolder(projectFolderName(prompt))
      );
      return { workspace, ...(await service.startAgent(prompt)) };
    },

    /** Opens the project's page, or its running dev server, in the browser. */
    async openPreview(url?: string) {
      if (url === undefined) {
        const problem = await shell.openPath(path.join(process.cwd(), "index.html"));
        if (problem) throw new Error(problem);
        return;
      }
      const { protocol, hostname } = new URL(url);
      if (
        !["http:", "https:"].includes(protocol) ||
        !["localhost", "127.0.0.1"].includes(hostname)
      ) {
        throw new Error("Only a project running on this Mac can be opened.");
      }
      await shell.openExternal(url);
    },

    startAgent: (prompt: string, context?: string) =>
      service.startAgent(prompt, context?.slice(0, 2000)),

    /** Replays what already happened, then follows the session live. */
    watchSession(sessionId: string) {
      const session = service.getSession(sessionId);
      if (!session) throw new Error("Agent session not found.");
      stopWatching?.();
      session.events.forEach(sendEvent);
      stopWatching = service.subscribeToSession(sessionId, sendEvent);
    },

    decideApproval: (
      sessionId: string,
      actionId: string,
      decision: ApprovalDecision
    ) => service.decideApproval(sessionId, actionId, decision),

    installDependencies: () => runner.install(),
    startProject: (script: string, port?: string) => runner.start(script, port),
    stopProject: () => runner.stop(),
    projectStatus: () => runner.status(),
  };
}

export function registerIpc(
  window: BrowserWindow,
  runner: ProjectRunner,
  trustedOrigin: string
): void {
  const handlers: Record<string, (...args: never[]) => unknown> =
    createHandlers(window, runner);

  ipcMain.handle(
    "ide:call",
    async (event, method: string, args: never[]): Promise<IpcResult> => {
      try {
        if (!event.senderFrame?.url.startsWith(`${trustedOrigin}/`)) {
          throw new Error("Sender not allowed.");
        }

        const handler = Object.hasOwn(handlers, method)
          ? handlers[method]
          : undefined;

        if (!handler) {
          throw new Error(`Unknown method: ${method}`);
        }

        if (!isWorkspaceOpen() && !WITHOUT_WORKSPACE.has(method)) {
          throw new Error("Open a folder first.");
        }

        return { ok: true, value: await handler(...args) };
      } catch (error) {
        // Returned, not thrown: Electron wraps thrown messages in its own text.
        return {
          ok: false,
          error: error instanceof Error ? error.message : "Request failed.",
        };
      }
    }
  );
}

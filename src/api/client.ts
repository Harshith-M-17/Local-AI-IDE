import type {
  AgentEvent,
  ApprovalDecision,
  ApprovalResponse,
  DiffResponse,
  FileEntry,
  FileResponse,
  HealthResponse,
  IdeBridge,
  OperationResponse,
  ProjectTemplate,
  RunnerStatus,
  WorkspaceResponse,
} from "./types.js";

declare global {
  interface Window {
    /** Exposed by src/electron/preload.ts. */
    ide: IdeBridge;
  }
}

async function call<T>(method: string, ...args: unknown[]): Promise<T> {
  const result = await window.ide.call(method, args);

  if (!result.ok) {
    throw new Error(result.error);
  }

  return result.value as T;
}

/** Calls into the main process. The handlers are in src/electron/ipc.ts. */
export const api = {
  health: () => call<HealthResponse>("health"),

  getWorkspace: () => call<WorkspaceResponse>("getWorkspace"),

  /** Null when the system dialog is cancelled; the same for createProject. */
  openFolder: () => call<WorkspaceResponse | null>("openFolder"),
  reopenFolder: () => call<WorkspaceResponse>("reopenFolder"),
  createProject: (template: ProjectTemplate) =>
    call<WorkspaceResponse | null>("createProject", template),

  listFiles: () =>
    call<{ files: FileEntry[]; truncated: boolean }>("listFiles"),
  readFile: (path: string) => call<FileResponse>("readFile", path),
  editFile: (path: string, oldText: string, newText: string) =>
    call<OperationResponse>("editFile", path, oldText, newText),

  getDiff: () => call<DiffResponse>("getDiff"),
  getGitStatus: () => call<OperationResponse>("getGitStatus"),

  /** `context` is the previous exchange, as "User: ..." / "Assistant: ..." lines. */
  startAgent: (prompt: string, context?: string) =>
    call<{ sessionId: string }>("startAgent", prompt, context),
  /** Builds the described project in a new folder and opens it. */
  startNewProject: (prompt: string) =>
    call<{ sessionId: string; workspace: WorkspaceResponse }>("startNewProject", prompt),
  /** Without a URL, opens the project's index.html. */
  openPreview: (url?: string) =>
    url === undefined ? call<void>("openPreview") : call<void>("openPreview", url),
  decideApproval: (
    sessionId: string,
    actionId: string,
    decision: ApprovalDecision
  ) => call<ApprovalResponse>("decideApproval", sessionId, actionId, decision),

  installDependencies: () =>
    call<{ success: boolean; output: string }>("installDependencies"),
  startProject: (script: string, port?: string) =>
    call<RunnerStatus>("startProject", script, port),
  stopProject: () => call<RunnerStatus>("stopProject"),
  projectStatus: () => call<RunnerStatus>("projectStatus"),
};

/** Delivers every event of a session, including those already emitted. */
export function subscribeToAgentEvents(
  sessionId: string,
  onEvent: (event: AgentEvent) => void
): () => void {
  // Listen first, so nothing the main process replays is missed.
  const stop = window.ide.onAgentEvent((event) => {
    if (event.sessionId === sessionId) onEvent(event);
  });
  void call("watchSession", sessionId);
  return stop;
}

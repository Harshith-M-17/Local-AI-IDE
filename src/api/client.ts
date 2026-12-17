import type {
  AgentRequest,
  AgentResult,
  DiffResponse,
  FileEntry,
  FileResponse,
  OperationResponse,
  ApprovalDecision,
  ApprovalResponse,
  HealthResponse,
  RunnerStatus,
  WorkspaceResponse,
} from "./types.js";

const API_BASE =
  import.meta.env.VITE_API_URL ?? "http://127.0.0.1:3000";

async function request<T>(
  path: string,
  init?: RequestInit
): Promise<T> {
  const headers = new Headers(init?.headers);

  if (init?.body) {
    headers.set("Content-Type", "application/json");
  }

  const response = await fetch(`${API_BASE}${path}`, {
    ...init,
    headers,
  });

  const body = (await response.json()) as T & {
    error?: string;
  };

  if (!response.ok) {
    throw new Error(
      body.error ?? `Request failed with ${response.status}.`
    );
  }

  return body;
}

export const api = {
  baseUrl: API_BASE,

  health(): Promise<HealthResponse> {
    return request("/api/health");
  },

  getWorkspace(): Promise<WorkspaceResponse> {
    return request("/api/workspace");
  },

  openWorkspace(
    path: string,
    create = false
  ): Promise<WorkspaceResponse> {
    return request("/api/workspace", {
      method: "POST",
      body: JSON.stringify({ path, create }),
    });
  },

  createWorkspaceFolder(
    name: string,
    open = true,
    template: "empty" | "node-ts" | "nestjs" = "empty"
  ): Promise<{ created: string; root: string; files: string[]; needsInstall?: boolean }> {
    return request("/api/workspace/folder", {
      method: "POST",
      body: JSON.stringify({ name, open, template }),
    });
  },

  installDependencies(): Promise<{ success: boolean; output: string }> {
    return request("/api/project/install", { method: "POST" });
  },

  startProject(
    script: string,
    port?: string
  ): Promise<RunnerStatus> {
    return request("/api/project/start", {
      method: "POST",
      body: JSON.stringify({ script, ...(port ? { port } : {}) }),
    });
  },

  stopProject(): Promise<RunnerStatus> {
    return request("/api/project/stop", { method: "POST" });
  },

  projectStatus(): Promise<RunnerStatus> {
    return request("/api/project/status");
  },

  listFiles(): Promise<{ files: FileEntry[]; truncated?: boolean }> {
    return request("/api/files");
  },

  readFile(path: string): Promise<FileResponse> {
    return request(
      `/api/file?path=${encodeURIComponent(path)}`
    );
  },

  createFile(
    path: string,
    content: string
  ): Promise<OperationResponse> {
    return request("/api/file", {
      method: "POST",
      body: JSON.stringify({ path, content }),
    });
  },

  editFile(
    path: string,
    oldText: string,
    newText: string
  ): Promise<OperationResponse> {
    return request("/api/edit", {
      method: "POST",
      body: JSON.stringify({ path, oldText, newText }),
    });
  },

  runAgent(
    body: AgentRequest
  ): Promise<AgentResult> {
    return request("/api/agent", {
      method: "POST",
      body: JSON.stringify(body),
    });
  },

  startAgent(
    body: AgentRequest
  ): Promise<{ sessionId: string; status: "started" }> {
    return request("/api/agent?stream=true", {
      method: "POST",
      body: JSON.stringify(body),
    });
  },

  decideApproval(
    sessionId: string,
    actionId: string,
    decision: ApprovalDecision
  ): Promise<ApprovalResponse> {
    return request(`/api/agent/${encodeURIComponent(sessionId)}/approval`, {
      method: "POST",
      body: JSON.stringify({ actionId, decision }),
    });
  },

  getDiff(): Promise<DiffResponse> {
    return request("/api/diff");
  },

  getGitStatus(): Promise<OperationResponse> {
    return request("/api/git/status");
  },

  runTerminal(
    command: string
  ): Promise<OperationResponse> {
    return request("/api/terminal", {
      method: "POST",
      body: JSON.stringify({ command }),
    });
  },
};

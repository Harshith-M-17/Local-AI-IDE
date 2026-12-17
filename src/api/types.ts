export type FileEntry = string;

export type FileResponse = {
  path: string;
  content: string;
};

export type AgentRequest = {
  prompt: string;
  /** Previous exchange as "User: ..." / "Assistant: ..." lines. */
  context?: string;
};

export type AgentFileChange = {
  path: string;
  status: "modified" | "unchanged";
  verified: boolean;
  diff: string;
};

export type AgentResult = {
  sessionId?: string;
  success: boolean;
  summary: string;
  filesChanged: AgentFileChange[];
  tests: string[];
  errors: string[];
  intent?: "READ_ONLY" | "MODIFY" | "UNKNOWN";
  stopReason?: string;
};

export type WorkspaceResponse = {
  root: string;
  needsInstall?: boolean;
};

export type RunnerStatus = {
  running: boolean;
  script?: string;
  root?: string;
  startedAt?: number;
  exitCode?: number | null;
  output: string[];
};

export type HealthResponse = {
  backend: boolean;
  root?: string;
  ollama: boolean;
  model: string;
  modelInstalled: boolean;
};

export type AgentEventType =
  | "agent.started"
  | "agent.completed"
  | "agent.failed"
  | "tool.started"
  | "tool.completed"
  | "file.changed"
  | "verification.started"
  | "verification.completed"
  | "diff.generated"
  | "terminal.started"
  | "terminal.completed"
  | "approval.required"
  | "approval.approved"
  | "approval.rejected"
  | "diagnostics.started"
  | "diagnostics.completed"
  | "intent.classified"
  | "correction.started"
  | "correction.completed";

export type AgentEvent = {
  type: AgentEventType;
  timestamp: number;
  sessionId?: string;
  tool?: string;
  path?: string;
  status?: string;
  data?: unknown;
};

export type OperationResponse = {
  success: boolean;
  result?: string;
  error?: string;
};

export type DiffResponse = {
  diff: string;
};

export type CodeDiagnostic = {
  file: string;
  severity: "error" | "warning" | "suggestion" | "message";
  message: string;
  line: number;
  column: number;
  endLine: number;
  endColumn: number;
  code: number;
};

export type DiagnosticsEventData = {
  scope: "file" | "project";
  filesChecked: string[];
  errorCount: number;
  warningCount: number;
  diagnostics: CodeDiagnostic[];
  failure?: string;
};

export type ApprovalDecision = "approve" | "reject";

export type ApprovalResponse = {
  actionId: string;
  status: string;
};

export type ApprovalPayload = {
  actionId: string;
  tool: string;
  actionType: "file_write" | "file_edit" | "terminal";
  target?: string;
  command?: string;
  description: string;
  risk: "medium" | "high";
  expiresAt: number;
};

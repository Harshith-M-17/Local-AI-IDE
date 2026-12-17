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

export type AgentEventInput = Omit<
  AgentEvent,
  "timestamp" | "sessionId"
>;

export type AgentEventListener = (
  event: AgentEvent
) => void;

export type ApprovalDecision = "approve" | "reject";

export type ApprovalRequest = {
  actionId: string;
  tool: string;
  actionType: "file_write" | "file_edit" | "terminal";
  target?: string;
  command?: string;
  description: string;
  risk: "medium" | "high";
};

import { useEffect, useRef, useState } from "react";
import { subscribeToAgentEvents } from "../../api/events.js";
import { api } from "../../api/client.js";
import type { AgentEvent, AgentResult, ApprovalPayload } from "../../api/types.js";

export function useAgentEvents() {
  const [events, setEvents] = useState<AgentEvent[]>([]);
  const [result, setResult] = useState<AgentResult | null>(null);
  const [streamError, setStreamError] = useState<string | null>(null);
  const [sessionId, setSessionId] = useState<string | null>(null);
  const [streamClosed, setStreamClosed] = useState(false);

  const unsubscribeRef = useRef<(() => void) | null>(null);

  useEffect(() => () => {
    unsubscribeRef.current?.();
  }, []);

  const watch = (sessionId: string) => {
    // Only one live stream at a time; stale streams would duplicate events.
    unsubscribeRef.current?.();
    setEvents([]);
    setResult(null);
    setStreamError(null);
    setStreamClosed(false);
    setSessionId(sessionId);

    let finished = false;
    const unsubscribe = subscribeToAgentEvents(
      api.baseUrl,
      sessionId,
      (event) => {
        if (event.type === "agent.completed" || event.type === "agent.failed") finished = true;
        setEvents((current) => [...current, event]);
      },
      (error) => setStreamError(error.message),
      () => {
        setStreamClosed(true);
        if (finished) setStreamError(null);
      }
    );
    unsubscribeRef.current = unsubscribe;
    return unsubscribe;
  };

  const pendingApproval = [...events]
    .reverse()
    .find((event) => event.type === "approval.required");
  const approvalPayload = pendingApproval?.data as ApprovalPayload | undefined;
  const approvalResolved = approvalPayload
    ? events.some((event) =>
      (event.type === "approval.approved" || event.type === "approval.rejected") &&
      (event.data as { actionId?: string } | undefined)?.actionId === approvalPayload.actionId
    )
    : false;

  return {
    events,
    result,
    streamError,
    streamClosed,
    sessionId,
    pendingApproval: approvalPayload && !approvalResolved ? approvalPayload : null,
    setResult,
    watch,
  };
}

export function eventLabel(event: AgentEvent): string {
  if (event.type === "agent.started") return "Agent started";
  if (event.type === "agent.completed") return event.status === "failed" ? "Agent stopped" : "Agent completed";
  if (event.type === "agent.failed") return "Agent failed";
  if (event.type === "verification.started") return "Verification started";
  if (event.type === "verification.completed") {
    return event.status === "passed" ? "Verification passed" : "Verification failed";
  }
  if (event.type === "diff.generated") return "Diff generated";
  if (event.type === "file.changed") return `${event.status === "modified" ? "Changed" : "Checked"} ${event.path ?? "file"}`;
  if (event.type === "terminal.started") return "Terminal command started";
  if (event.type === "terminal.completed") return `Terminal ${event.status ?? "completed"}`;
  if (event.type === "diagnostics.started") return "Diagnostics started";
  if (event.type === "diagnostics.completed") {
    if (event.status === "skipped") return "Diagnostics skipped (not a TS/JS file)";
    return event.status === "passed" ? "Diagnostics passed" : "Diagnostics found issues";
  }
  if (event.type === "intent.classified") return `Intent classified: ${event.status ?? "unknown"}`;
  if (event.type === "correction.started") return "Correction cycle started";
  if (event.type === "correction.completed") return "Correction cycle completed";
  if (event.type === "approval.required") return "Approval required";
  if (event.type === "approval.approved") return "Approval granted";
  if (event.type === "approval.rejected") return `Approval ${event.status ?? "rejected"}`;
  if (event.type === "tool.started") return `${event.tool ?? "Tool"} running`;
  if (
    event.type === "tool.completed" &&
    event.status === "blocked" &&
    typeof event.data === "string" &&
    event.data.startsWith("Not executed: read")
  ) {
    return `Loaded ${event.tool === "edit_file" ? "file" : "context"} before edit`;
  }
  return `${event.tool ?? "Tool"} ${event.status ?? "completed"}`;
}

export type EventTone = "ok" | "error" | "warn" | "running" | "info";

/** Visual tone for an event; only real successes get a check mark. */
export function eventTone(event: AgentEvent): EventTone {
  if (event.status === "failed" || event.type === "agent.failed") return "error";
  if (event.type === "verification.completed") return event.status === "passed" ? "ok" : "error";
  if (event.type === "diagnostics.completed") {
    return event.status === "passed" ? "ok" : event.status === "skipped" ? "info" : "warn";
  }
  if (event.status === "blocked") {
    return typeof event.data === "string" && event.data.startsWith("Not executed: read") ? "info" : "warn";
  }
  if (event.status === "rejected" || event.status === "expired" || event.type === "approval.rejected") return "warn";
  if (event.type === "approval.required" || event.type === "correction.started") return "warn";
  if (event.type.endsWith(".started")) return "running";
  return "ok";
}

/** Short argument summary for tool events (path, query, command...). */
export function eventDetail(event: AgentEvent): string {
  const data = event.data;
  if (event.type === "tool.started" && data && typeof data === "object") {
    const args = data as Record<string, unknown>;
    const value = args.path ?? args.query ?? args.command ?? args.name;
    return typeof value === "string" ? value : "";
  }
  if (
    event.type === "tool.completed" &&
    event.status !== "completed" &&
    typeof event.data === "string"
  ) {
    const reason = event.data
      .split("\n")
      .find((line) => line.trim() && !/^(TOOL_ARGUMENT_ERROR|UNKNOWN_TOOL)$/.test(line.trim())) ?? "";
    return reason.replace(/^TOOL ERROR:\s*/, "").slice(0, 140);
  }
  if (event.path) return event.path;
  if (event.type === "diagnostics.completed" && event.status !== "skipped" && data && typeof data === "object") {
    const report = data as { errorCount?: number; warningCount?: number };
    return `${report.errorCount ?? 0} errors · ${report.warningCount ?? 0} warnings`;
  }
  return "";
}

export const STOP_REASON_LABELS: Record<string, string> = {
  APPROVAL_REJECTED: "You rejected the action",
  APPROVAL_UNAVAILABLE: "Approval was not available",
  MODEL_UNAVAILABLE: "Ollama is not running",
  MODEL_TIMEOUT: "The model timed out",
  MODEL_ERROR: "The model returned an error",
  AGENT_LOOP_DETECTED: "The model got stuck repeating itself",
  REPEATED_FAILURE: "Too many failed attempts",
  MAX_STEPS_REACHED: "Step limit reached",
  CORRECTION_BUDGET_EXCEEDED: "Could not fix the errors it introduced",
  EDIT_RECOVERY_EXHAUSTED: "Could not match the code to edit",
  EDIT_BUDGET_EXCEEDED: "Change limit reached",
  NO_CHANGES_MADE: "No change was made",
  VERIFICATION_FAILED: "A change could not be verified",
  READ_ONLY_VIOLATION: "The model tried to modify files during a read-only request",
  MALFORMED_TOOL_CALL: "The model kept producing invalid output",
  UNKNOWN_TOOL: "The model kept calling unknown tools",
  TOOL_ARGUMENT_ERROR: "The model kept sending invalid tool arguments",
  REQUEST_NOT_SATISFIED: "The change does not match what you asked for",
  COMPLETED_BY_RUNTIME: "Checks passed, but the model never confirmed it was finished; review the diff",
  AGENT_ERROR: "Internal agent error",
};

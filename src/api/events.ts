import type { AgentEvent } from "./types.js";

export function subscribeToAgentEvents(
  baseUrl: string,
  sessionId: string,
  onEvent: (event: AgentEvent) => void,
  onError: (error: Error) => void,
  onComplete?: () => void
): () => void {
  const source = new EventSource(
    `${baseUrl}/api/agent/${encodeURIComponent(sessionId)}/events`
  );

  const eventTypes: AgentEvent["type"][] = [
    "agent.started",
    "agent.completed",
    "agent.failed",
    "tool.started",
    "tool.completed",
    "file.changed",
    "verification.started",
    "verification.completed",
    "diff.generated",
    "terminal.started",
    "terminal.completed",
    "approval.required",
    "approval.approved",
    "approval.rejected",
    "diagnostics.started",
    "diagnostics.completed",
    "intent.classified",
    "correction.started",
    "correction.completed",
  ];

  const handlers = eventTypes.map((type) => {
    const handler = (event: MessageEvent<string>) => {
      let parsed: AgentEvent;
      try {
        parsed = JSON.parse(event.data) as AgentEvent;
      } catch {
        onError(new Error("Received invalid agent event."));
        return;
      }

      onEvent(parsed);

      // The run is over: close so EventSource does not reconnect.
      if (type === "agent.completed" || type === "agent.failed") {
        source.close();
        onComplete?.();
      }
    };

    source.addEventListener(type, handler);
    return [type, handler] as const;
  });

  source.onerror = () => {
    if (source.readyState === EventSource.CLOSED) {
      // Closed by the browser without a completion event, e.g. the backend
      // restarted and the session no longer exists.
      onError(new Error("Agent session lost. The backend may have restarted; send the prompt again."));
      onComplete?.();
      return;
    }

    onError(new Error("Agent event stream disconnected."));
  };

  return () => {
    for (const [type, handler] of handlers) {
      source.removeEventListener(type, handler);
    }
    source.close();
  };
}

import {
  randomUUID,
} from "node:crypto";
import type {
  AgentEvent,
  AgentEventListener,
} from "../../events/agent-events.js";

export type AgentSession = {
  id: string;
  events: AgentEvent[];
  completed: boolean;
};

export class EventBus {
  private readonly sessions =
    new Map<string, AgentSession>();

  private readonly listeners =
    new Map<string, Set<AgentEventListener>>();

  createSession(): AgentSession {
    const session: AgentSession = {
      id: randomUUID(),
      events: [],
      completed: false,
    };

    this.sessions.set(session.id, session);
    return session;
  }

  emit(
    sessionId: string,
    event: Omit<AgentEvent, "timestamp" | "sessionId">
  ): AgentEvent {
    const session = this.sessions.get(sessionId);

    if (!session) {
      throw new Error(`Unknown agent session: ${sessionId}`);
    }

    const completeEvent: AgentEvent = {
      ...event,
      timestamp: Date.now(),
      sessionId,
    };

    session.events.push(completeEvent);

    for (const listener of this.listeners.get(sessionId) ?? []) {
      listener(completeEvent);
    }

    if (
      event.type === "agent.completed" ||
      event.type === "agent.failed"
    ) {
      session.completed = true;
    }

    return completeEvent;
  }

  getSession(
    sessionId: string
  ): AgentSession | undefined {
    return this.sessions.get(sessionId);
  }

  subscribe(
    sessionId: string,
    listener: AgentEventListener
  ): () => void {
    const listeners =
      this.listeners.get(sessionId) ??
      new Set<AgentEventListener>();

    listeners.add(listener);
    this.listeners.set(sessionId, listeners);

    return () => {
      listeners.delete(listener);
    };
  }
}

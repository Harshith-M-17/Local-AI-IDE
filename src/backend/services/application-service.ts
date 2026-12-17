import { runAgent } from "../../ai/agent.js";
import { executeTool } from "../../ai/tool-executor.js";
import {
  createLocalDiff,
  getGitStatus,
  getProjectDiff,
  type FileSnapshot,
} from "../../tools/diff.js";
import {
  readProjectFile,
} from "../../tools/files.js";
import {
  listProjectFiles,
} from "../../tools/project.js";
import {
  EventBus,
  type AgentSession,
} from "../events/event-bus.js";
import type {
  ApprovalDecision,
  ApprovalRequest,
} from "../../events/agent-events.js";

type PendingApproval = ApprovalRequest & {
  sessionId: string;
  status: "pending" | "approved" | "rejected" | "expired" | "cancelled";
  expiresAt: number;
  resolve: (decision: ApprovalDecision) => void;
};

export type OperationResponse = {
  success: boolean;
  result?: string;
  error?: string;
};

export class ApplicationService {
  private readonly localDiffs =
    new Map<string, string>();

  private readonly approvals =
    new Map<string, PendingApproval>();

  public constructor(
    private readonly eventBus: EventBus
  ) {}

  async runAgent(prompt: string, context?: string) {
    const session =
      this.eventBus.createSession();

    return await this.executeAgent(
      session,
      prompt,
      context
    );
  }

  async startAgent(prompt: string, context?: string): Promise<{
    sessionId: string;
    status: "started";
  }> {
    const session =
      this.eventBus.createSession();

    void this.executeAgent(session, prompt, context).catch(() => undefined);

    return {
      sessionId: session.id,
      status: "started",
    };
  }

  private async executeAgent(
    session: AgentSession,
    prompt: string,
    context?: string
  ) {

    this.eventBus.emit(session.id, {
      type: "agent.started",
      data: { prompt },
    });

    try {
      const result = await runAgent(
        prompt,
        {
          onEvent: (event) => {
            this.eventBus.emit(
              session.id,
              event
            );
          },
          requestApproval: (request) =>
            this.waitForApproval(session, request),
          ...(context ? { conversation: context } : {}),
        }
      );

      for (const file of result.filesChanged) {
        this.eventBus.emit(session.id, {
          type: "file.changed",
          path: file.path,
          status: file.status,
          data: {
            verified: file.verified,
          },
        });

        if (file.diff) {
          this.localDiffs.set(
            file.path,
            file.diff
          );
        }
      }

      if (result.filesChanged.some((file) => file.diff)) {
        this.eventBus.emit(session.id, {
          type: "diff.generated",
          data: {
            files: result.filesChanged.map(
              (file) => file.path
            ),
          },
        });
      }

      this.eventBus.emit(session.id, {
        type: "agent.completed",
        status: result.success
          ? "success"
          : "failed",
        data: result,
      });

      return {
        sessionId: session.id,
        ...result,
      };
    } catch (error) {
      const message =
        error instanceof Error
          ? error.message
          : "Unknown agent error";

      this.eventBus.emit(session.id, {
        type: "agent.failed",
        status: "failed",
        data: { error: message },
      });

      throw error;
    }
  }

  private waitForApproval(
    session: AgentSession,
    request: ApprovalRequest
  ): Promise<ApprovalDecision> {
    return new Promise((resolve) => {
      const approval: PendingApproval = {
        ...request,
        sessionId: session.id,
        status: "pending",
        expiresAt: Date.now() + 5 * 60 * 1000,
        resolve,
      };

      this.approvals.set(request.actionId, approval);
      this.eventBus.emit(session.id, {
        type: "approval.required",
        status: "pending",
        data: {
          actionId: request.actionId,
          tool: request.tool,
          actionType: request.actionType,
          target: request.target,
          command: request.command,
          description: request.description,
          risk: request.risk,
          expiresAt: approval.expiresAt,
        },
      });

      setTimeout(() => {
        const current = this.approvals.get(request.actionId);
        if (!current || current.status !== "pending") return;
        current.status = "expired";
        current.resolve("reject");
        this.eventBus.emit(session.id, {
          type: "approval.rejected",
          status: "expired",
          data: { actionId: request.actionId },
        });
      }, 5 * 60 * 1000);
    });
  }

  decideApproval(
    sessionId: string,
    actionId: string,
    decision: ApprovalDecision
  ): { actionId: string; status: string } {
    const approval = this.approvals.get(actionId);

    if (!approval) {
      throw new Error("Approval action not found.");
    }
    if (approval.sessionId !== sessionId) {
      throw new Error("Approval action does not belong to this session.");
    }
    if (approval.status !== "pending") {
      throw new Error(`Approval action is already ${approval.status}.`);
    }
    if (Date.now() >= approval.expiresAt) {
      approval.status = "expired";
      approval.resolve("reject");
      throw new Error("Approval action has expired.");
    }

    approval.status = decision === "approve" ? "approved" : "rejected";
    approval.resolve(decision);
    this.eventBus.emit(sessionId, {
      type: decision === "approve"
        ? "approval.approved"
        : "approval.rejected",
      status: approval.status,
      data: { actionId },
    });

    return { actionId, status: approval.status };
  }

  getSession(
    sessionId: string
  ): AgentSession | undefined {
    return this.eventBus.getSession(sessionId);
  }

  subscribeToSession(
    sessionId: string,
    listener: Parameters<
      EventBus["subscribe"]
    >[1]
  ): () => void {
    return this.eventBus.subscribe(
      sessionId,
      listener
    );
  }

  async listFiles(): Promise<string[]> {
    return await listProjectFiles();
  }

  async readFile(filePath: string) {
    return {
      path: filePath,
      content: await readProjectFile(filePath),
    };
  }

  async createFile(
    filePath: string,
    content: string
  ): Promise<OperationResponse> {
    const result = await executeTool({
      name: "write_file",
      arguments: {
        path: filePath,
        content,
      },
    });

    if (result.startsWith("TOOL ERROR:")) {
      return {
        success: false,
        error: result,
      };
    }

    this.localDiffs.set(
      filePath,
      createLocalDiff({
        path: filePath,
        before: "",
        after: content,
      })
    );

    return {
      success: true,
      result,
    };
  }

  async editFile(
    filePath: string,
    oldText: string,
    newText: string
  ): Promise<OperationResponse> {
    let before: string;

    try {
      before = await readProjectFile(filePath);
    } catch (error) {
      return {
        success: false,
        error:
          error instanceof Error
            ? error.message
            : "Unable to read file before edit.",
      };
    }

    const result = await executeTool({
      name: "edit_file",
      arguments: {
        path: filePath,
        oldText,
        newText,
      },
    });

    if (result.startsWith("TOOL ERROR:")) {
      return {
        success: false,
        error: result,
      };
    }

    const after = await readProjectFile(filePath);
    const diff = createLocalDiff({
      path: filePath,
      before,
      after,
    });

    if (diff) {
      this.localDiffs.set(filePath, diff);
    }

    return {
      success: true,
      result,
    };
  }

  async getDiff(): Promise<{ diff: string }> {
    const localDiff = Array.from(
      this.localDiffs.values()
    )
      .filter(Boolean)
      .join("\n\n");

    return {
      diff: localDiff || await getProjectDiff(),
    };
  }

  async getGitStatus(): Promise<OperationResponse> {
    const result = await getGitStatus();

    return {
      success: !result.startsWith(
        "Git repository not detected"
      ),
      result,
    };
  }

  async runTerminal(
    command: string
  ): Promise<OperationResponse> {
    const result = await executeTool({
      name: "run_terminal",
      arguments: { command },
    });

    return result.startsWith("TOOL ERROR:")
      ? { success: false, error: result }
      : { success: true, result };
  }
}

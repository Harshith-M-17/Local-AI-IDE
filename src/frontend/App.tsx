import React, { useEffect, useMemo, useRef, useState } from "react";
import Editor from "@monaco-editor/react";
import { api } from "../api/client.js";
import type {
  AgentEvent,
  AgentResult,
  ApprovalPayload,
  DiagnosticsEventData,
  HealthResponse,
  RunnerStatus,
} from "../api/types.js";
import {
  eventDetail,
  eventLabel,
  eventTone,
  STOP_REASON_LABELS,
  useAgentEvents,
} from "./hooks/useAgentEvents.js";
import { type TreeNode, useWorkspace } from "./hooks/useWorkspace.js";

const MonacoEditor = Editor as unknown as React.ComponentType<{
  theme?: string;
  language?: string;
  value?: string;
  onChange?: (value: string | undefined) => void;
  options?: Record<string, unknown>;
}>;

type OpenFile = {
  path: string;
  content: string;
  savedContent: string;
  loading: boolean;
  error?: string;
};

type Panel = "output" | "diff" | "terminal";
type SidebarView = "explorer" | "search" | "source" | "settings";

function filterTree(nodes: TreeNode[], query: string): TreeNode[] {
  if (!query.trim()) return nodes;
  const normalized = query.toLowerCase();
  return nodes.flatMap((node) => {
    if (node.kind === "file") {
      return node.path.toLowerCase().includes(normalized) ? [node] : [];
    }
    const children = filterTree(node.children ?? [], query);
    return children.length ? [{ ...node, children }] : [];
  });
}

function ProblemsPanel({ events }: { events: AgentEvent[] }) {
  const latest = [...events].reverse().find((event) => event.type === "diagnostics.completed");
  const report = latest?.data as DiagnosticsEventData | undefined;
  const diagnostics = report?.diagnostics ?? [];

  if (!report) {
    return <div className="empty-small">Diagnostics will appear after an agent check.</div>;
  }

  if (!diagnostics.length) {
    return <div className="problems-clear">✓ Diagnostics passed · {report.filesChecked.length} file{report.filesChecked.length === 1 ? "" : "s"} checked</div>;
  }

  return (
    <div className="problems-list">
      {diagnostics.map((diagnostic, index) => (
        <div className={`problem-row ${diagnostic.severity}`} key={`${diagnostic.file}-${diagnostic.line}-${diagnostic.column}-${index}`}>
          <span className="problem-severity">{diagnostic.severity === "error" ? "×" : "!"}</span>
          <div className="problem-main">
            <div className="problem-message">{diagnostic.message}</div>
            <div className="problem-location">{diagnostic.file}:{diagnostic.line}:{diagnostic.column} · TS{diagnostic.code}</div>
          </div>
        </div>
      ))}
    </div>
  );
}

function languageFor(path: string): string {
  const extension = path.split(".").pop()?.toLowerCase();
  return ({
    ts: "typescript",
    tsx: "typescript",
    js: "javascript",
    jsx: "javascript",
    json: "json",
    css: "css",
    html: "html",
    md: "markdown",
  } as Record<string, string>)[extension ?? ""] ?? "plaintext";
}

const RAIL_ICONS: Record<"explorer" | "search" | "source" | "settings", string> = {
  explorer: "M4 4h6l2 2h8v12H4z",
  search: "M11 4a7 7 0 1 1 0 14 7 7 0 0 1 0-14zm5 12 4 4",
  source: "M7 4v10m0 0a3 3 0 1 0 0 6 3 3 0 0 0 0-6zm10-6a3 3 0 1 0 0-6 3 3 0 0 0 0 6zm0 0c0 5-10 4-10 7",
  settings: "M12 9a3 3 0 1 1 0 6 3 3 0 0 1 0-6zM12 3v3m0 12v3M3 12h3m12 0h3M5.6 5.6l2.1 2.1m8.6 8.6 2.1 2.1M5.6 18.4l2.1-2.1m8.6-8.6 2.1-2.1",
};

function RailIcon({ name }: { name: keyof typeof RAIL_ICONS }) {
  return (
    <svg className="rail-svg" viewBox="0 0 24 24" aria-hidden="true">
      <path d={RAIL_ICONS[name]} />
    </svg>
  );
}

function Icon({ children }: { children: string }) {
  return <span className="icon" aria-hidden="true">{children}</span>;
}

function ExplorerNode({
  node,
  depth,
  onOpen,
}: {
  node: TreeNode;
  depth: number;
  onOpen: (path: string) => void;
}) {
  const [expanded, setExpanded] = useState(depth < 1);

  if (node.kind === "folder") {
    return (
      <div>
        <button className="tree-row folder-row" style={{ paddingLeft: 12 + depth * 14 }} onClick={() => setExpanded((value) => !value)}>
          <span className="tree-chevron">{expanded ? "⌄" : "›"}</span>
          <Icon>▰</Icon>
          <span>{node.name}</span>
        </button>
        {expanded && node.children?.map((child) => (
          <ExplorerNode key={child.path} node={child} depth={depth + 1} onOpen={onOpen} />
        ))}
      </div>
    );
  }

  return (
    <button className="tree-row file-row" style={{ paddingLeft: 28 + depth * 14 }} onClick={() => onOpen(node.path)}>
      <Icon>{node.name.endsWith(".ts") || node.name.endsWith(".tsx") ? "TS" : "·"}</Icon>
      <span>{node.name}</span>
    </button>
  );
}

const TONE_GLYPH = { ok: "✓", error: "×", warn: "!", running: "•", info: "i" } as const;

/** Drop "started" rows once the matching completion has arrived. */
function visibleActivity(events: AgentEvent[]): AgentEvent[] {
  const completionFor: Record<string, AgentEvent["type"]> = {
    "tool.started": "tool.completed",
    "diagnostics.started": "diagnostics.completed",
    "verification.started": "verification.completed",
    "terminal.started": "terminal.completed",
  };
  return events.filter((event, index) => {
    const completion = completionFor[event.type];
    if (!completion) return true;
    return !events.slice(index + 1).some(
      (later) => later.type === completion && (event.type !== "tool.started" || later.tool === event.tool)
    );
  });
}

function ActivityTimeline({ events: allEvents }: { events: AgentEvent[] }) {
  const events = visibleActivity(allEvents);
  const endRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    // Braces matter: scrollIntoView may return a Promise in newer browsers.
    endRef.current?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [allEvents.length]);
  return (
    <div className="activity-list">
      {events.length === 0 && <div className="empty-small">Agent activity will appear here.</div>}
      {events.map((event, index) => {
        const tone = eventTone(event);
        const detail = eventDetail(event);
        return (
          <div className={`activity-item tone-${tone}`} key={`${event.timestamp}-${index}`}>
            <span className="activity-dot">{TONE_GLYPH[tone]}</span>
            <div className="activity-body">
              <div className="activity-label">{eventLabel(event)}</div>
              <div className="activity-time">
                {new Date(event.timestamp).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" })}
                {detail && <span className="activity-detail"> · {detail}</span>}
              </div>
            </div>
          </div>
        );
      })}
      <div ref={endRef} />
    </div>
  );
}

function DiffViewer({ diff }: { diff: string }) {
  if (!diff) return <div className="empty-small">No local changes to display.</div>;
  return (
    <pre className="diff-viewer">
      {diff.split("\n").map((line, index) => {
        const kind = line.startsWith("+++") || line.startsWith("---")
          ? "file"
          : line.startsWith("@@")
            ? "hunk"
            : line.startsWith("+")
              ? "add"
              : line.startsWith("-")
                ? "del"
                : "ctx";
        return <div className={`diff-line diff-${kind}`} key={index}>{line || " "}</div>;
      })}
    </pre>
  );
}

/** Minimal formatting: fenced code blocks and `inline code`. */
function MessageText({ text }: { text: string }) {
  const parts = text.split(/```(?:[a-zA-Z]*)\n?/);
  return (
    <>
      {parts.map((part, index) => index % 2 === 1
        ? <pre className="message-code" key={index}>{part.replace(/\n$/, "")}</pre>
        : <span key={index}>{part.split(/(`[^`\n]+`)/).map((chunk, inner) => chunk.startsWith("`") && chunk.endsWith("`") && chunk.length > 2
          ? <code key={inner}>{chunk.slice(1, -1)}</code>
          : chunk)}</span>)}
    </>
  );
}

function ResultCard({ result, onOpen }: { result: AgentResult; onOpen: (path: string) => void }) {
  const changed = result.filesChanged.filter((file) => file.status === "modified");
  const reason = result.stopReason ? STOP_REASON_LABELS[result.stopReason] ?? result.stopReason : null;
  return (
    <div className={`result-card ${result.success ? "is-success" : "is-failed"}`}>
      <div className="result-heading">
        <span className="result-mark">{result.success ? "✓" : "×"}</span>
        <strong>{result.success ? (changed.length ? "Change verified" : "Done") : "Stopped"}</strong>
        {result.intent && <span className="result-intent">{result.intent.replace("_", " ").toLowerCase()}</span>}
      </div>
      {reason && <div className="result-reason">{reason}</div>}
      {changed.length > 0 && (
        <div className="result-files">
          {changed.map((file) => (
            <button key={file.path} className="result-file" onClick={() => onOpen(file.path)} title="Open file">
              <span className={file.verified ? "status-ok" : "status-failed"}>{file.verified ? "✓" : "?"}</span> {file.path}
            </button>
          ))}
        </div>
      )}
      {result.tests.length > 0 && <div className="result-tests">{result.tests.map((test) => <div key={test}>{test}</div>)}</div>}
      {!result.success && result.errors.length > 0 && (
        <details className="result-errors"><summary>Details</summary><pre>{result.errors.join("\n")}</pre></details>
      )}
    </div>
  );
}

function TerminalOutput({
  events,
  runner,
  busy,
  onInstall,
  onStart,
  onStop,
}: {
  events: AgentEvent[];
  runner: RunnerStatus | null;
  busy: string | null;
  onInstall: () => void;
  onStart: () => void;
  onStop: () => void;
}) {
  const terminalEvents = events.filter((event) => event.type.startsWith("terminal."));
  const endRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    endRef.current?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [runner?.output.length]);

  return (
    <div className="terminal-output">
      <div className="runner-bar">
        <button onClick={onInstall} disabled={Boolean(busy) || runner?.running}>
          {busy === "install" ? "Installing…" : "npm install"}
        </button>
        {runner?.running
          ? <button className="runner-stop" onClick={onStop}>Stop</button>
          : <button onClick={onStart} disabled={Boolean(busy)}>{busy === "start" ? "Starting…" : "Start project"}</button>}
        <span className="runner-state">
          {runner?.running
            ? `running: npm run ${runner.script}`
            : runner?.exitCode !== undefined && runner?.exitCode !== null
              ? `last run exited with ${runner.exitCode}`
              : "idle"}
        </span>
      </div>
      {runner && runner.output.length > 0 && (
        <pre className="runner-log">{runner.output.join("\n")}<div ref={endRef} /></pre>
      )}
      {terminalEvents.length === 0 && <div className="empty-small">Terminal output from agent commands will appear here.</div>}
      {terminalEvents.map((event, index) => (
        <div className="terminal-entry" key={`${event.timestamp}-${index}`}>
          <div className="terminal-heading">
            <span className={event.status === "failed" ? "status-failed" : "status-ok"}>{event.type === "terminal.started" ? "RUNNING" : event.status === "failed" ? "FAILED" : "SUCCESS"}</span>
            <span>{typeof event.data === "object" && event.data !== null && "command" in event.data ? String(event.data.command) : event.tool}</span>
          </div>
          {event.type === "terminal.completed" && <pre>{typeof event.data === "string" ? event.data : JSON.stringify(event.data, null, 2)}</pre>}
        </div>
      ))}
    </div>
  );
}

function ApprovalCard({
  approval,
  sessionId,
  onDecision,
  busy,
}: {
  approval: ApprovalPayload;
  sessionId: string;
  onDecision: (decision: "approve" | "reject") => Promise<void>;
  busy: boolean;
}) {
  return (
    <div className="approval-card">
      <div className="approval-heading">
        <span className="approval-mark">!</span>
        <div>
          <div className="eyebrow">PENDING APPROVAL</div>
          <strong>{approval.actionType === "terminal" ? "Terminal command" : "File change"}</strong>
        </div>
        <span className={`risk-pill ${approval.risk}`}>{approval.risk} risk</span>
      </div>
      <div className="approval-description">{approval.description}</div>
      {approval.target && <div className="approval-target">{approval.target}</div>}
      {approval.command && <pre className="approval-command">{approval.command}</pre>}
      <div className="approval-actions">
        <button disabled={busy || !sessionId} onClick={() => void onDecision("reject")}>Reject</button>
        <button className="approve-button" disabled={busy || !sessionId} onClick={() => void onDecision("approve")}>
          {busy ? "Processing..." : "Approve"}
        </button>
      </div>
    </div>
  );
}

export function App() {
  const { tree, loading: treeLoading, error: treeError, truncated: treeTruncated, refresh } = useWorkspace();
  const { events, streamError, streamClosed, sessionId, pendingApproval, setResult, watch } = useAgentEvents();
  const [openFiles, setOpenFiles] = useState<OpenFile[]>([]);
  const [activePath, setActivePath] = useState<string | null>(null);
  const [chatInput, setChatInput] = useState("");
  const [messages, setMessages] = useState<{ role: "user" | "assistant"; text: string; result?: AgentResult }[]>([]);
  const [health, setHealth] = useState<HealthResponse | null>(null);
  const [healthError, setHealthError] = useState(false);
  const chatEndRef = useRef<HTMLDivElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const [chatBusy, setChatBusy] = useState(false);
  const [chatError, setChatError] = useState<string | null>(null);
  const [panel, setPanel] = useState<Panel | "problems">("output");
  const [diff, setDiff] = useState("");
  const [saving, setSaving] = useState(false);
  const [saveStatus, setSaveStatus] = useState<"saved" | "dirty" | "error">("saved");
  const [approvalBusy, setApprovalBusy] = useState(false);
  const [sidebarView, setSidebarView] = useState<SidebarView>("explorer");
  const [searchQuery, setSearchQuery] = useState("");
  const [gitStatus, setGitStatus] = useState<string | null>(null);
  const [gitStatusLoading, setGitStatusLoading] = useState(false);
  const [workspace, setWorkspace] = useState<string>("");
  const [runner, setRunner] = useState<RunnerStatus | null>(null);
  const [runnerBusy, setRunnerBusy] = useState<string | null>(null);
  const [workspaceBusy, setWorkspaceBusy] = useState(false);
  const lastCompletion = useRef<number | null>(null);

  const activeFile = openFiles.find((file) => file.path === activePath) ?? null;
  const changedFiles = useMemo(() => events.filter((event) => event.type === "file.changed"), [events]);
  const visibleTree = useMemo(() => filterTree(tree, searchQuery), [tree, searchQuery]);

  useEffect(() => {
    const completion = [...events].reverse().find((event) => event.type === "agent.completed");
    if (!completion || completion.timestamp === lastCompletion.current) return;
    lastCompletion.current = completion.timestamp;
    const completedResult = completion.data as AgentResult | undefined;
    if (!completedResult) return;
    setResult(completedResult);
    setMessages((current) => [...current, { role: "assistant", text: completedResult.summary, result: completedResult }]);
    const changedPaths = completedResult.filesChanged.filter((file) => file.status === "modified").map((file) => file.path);
    if (changedPaths.length) {
      setDiff(completedResult.filesChanged.map((file) => file.diff).filter(Boolean).join("\n\n"));
      setPanel("diff");
      void refresh();
      void reloadOpenFiles(changedPaths);
    }
  }, [events, setResult]);

  useEffect(() => {
    const failure = [...events].reverse().find((event) => event.type === "agent.failed");
    if (!failure || failure.timestamp === lastCompletion.current) return;
    lastCompletion.current = failure.timestamp;
    const message = (failure.data as { error?: string } | undefined)?.error ?? "The agent failed.";
    setMessages((current) => [...current, { role: "assistant", text: message }]);
  }, [events]);

  const agentFinished = events.some(
    (event) => event.type === "agent.completed" || event.type === "agent.failed"
  );
  const agentRunning = Boolean(sessionId) && !agentFinished && !streamClosed;
  const sessionLost = Boolean(sessionId) && streamClosed && !agentFinished;
  const lastActivity = [...events].reverse().find((event) => event.type !== "agent.started");
  const busy = chatBusy || agentRunning;

  useEffect(() => {
    chatEndRef.current?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [messages.length, pendingApproval?.actionId, agentRunning, sessionLost]);

  useEffect(() => {
    void api.getWorkspace()
      .then((response) => setWorkspace(response.root))
      .catch(() => undefined);
  }, []);

  /** Poll the runner while a project process is alive. */
  useEffect(() => {
    let cancelled = false;
    const poll = async () => {
      try {
        const status = await api.projectStatus();
        if (!cancelled) setRunner(status);
      } catch {
        // Backend not reachable; the health check already reports that.
      }
    };
    void poll();
    const timer = window.setInterval(() => void poll(), 2000);
    return () => { cancelled = true; window.clearInterval(timer); };
  }, []);

  const installDependencies = async (): Promise<boolean> => {
    setRunnerBusy("install");
    setPanel("terminal");
    try {
      const result = await api.installDependencies();
      setRunner(await api.projectStatus());
      if (!result.success) setChatError("npm install failed. See the terminal panel.");
      return result.success;
    } catch (reason) {
      setChatError(reason instanceof Error ? reason.message : "npm install failed.");
      return false;
    } finally {
      setRunnerBusy(null);
    }
  };

  const startProject = async () => {
    setRunnerBusy("start");
    setPanel("terminal");
    try {
      const scripts = await api.readFile("package.json")
        .then((file) => Object.keys((JSON.parse(file.content) as { scripts?: Record<string, string> }).scripts ?? {}))
        .catch(() => [] as string[]);
      const script = ["start:dev", "dev", "start"].find((name) => scripts.includes(name));
      if (!script) {
        setChatError("No start, dev or start:dev script in package.json.");
        return;
      }
      const port = window.prompt("Port for the project (blank = its default):", "3100") ?? "";
      setRunner(await api.startProject(script, port.trim() || undefined));
    } catch (reason) {
      setChatError(reason instanceof Error ? reason.message : "Could not start the project.");
    } finally {
      setRunnerBusy(null);
    }
  };

  const stopProject = async () => {
    try {
      setRunner(await api.stopProject());
    } catch (reason) {
      setChatError(reason instanceof Error ? reason.message : "Could not stop the project.");
    }
  };

  /** Switch the whole IDE (explorer, editor, agent) to another folder. */
  const switchWorkspace = async (
    folder: string,
    options: { create?: boolean; asChild?: boolean; template?: "empty" | "node-ts" | "nestjs" } = {}
  ) => {
    if (!folder.trim() || workspaceBusy) return;
    setWorkspaceBusy(true);
    setChatError(null);
    try {
      const response = options.asChild
        ? await api.createWorkspaceFolder(folder.trim(), true, options.template ?? "empty")
        : await api.openWorkspace(folder.trim(), options.create === true);
      setWorkspace(response.root);
      setOpenFiles([]);
      setActivePath(null);
      setDiff("");
      setMessages([]);
      setGitStatus(null);
      await refresh();
      if (response.needsInstall) {
        const auto = options.asChild && options.template !== "empty";
        if (auto || window.confirm("This project's dependencies are not installed.\n\nRun npm install now?")) {
          await installDependencies();
        }
      }
    } catch (reason) {
      setChatError(reason instanceof Error ? reason.message : "Could not open that folder.");
    } finally {
      setWorkspaceBusy(false);
    }
  };

  const promptOpenFolder = () => {
    const folder = window.prompt("Folder to open (absolute path or ~/…):", workspace);
    if (folder) void switchWorkspace(folder, { create: false });
  };

  const promptNewProject = () => {
    const name = window.prompt(
      "New project folder (relative to the current folder, or a path like ~/my-app):",
      "~/my-app"
    );
    if (!name) return;
    const choice = window.prompt(
      "Template?\n1 = empty folder\n2 = TypeScript starter\n3 = NestJS + Swagger CRUD API",
      "2"
    );
    if (choice === null) return;
    const template = choice.trim() === "3" ? "nestjs" : choice.trim() === "1" ? "empty" : "node-ts";
    void switchWorkspace(name, { asChild: true, template });
  };

  useEffect(() => {
    let cancelled = false;
    const check = async () => {
      try {
        const response = await api.health();
        if (!cancelled) { setHealth(response); setHealthError(false); }
      } catch {
        if (!cancelled) setHealthError(true);
      }
    };
    void check();
    const timer = window.setInterval(() => void check(), 15000);
    return () => { cancelled = true; window.clearInterval(timer); };
  }, []);

  useEffect(() => {
    const latest = [...events].reverse().find((event) => event.type === "diagnostics.completed");
    const report = latest?.data as DiagnosticsEventData | undefined;
    if (report && report.errorCount > 0) setPanel("problems");
  }, [events]);

  /** Reload tabs the agent changed; unsaved local edits are never overwritten. */
  const reloadOpenFiles = async (paths: string[]) => {
    for (const path of paths) {
      try {
        const response = await api.readFile(path);
        setOpenFiles((files) => files.map((file) => file.path === path && file.content === file.savedContent
          ? { ...file, content: response.content, savedContent: response.content }
          : file));
      } catch {
        // File may have been removed; leave the tab as is.
      }
    }
  };

  const openFile = async (path: string) => {
    setActivePath(path);
    const existingFile = openFiles.find((file) => file.path === path);
    if (existingFile && !existingFile.error) return;
    setOpenFiles((files) => existingFile
      ? files.map((file) => {
        if (file.path !== path) return file;
        const { error: _error, ...retryableFile } = file;
        return { ...retryableFile, loading: true };
      })
      : [...files, { path, content: "", savedContent: "", loading: true }]
    );
    try {
      const response = await api.readFile(path);
      setOpenFiles((files) => files.map((file) => file.path === path ? { ...file, content: response.content, savedContent: response.content, loading: false } : file));
    } catch (reason) {
      setOpenFiles((files) => files.map((file) => file.path === path ? { ...file, loading: false, error: reason instanceof Error ? reason.message : "Unable to open file." } : file));
    }
  };

  const closeFile = (path: string) => {
    const file = openFiles.find((item) => item.path === path);
    if (file && file.content !== file.savedContent && !window.confirm(`${path} has unsaved changes. Close anyway?`)) return;
    const remaining = openFiles.filter((file) => file.path !== path);
    setOpenFiles(remaining);
    if (activePath === path) setActivePath(remaining.at(-1)?.path ?? null);
  };

  const saveFile = async () => {
    if (!activeFile || activeFile.content === activeFile.savedContent) return;
    setSaving(true);
    setSaveStatus("dirty");
    try {
      if (!activeFile.savedContent) throw new Error("Saving into an empty file is not supported yet; ask the agent to write it.");
      const result = await api.editFile(activeFile.path, activeFile.savedContent, activeFile.content);
      if (!result.success) throw new Error(result.error ?? "Save failed.");
      setOpenFiles((files) => files.map((file) => file.path === activeFile.path ? { ...file, savedContent: file.content } : file));
      setSaveStatus("saved");
      await refresh();
    } catch (reason) {
      setSaveStatus("error");
      setChatError(reason instanceof Error ? reason.message : "Save failed.");
    } finally {
      setSaving(false);
    }
  };

  useEffect(() => {
    const handler = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "s") {
        event.preventDefault();
        void saveFile();
      }
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "p") {
        event.preventDefault();
        setSidebarView("search");
        window.setTimeout(() => searchInputRef.current?.focus(), 0);
      }
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  });

  const submitPrompt = async (prompt: string) => {
    if (!prompt || busy) return;
    setChatInput("");
    setChatError(null);
    setChatBusy(true);
    setMessages((current) => [...current, { role: "user", text: prompt }]);
    try {
      // Last exchange only: enough for "change it", small enough for a 1.5B model.
      const lastUser = [...messages].reverse().find((message) => message.role === "user");
      const lastAssistant = [...messages].reverse().find((message) => message.role === "assistant");
      const context = lastUser
        ? `User: ${lastUser.text.slice(0, 300)}${lastAssistant ? `\nAssistant: ${lastAssistant.text.slice(0, 400)}` : ""}`
        : undefined;
      const session = await api.startAgent(context ? { prompt, context } : { prompt });
      watch(session.sessionId);
      setPanel("output");
      await refresh();
    } catch (reason) {
      setChatError(reason instanceof Error ? reason.message : "Agent request failed.");
    } finally {
      setChatBusy(false);
    }
  };

  const sendChat = async () => {
    await submitPrompt(chatInput.trim());
  };

  const loadDiff = async () => {
    try {
      const response = await api.getDiff();
      setDiff(response.diff);
      setPanel("diff");
    } catch (reason) {
      setChatError(reason instanceof Error ? reason.message : "Unable to load diff.");
    }
  };

  const decideApproval = async (decision: "approve" | "reject") => {
    if (!sessionId || !pendingApproval || approvalBusy) return;
    setApprovalBusy(true);
    try {
      await api.decideApproval(sessionId, pendingApproval.actionId, decision);
    } catch (reason) {
      setChatError(reason instanceof Error ? reason.message : "Approval decision failed.");
    } finally {
      setApprovalBusy(false);
    }
  };

  const openSidebar = async (view: SidebarView) => {
    setSidebarView(view);
    if (view !== "source" || gitStatus !== null) return;
    setGitStatusLoading(true);
    try {
      const response = await api.getGitStatus();
      setGitStatus(response.result ?? response.error ?? "No Git status available.");
    } catch (reason) {
      setGitStatus(reason instanceof Error ? reason.message : "Unable to load Git status.");
    } finally {
      setGitStatusLoading(false);
    }
  };

  const refreshGitStatus = async () => {
    setGitStatusLoading(true);
    try {
      const response = await api.getGitStatus();
      setGitStatus(response.result ?? response.error ?? "No Git status available.");
    } catch (reason) {
      setGitStatus(reason instanceof Error ? reason.message : "Unable to load Git status.");
    } finally {
      setGitStatusLoading(false);
    }
  };

  return (
    <div className="ide-shell">
      <header className="topbar">
        <div className="brand-mark"><span className="brand-glyph">⌁</span><span>LOCAL AI IDE</span><span className="brand-badge">LOCAL</span></div>
        <div className="workspace-title" title={workspace}><span className="online-dot" /> {workspace.replace(/^\/Users\/[^/]+/, "~") || "workspace"} <span className="slash">/</span> {activePath ?? "No file selected"}</div>
        <div className="top-actions"><button className="icon-button" title="Refresh files" onClick={() => void refresh()}>↻</button><span className={`health-status ${healthError ? "is-down" : health && (!health.ollama || !health.modelInstalled) ? "is-warn" : "is-up"}`}>{healthError ? "Backend offline" : !health ? "Checking..." : !health.ollama ? "Ollama offline" : !health.modelInstalled ? `${health.model} not installed` : `Ollama ready · ${health.model}`}</span></div>
      </header>

      <main className="main-grid">
        <aside className="activity-rail"><button className={`rail-button ${sidebarView === "explorer" ? "active" : ""}`} title="Explorer" onClick={() => void openSidebar("explorer")}><RailIcon name="explorer" /></button><button className={`rail-button ${sidebarView === "search" ? "active" : ""}`} title="Search files" onClick={() => void openSidebar("search")}><RailIcon name="search" /></button><button className={`rail-button ${sidebarView === "source" ? "active" : ""}`} title="Source control" onClick={() => void openSidebar("source")}><RailIcon name="source" /></button><div className="rail-spacer" /><button className={`rail-button ${sidebarView === "settings" ? "active" : ""}`} title="Settings" onClick={() => void openSidebar("settings")}><RailIcon name="settings" /></button></aside>

        <aside className="explorer-panel panel">
          <div className="panel-heading"><span>{sidebarView === "explorer" ? "EXPLORER" : sidebarView === "search" ? "SEARCH" : sidebarView === "source" ? "SOURCE CONTROL" : "SETTINGS"}</span>{sidebarView === "explorer" && <span className="explorer-actions"><button className="ghost-button" onClick={promptOpenFolder} disabled={workspaceBusy} title="Open another folder">⌂</button><button className="ghost-button" onClick={promptNewProject} disabled={workspaceBusy} title="New project folder here">＋</button><button className="ghost-button" onClick={() => void refresh()} title="Refresh explorer">↻</button></span>}</div>
          {sidebarView === "explorer" && <><div className="workspace-label" title={workspace}><span>▾</span> {(workspace.split("/").at(-1) || workspace || "WORKSPACE").toUpperCase()}</div><div className="tree-scroll">
            {treeTruncated && <div className="tree-note">Large folder: showing the first files only. Open a project folder for full results.</div>}
            {treeLoading && <div className="panel-message">Loading workspace...</div>}
            {treeError && <div className="error-message">{treeError}</div>}
            {!treeLoading && !treeError && tree.length === 0 && <div className="panel-message">No files in workspace.</div>}
            {tree.map((node) => <ExplorerNode key={node.path} node={node} depth={0} onOpen={(path) => void openFile(path)} />)}
          </div></>}
          {sidebarView === "search" && <div className="sidebar-tool"><input ref={searchInputRef} autoFocus value={searchQuery} onChange={(event) => setSearchQuery(event.target.value)} placeholder="Search file paths..." aria-label="Search file paths" /><div className="search-results">{visibleTree.length === 0 ? <div className="panel-message">No matching files.</div> : visibleTree.map((node) => <ExplorerNode key={node.path} node={node} depth={0} onOpen={(path) => void openFile(path)} />)}</div></div>}
          {sidebarView === "source" && <div className="sidebar-tool">{gitStatusLoading ? <div className="panel-message">Loading Git status...</div> : <pre className="sidebar-status">{gitStatus ?? "Git status is unavailable."}</pre>}<button className="sidebar-action" onClick={() => void refreshGitStatus()}>Refresh status</button></div>}
          {sidebarView === "settings" && <div className="sidebar-tool settings-view"><div className="setting-row"><span>Model</span><strong>{health?.model ?? "qwen2.5-coder:3b"}</strong></div><div className="setting-row"><span>Inference</span><strong>{health?.ollama ? "Ollama · running" : "Ollama · offline"}</strong></div><div className="setting-row"><span>Backend</span><strong>{api.baseUrl}</strong></div><div className="setting-row"><span>Safety</span><strong>Approval gated</strong></div></div>}
        </aside>

        <section className="editor-panel">
          <div className="editor-tabs">
            {openFiles.map((file) => <button key={file.path} className={`editor-tab ${file.path === activePath ? "active" : ""}`} onClick={() => setActivePath(file.path)}><span>{file.path.split("/").at(-1)}</span>{file.content !== file.savedContent && <span className="dirty-dot" />}<span className="tab-close" onClick={(event) => { event.stopPropagation(); closeFile(file.path); }}>×</span></button>)}
            {openFiles.length === 0 && <span className="no-tabs">Open a file from the explorer</span>}
          </div>
          <div className="editor-wrap">
            {!activeFile && <div className="welcome-editor"><div className="welcome-kicker">LOCAL-FIRST WORKSPACE</div><h1>Make the code<br /><em>yours.</em></h1><p>Open a file to start editing, or ask the local agent to inspect your workspace.</p><div className="shortcut-row"><span>⌘ P</span><span>Quick open</span><span>⌘ S</span><span>Save file</span></div></div>}
            {activeFile?.loading && <div className="panel-message">Loading {activeFile.path}...</div>}
            {activeFile?.error && <div className="error-message">{activeFile.error}</div>}
            {activeFile && !activeFile.loading && !activeFile.error && <MonacoEditor theme="vs-dark" language={languageFor(activeFile.path)} value={activeFile.content} onChange={(value) => setOpenFiles((files) => files.map((file) => file.path === activeFile.path ? { ...file, content: value ?? "" } : file))} options={{ automaticLayout: true, minimap: { enabled: false }, fontSize: 13, fontFamily: "'JetBrains Mono', monospace", padding: { top: 16 }, scrollBeyondLastLine: false, renderLineHighlight: "line" }} />}
          </div>
          <div className="editor-status"><span>{activeFile ? languageFor(activeFile.path) : "Plain Text"}</span><span>UTF-8</span><span>LF</span><span className="status-save">{saving ? "Saving..." : saveStatus === "error" ? "Save failed" : activeFile?.content !== activeFile?.savedContent ? "Unsaved changes" : "Saved"}</span><button className="save-button" disabled={!activeFile || saving || activeFile.content === activeFile.savedContent} onClick={() => void saveFile()}>Save</button></div>
        </section>

        <aside className="chat-panel panel">
          <div className="chat-header"><div><div className="eyebrow">LOCAL AGENT</div><h2>Pair with Qwen</h2></div><span className="model-pill">{health?.model?.split(":")[1]?.toUpperCase() ?? "3B"}</span></div>
          <div className="chat-messages">
            {messages.length === 0 && <div className="chat-intro"><div className="agent-orbit">✦</div><h3>What are we building?</h3><p>Ask the local agent to explore, explain, or change your project.</p><div className="prompt-chips"><button disabled={busy} onClick={() => void submitPrompt(activePath ? `Explain ${activePath}` : "Explain the current project structure")}>Explain this file</button><button disabled={busy} onClick={() => void submitPrompt(activePath ? `Find a bug in ${activePath}` : "Find a bug in the current project")}>Find a bug</button></div></div>}
            {messages.map((message, index) => <div className={`chat-message ${message.role}`} key={`${message.role}-${index}`}><div className="message-role">{message.role === "user" ? "YOU" : "QWEN"}</div><div className="message-text"><MessageText text={message.text} /></div>{message.result && <ResultCard result={message.result} onOpen={(path) => void openFile(path)} />}</div>)}
            {pendingApproval && sessionId && <ApprovalCard approval={pendingApproval} sessionId={sessionId} onDecision={decideApproval} busy={approvalBusy} />}
            {busy && !pendingApproval && <div className="thinking"><span /> <span /> <span /> {lastActivity ? eventLabel(lastActivity) : "Starting the local agent"}…</div>}
            {sessionLost && <div className="chat-message assistant session-lost"><div className="message-role">QWEN</div><div className="message-text">{streamError ?? "Agent session lost."}</div></div>}
            <div ref={chatEndRef} />
          </div>
          <div className="chat-bottom"><div className="chat-context">{activePath ? <><span>⌁</span> {activePath}</> : "No file context selected"}</div>{chatError && <div className="error-message compact">{chatError}</div>}<div className="prompt-label">PROMPT</div><div className="chat-composer"><textarea value={chatInput} onChange={(event) => setChatInput(event.target.value)} onKeyDown={(event) => { if (event.key === "Enter" && !event.shiftKey) { event.preventDefault(); void sendChat(); } }} placeholder={busy ? "The agent is working…" : "Ask the local agent..."} aria-label="Agent prompt" rows={3} /><button className="send-button" onClick={() => void sendChat()} disabled={busy || !chatInput.trim()} title="Send prompt">↑</button></div><div className="composer-hint">Enter to send · Shift + Enter for new line</div></div>
        </aside>
      </main>

      <section className="bottom-panel panel">
        <div className="bottom-tabs"><button className={panel === "output" ? "active" : ""} onClick={() => setPanel("output")}>OUTPUT <span>{events.length || ""}</span></button><button className={panel === "problems" ? "active" : ""} onClick={() => setPanel("problems")}>PROBLEMS {events.some((event) => event.type === "diagnostics.completed" && (event.data as DiagnosticsEventData | undefined)?.errorCount) && <span>!</span>}</button><button className={panel === "terminal" ? "active" : ""} onClick={() => setPanel("terminal")}>TERMINAL</button><button className={panel === "diff" ? "active" : ""} onClick={() => void loadDiff()}>DIFF {changedFiles.length > 0 && <span>{changedFiles.length}</span>}</button><div className="bottom-spacer" /><span className={`connection-label ${streamError ? "is-down" : ""}`}>{streamError ? "Event stream reconnecting…" : agentRunning ? "Agent running" : "Idle"}</span></div>
        <div className="bottom-content">{panel === "output" && <ActivityTimeline events={events} />}{panel === "problems" && <ProblemsPanel events={events} />}{panel === "terminal" && <TerminalOutput events={events} runner={runner} busy={runnerBusy} onInstall={() => void installDependencies()} onStart={() => void startProject()} onStop={() => void stopProject()} />}{panel === "diff" && <DiffViewer diff={diff} />}</div>
      </section>
    </div>
  );
}

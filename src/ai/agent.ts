import { randomUUID } from "node:crypto";
import {
  askModelText,
  ModelError,
  type AskOptions,
  type ChatMessage,
} from "./model.js";
import { wantsProject } from "./new-project.js";
import { buildProject, isEmptyProject } from "./project-builder.js";
import { executeTool } from "./tool-executor.js";
import {
  createLocalDiff,
  type FileSnapshot,
} from "../tools/diff.js";
import type {
  AgentEventInput,
  ApprovalDecision,
  ApprovalRequest,
} from "../events/agent-events.js";
import {
  exportedNames,
  findSyntaxErrors,
  formatDiagnostics,
  getDiagnosticReport,
  type DiagnosticReport,
  type DiagnosticScope,
} from "../tools/diagnostics.js";
import type { CodeDiagnostic } from "../tools/diagnostics.js";
import { resolveProjectPath } from "../tools/files.js";
import { checkTerminalCommand } from "../tools/terminal.js";
import { listProjectFiles } from "../tools/project.js";
import { detectFrameworks, frameworkRules } from "./frameworks.js";
import { countMatchesByFile, findMatchingLines } from "../tools/search.js";

type ToolRequest = {
  name: string;
  arguments: Record<string, any>;
};

export type AgentIntent = "READ_ONLY" | "MODIFY" | "UNKNOWN";

/*
 * Tool lifecycle, driven by the runtime:
 * REQUESTED → VALIDATING → (APPROVAL_REQUIRED → APPROVED) → EXECUTING
 * → VERIFYING → COMPLETED, or REJECTED / BLOCKED / FAILED / CANCELLED.
 */
export type ToolExecutionState =
  | "REQUESTED"
  | "VALIDATING"
  | "APPROVAL_REQUIRED"
  | "APPROVED"
  | "EXECUTING"
  | "VERIFYING"
  | "COMPLETED"
  | "REJECTED"
  | "BLOCKED"
  | "FAILED"
  | "CANCELLED";

type EditIntent = {
  path: string;
  oldText: string;
  newText: string;
};

type TrackedChange = FileSnapshot & {
  verified: boolean;
};

export type AgentFileChange = {
  path: string;
  status: "modified" | "unchanged";
  verified: boolean;
  diff: string;
};

export type AgentResult = {
  success: boolean;
  summary: string;
  filesChanged: AgentFileChange[];
  tests: string[];
  errors: string[];
  intent?: AgentIntent;
  diagnostics?: CodeDiagnostic[];
  stopReason?: string;
  /** Main file of a newly built project, to open in the editor. */
  entry?: string;
};

export type AgentRunOptions = {
  onEvent?: (
    event: AgentEventInput
  ) => void;
  requestApproval?: (
    request: ApprovalRequest
  ) => Promise<ApprovalDecision>;
  /** Previous exchange, so follow-ups like "change it" have a referent. */
  conversation?: string;
  /** Override the model call (tests, alternative backends). */
  askModel?: (
    messages: ChatMessage[],
    options?: AskOptions
  ) => Promise<string>;
  /** Loads a page of a new project and returns the errors it raises. */
  checkPage?: (file: string) => Promise<string[]>;
};

function createResult(
  success: boolean,
  summary: string,
  changes: Map<string, TrackedChange>,
  tests: string[],
  errors: string[]
): AgentResult {
  return {
    success,
    summary,
    filesChanged: Array.from(changes.values()).map((change) => ({
      path: change.path,
      status:
        change.before === change.after
          ? "unchanged"
          : "modified",
      verified: change.verified,
      diff: change.before === change.after
        ? ""
        : createLocalDiff(change),
    })),
    tests,
    errors,
  };
}

const ALLOWED_TOOLS = [
  "read_file",
  "write_file",
  "edit_file",
  "list_files",
  "search_code",
  "find_symbol",
  "find_references",
  "get_file_structure",
  "get_diagnostics",
  "get_diff",
  "git_status",
  "run_terminal",
  "replace_lines",
  "done",
];

const PROTECTED_TOOLS = [
  "write_file",
  "edit_file",
  "replace_lines",
  "run_terminal",
];

const MAX_STEPS = 24;
const MAX_TOOL_RECOVERY_ATTEMPTS = 2;
const MAX_CHANGED_FILES = 10;
const MAX_EDIT_OPERATIONS = 20;
const MAX_CORRECTION_CYCLES = 3;
const MAX_REPEATED_ACTIONS = 2;
const MAX_CONSECUTIVE_FAILURES = 4;
const MAX_TOOL_OUTPUT_CHARS = 4000;
const MAX_HISTORY_MESSAGES = 10;
const MAX_REPORTED_DIAGNOSTICS = 5;
const MAX_PROMPT_FILES = 80;
// The most relevant file, shown before the first model call. Sized to fit num_ctx 8192.
const TOP_FILE_CHARS = 6000;

/** Compact file map plus framework rules so a small model does not guess. */
async function getProjectContext(): Promise<{ fileMap: string; rules: string; files: string[] }> {
  try {
    const allFiles = await listProjectFiles();
    const rules = frameworkRules(await detectFrameworks(allFiles));
    const files = allFiles.filter(
      (file) =>
        !/^(dist|build|coverage)\//.test(file) &&
        !/(^|\/)(package-lock\.json|yarn\.lock|pnpm-lock\.yaml)$/.test(file)
    );
    const shown = files.slice(0, MAX_PROMPT_FILES).join("\n");
    const fileMap = files.length > MAX_PROMPT_FILES
      ? `${shown}\n… (${files.length - MAX_PROMPT_FILES} more; use list_files)`
      : shown;
    return { fileMap, rules, files };
  } catch {
    return { fileMap: "", rules: "", files: [] };
  }
}

const STOP_WORDS = new Set([
  "about", "change", "changes", "code", "could", "does", "file", "files", "from",
  "have", "into", "make", "modify", "please", "project", "should", "that", "the",
  "their", "them", "then", "there", "these", "this", "update", "what", "when",
  "where", "which", "with", "would", "your", "explain", "show", "tell", "want",
  // Words people use to *describe* what they are looking for.
  "word", "words", "text", "phrase", "line", "lines", "string", "located",
  "find", "found", "called", "named", "exist", "exists", "used",
]);

const STOP_WORD_LIST = [...STOP_WORDS];

// Small concept expansion for vague requests ("theme" usually means colours).
const RELATED_TERMS: Record<string, string[]> = {
  theme: ["color", "background"],
  colour: ["color"],
  colors: ["color"],
  style: ["css", "className"],
  styles: ["css", "className"],
};

/**
 * Runtime retrieval: rank files by explicit path mentions, path-name matches
 * and content matches for the request's keywords. One rg call, no model call.
 */
/**
 * Literal outcomes the request asks for ("rename A to B", "change X to 'Y'").
 * The runtime checks these against the file, so a plausible-but-wrong edit
 * is not reported as success.
 */
function requestExpectations(
  request: string
): { expect: string[]; forbid: string[] } {
  const expect: string[] = [];
  const forbid: string[] = [];

  const rename = request.match(/\brenam(?:e|ing)\s+["'`]?([A-Za-z_$][\w$.]*)["'`]?\s+to\s+["'`]?([A-Za-z_$][\w$.]*)["'`]?/i);
  if (rename) {
    expect.push(rename[2]!);
    forbid.push(rename[1]!);
  }

  const quoted = request.match(/\bto\s+["'`]([^"'`\n]{2,60})["'`]/i);
  if (quoted) expect.push(quoted[1]!);

  const hex = request.match(/\bto\s+(#[0-9a-fA-F]{3,8})\b/);
  if (hex) expect.push(hex[1]!);

  return { expect: [...new Set(expect)], forbid: [...new Set(forbid)] };
}

function requestTerms(
  request: string
): string[] {
  const words = (request.toLowerCase().match(/[a-z][a-z0-9_-]{3,}/g) ?? [])
    .filter((word) => !STOP_WORDS.has(word))
    // Typos/truncations of filler words ("projec") are filler too.
    .filter((word) => !STOP_WORD_LIST.some((stop) => stop.length > word.length && stop.startsWith(word)));
  return [...new Set(words.flatMap((word) => [word, ...(RELATED_TERMS[word] ?? [])]))].slice(0, 8);
}

type TermWeights = Map<string, number>;

/**
 * IDF-style weights: rare terms matter most, terms found in most files
 * ("project") barely count. One rg call per term, run in parallel.
 */
async function weighTerms(
  terms: string[],
  files: string[]
): Promise<{ weights: TermWeights; counts: Map<string, Map<string, number>> }> {
  const known = new Set(files);
  const fileCount = Math.max(files.length, 1);
  const perTerm = await Promise.all(
    terms.map(async (term) => {
      const all = await countMatchesByFile([term]);
      // Only files under consideration count towards document frequency.
      return [term, new Map([...all].filter(([file]) => known.has(file)))] as const;
    })
  );
  const weights: TermWeights = new Map();
  const counts = new Map<string, Map<string, number>>();
  for (const [term, byFile] of perTerm) {
    if (!byFile.size || (fileCount > 4 && byFile.size > fileCount * 0.5)) continue;
    // Squared so one rare term outweighs several common ones.
    weights.set(term, Math.log((fileCount + 1) / byFile.size) ** 2);
    counts.set(term, byFile);
  }
  return { weights, counts };
}

export async function findRelevantFiles(
  request: string,
  files: string[]
): Promise<string[]> {
  const mentioned = files.filter((file) => request.includes(file));
  if (mentioned.length) return mentioned.slice(0, 3);

  const terms = requestTerms(request);
  if (!terms.length) return [];

  const { weights, counts } = await weighTerms(terms, files);
  const scored = files.map((file) => {
    const lowerPath = file.toLowerCase();
    let score = 0;
    for (const [term, weight] of weights) {
      const count = counts.get(term)?.get(file) ?? 0;
      if (count) score += weight * (1 + Math.log(count));
      if (lowerPath.includes(term.toLowerCase())) score += weight * 3;
    }
    const testPenalty = /\.test\.|__fixture__/.test(file) ? 0.3 : 1;
    return { file, score: score * testPenalty };
  });

  return scored
    .filter((item) => item.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, 3)
    .map((item) => item.file);
}

/** Matching lines ranked by the weights of the distinct terms they contain. */
export async function findRankedLines(
  request: string,
  files: string[]
): Promise<string[]> {
  const terms = requestTerms(request);
  if (!terms.length) return [];
  const { weights } = await weighTerms(terms, files);
  if (!weights.size) return [];
  const lines = await findMatchingLines([...weights.keys()], 200);
  return lines
    .map((line) => {
      const lower = line.toLowerCase();
      let score = 0;
      for (const [term, weight] of weights) {
        if (lower.includes(term.toLowerCase())) score += weight;
      }
      return { line, score };
    })
    .sort((a, b) => b.score - a.score)
    .slice(0, 8)
    .map((item) => item.line);
}

/** Real paths that share the requested file's name, for "did you mean". */
function suggestPaths(
  requested: string,
  files: string[]
): string[] {
  const name = requested.split("/").pop()?.toLowerCase() ?? "";
  if (!name) return [];
  const stem = name.replace(/\.[^.]+$/, "");
  return files
    .filter((file) => {
      const base = file.split("/").pop()!.toLowerCase();
      return base === name || (stem.length >= 3 && base.startsWith(stem));
    })
    .slice(0, 3);
}

export function validateToolRequest(
  tool: ToolRequest
): string | null {
  const argumentError = (problem: string, required: string) =>
    [
      "TOOL_ARGUMENT_ERROR",
      `tool: ${tool.name}`,
      `problem: ${problem}`,
      `required: ${required}`,
    ].join("\n");

  if (!ALLOWED_TOOLS.includes(tool.name)) {
    return [
      "UNKNOWN_TOOL",
      `tool: ${tool.name}`,
      `allowed: ${ALLOWED_TOOLS.join(", ")}`,
    ].join("\n");
  }

  const args = tool.arguments;

  if (!args || typeof args !== "object" || Array.isArray(args)) {
    return argumentError("arguments must be a JSON object", "arguments object");
  }

  const requiredString = (name: string): boolean =>
    typeof args[name] === "string" && args[name].trim().length > 0;

  const required: Record<string, string[]> = {
    read_file: ["path"],
    write_file: ["path"],
    edit_file: ["path", "oldText"],
    search_code: ["query"],
    find_symbol: ["name"],
    find_references: ["name"],
    get_file_structure: ["path"],
    run_terminal: ["command"],
  };
  const requiredFields = required[tool.name] ?? [];
  const missing = requiredFields.filter((field) => !requiredString(field));

  if (tool.name === "replace_lines") {
    if (!requiredString("path")) {
      return argumentError("missing or invalid argument(s): path", "path, startLine, text");
    }
    if (!Number.isInteger(Number(args.startLine)) || Number(args.startLine) < 1) {
      return argumentError("startLine must be a line number (1 or greater)", "path, startLine, text");
    }
    if (
      args.endLine !== undefined &&
      (!Number.isInteger(Number(args.endLine)) || Number(args.endLine) < Number(args.startLine))
    ) {
      return argumentError("endLine must be a number greater than or equal to startLine", "path, startLine, text");
    }
    if (typeof args.text !== "string") {
      return argumentError("text must be a string (the replacement line(s))", "path, startLine, text");
    }
    return null;
  }

  // Content and newText may legitimately be empty (empty file, deletion).
  if (tool.name === "write_file" && typeof args.content !== "string") {
    missing.push("content");
  }
  if (tool.name === "edit_file" && typeof args.newText !== "string") {
    missing.push("newText");
  }

  if (missing.length) {
    const allRequired = [
      ...requiredFields,
      ...(tool.name === "write_file" ? ["content"] : []),
      ...(tool.name === "edit_file" ? ["newText"] : []),
    ];
    return argumentError(
      `missing or invalid argument(s): ${missing.join(", ")}`,
      allRequired.join(", ")
    );
  }

  for (const optional of ["path", "type", "scope"]) {
    if (args[optional] !== undefined && typeof args[optional] !== "string") {
      return argumentError(`${optional} must be a string`, requiredFields.join(", ") || "none");
    }
  }

  if (
    tool.name === "get_diagnostics" &&
    args.scope !== undefined &&
    args.scope !== "file" &&
    args.scope !== "project"
  ) {
    return argumentError(
      "scope must be file or project",
      "optional path, optional scope"
    );
  }

  return null;
}

export type ParsedModelOutput =
  | { kind: "tool"; tool: ToolRequest }
  | { kind: "text"; text: string }
  | {
      kind: "invalid";
      code: "MALFORMED_TOOL_CALL" | "UNKNOWN_TOOL";
      message: string;
    };

/**
 * Strictly separates a tool call from a plain-text answer.
 * Anything that looks like a tool call but is not exactly
 * {"name": <allowed tool>, "arguments": {...}} is rejected, never guessed.
 */
/** End index of the first balanced JSON object, ignoring braces inside strings. */
function firstObjectEnd(
  text: string,
  start: number
): number {
  if (start === -1) return -1;
  let depth = 0;
  let inString = false;
  let escaped = false;

  for (let index = start; index < text.length; index++) {
    const character = text[index]!;
    if (inString) {
      if (escaped) escaped = false;
      else if (character === "\\") escaped = true;
      else if (character === '"') inString = false;
      continue;
    }
    if (character === '"') inString = true;
    else if (character === "{") depth++;
    else if (character === "}" && --depth === 0) return index;
  }
  return -1;
}

export function parseModelOutput(
  content: string
): ParsedModelOutput {
  const cleaned = content
    .replace(/```(?:json)?/gi, "")
    .trim();

  if (!cleaned) {
    return {
      kind: "invalid",
      code: "MALFORMED_TOOL_CALL",
      message: "The response was empty.",
    };
  }

  const looksLikeToolCall =
    cleaned.startsWith("{") ||
    /"arguments"\s*:/.test(cleaned);

  if (!looksLikeToolCall) {
    return { kind: "text", text: cleaned };
  }

  const start = cleaned.indexOf("{");
  const end = firstObjectEnd(cleaned, start);

  if (start === -1 || end === -1) {
    return {
      kind: "invalid",
      code: "MALFORMED_TOOL_CALL",
      message: "The JSON object is incomplete.",
    };
  }

  let parsed: any;
  try {
    parsed = JSON.parse(cleaned.slice(start, end + 1));
  } catch {
    return {
      kind: "invalid",
      code: "MALFORMED_TOOL_CALL",
      message: "The response is not valid JSON. Escape newlines as \\n and quotes as \\\" inside strings.",
    };
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return {
      kind: "invalid",
      code: "MALFORMED_TOOL_CALL",
      message: "The tool call must be a JSON object.",
    };
  }

  if (typeof parsed.name !== "string") {
    return {
      kind: "invalid",
      code: "MALFORMED_TOOL_CALL",
      message: 'The tool call is missing "name".',
    };
  }

  if (!ALLOWED_TOOLS.includes(parsed.name)) {
    return {
      kind: "invalid",
      code: "UNKNOWN_TOOL",
      message: `Unknown tool "${parsed.name}".`,
    };
  }

  if (
    !parsed.arguments ||
    typeof parsed.arguments !== "object" ||
    Array.isArray(parsed.arguments)
  ) {
    return {
      kind: "invalid",
      code: "MALFORMED_TOOL_CALL",
      message: 'The tool call must put its parameters inside an "arguments" object.',
    };
  }

  return {
    kind: "tool",
    tool: {
      name: parsed.name,
      arguments: parsed.arguments,
    },
  };
}

function isReverseEdit(
  tool: ToolRequest,
  edits: EditIntent[]
): boolean {
  if (tool.name !== "edit_file") {
    return false;
  }

  const { path, oldText, newText } = tool.arguments;

  return edits.some(
    (edit) =>
      edit.path === path &&
      edit.oldText === newText &&
      edit.newText === oldText
  );
}

function isProtectedTool(
  toolName: string
): boolean {
  return PROTECTED_TOOLS.includes(toolName);
}

export function classifyIntent(
  request: string
): AgentIntent {
  const normalized = request
    .toLowerCase()
    .replace(/\b(?:do not|don't|without)\s+(?:change|modify|edit|write|create|delete|remove|fix|refactor|rename|run|execute|install|update)\b/g, "")
    .trim();
  const readOnlyIntent = /^(explain|show|find|what|how|describe|analyze|inspect|read|list|where|tell|understand)\b/;
  const mutationIntent = /\b(change|modify|edit|write|create|delete|remove|fix|refactor|rename|run|execute|install|update|add)\b/;

  if (
    readOnlyIntent.test(normalized) &&
    !mutationIntent.test(normalized)
  ) {
    return "READ_ONLY";
  }

  // "make" and "build" are often nouns in questions, so only count them here.
  if (
    mutationIntent.test(normalized) ||
    (!readOnlyIntent.test(normalized) &&
      /\b(make|build|implement|generate|develop)\b/.test(normalized))
  ) {
    return "MODIFY";
  }

  return "UNKNOWN";
}

function createApprovalRequest(
  tool: ToolRequest
): ApprovalRequest {
  if (tool.name === "run_terminal") {
    return {
      actionId: randomUUID(),
      tool: tool.name,
      actionType: "terminal",
      command: tool.arguments.command,
      description: `Run terminal command: ${tool.arguments.command}`,
      risk: "high",
    };
  }

  const isCreate = tool.name === "write_file";
  const isReplace = isCreate && tool.arguments.replacing === true;
  return {
    actionId: randomUUID(),
    tool: tool.name,
    actionType: isCreate ? "file_write" : "file_edit",
    target: tool.arguments.path,
    description: isReplace
      ? `Replace the whole file ${tool.arguments.path}`
      : isCreate
        ? `Create ${tool.arguments.path}`
        : `Edit ${tool.arguments.path}`,
    risk: isCreate ? "high" : "medium",
  };
}

function truncate(
  text: string,
  limit = MAX_TOOL_OUTPUT_CHARS
): string {
  return text.length > limit
    ? `${text.slice(0, limit)}\n… (truncated ${text.length - limit} chars)`
    : text;
}

/**
 * For large files, show the numbered region around the line that best matches
 * the snippet the model was looking for, instead of only the file's start.
 */
function excerptForSnippet(
  content: string,
  snippet: string,
  limit = MAX_TOOL_OUTPUT_CHARS
): string {
  if (content.length <= limit) return content;

  const lines = content.split("\n");
  const words = [...new Set((snippet.match(/[A-Za-z0-9_]{3,}/g) ?? []).map((word) => word.toLowerCase()))];
  let best = 0;
  let bestScore = 0;
  lines.forEach((line, index) => {
    const lower = line.toLowerCase();
    const score = words.filter((word) => lower.includes(word)).length;
    if (score > bestScore) {
      best = index;
      bestScore = score;
    }
  });
  if (!bestScore) return truncate(content, limit);

  let start = Math.max(0, best - 12);
  let end = Math.min(lines.length, best + 13);
  const numbered = () => lines.slice(start, end).map((line, offset) => `${start + offset + 1}| ${line}`).join("\n");
  while (numbered().length > limit && end - start > 3) {
    start = Math.min(best, start + 2);
    end = Math.max(best + 1, end - 2);
  }
  return `(large file: showing lines ${start + 1}-${end} of ${lines.length}; copy oldText without the "N| " prefixes)\n${truncate(numbered(), limit)}`;
}

function numberLines(
  content: string,
  limit = MAX_TOOL_OUTPUT_CHARS
): string {
  return truncate(
    content.split("\n").map((line, index) => `${index + 1}| ${line}`).join("\n"),
    limit
  );
}

function countOccurrences(
  content: string,
  search: string
): number {
  let count = 0;
  let index = content.indexOf(search);
  while (index !== -1) {
    count++;
    index = content.indexOf(search, index + search.length);
  }
  return count;
}

function errorsOnly(
  diagnostics: CodeDiagnostic[]
): CodeDiagnostic[] {
  return diagnostics.filter((item) => item.severity === "error");
}

function formatDiagnosticList(
  diagnostics: CodeDiagnostic[]
): string {
  return diagnostics
    .slice(0, MAX_REPORTED_DIAGNOSTICS)
    .map((item) => `${item.file}:${item.line}:${item.column} TS${item.code} ${item.message}`)
    .join("\n");
}

/** Numbered source lines around each diagnostic, so the model can fix without re-reading. */
function excerptAround(
  content: string,
  diagnostics: CodeDiagnostic[]
): string {
  const lines = content.split("\n");
  const wanted = new Set<number>();
  for (const item of diagnostics.slice(0, MAX_REPORTED_DIAGNOSTICS)) {
    for (let line = item.line - 3; line <= item.line + 3; line++) {
      if (line >= 1 && line <= lines.length) wanted.add(line);
    }
  }
  return truncate(
    Array.from(wanted)
      .sort((a, b) => a - b)
      .map((line) => `${line}| ${lines[line - 1]}`)
      .join("\n"),
    2000
  );
}

function buildSystemPrompt(
  intent: AgentIntent,
  fileMap: string,
  rules = ""
): string {
  return `You are a local coding agent working inside the current project.

To use a tool, reply with ONLY one JSON object, no markdown:
{"name": "<tool>", "arguments": { ... }}

TOOLS:
read_file {"path"}
list_files {"path"}
search_code {"query"}
find_symbol {"name", "type"?}
find_references {"name"}
get_file_structure {"path"}  (one source file, not a directory)
get_diagnostics {"path"?, "scope"?: "file"|"project"}
get_diff {}
git_status {}
edit_file {"path", "oldText", "newText"}
replace_lines {"path", "startLine", "endLine"?, "text"}  (easiest: replace numbered lines)
write_file {"path", "content"}  (new file, or a full rewrite of a file you have read)
run_terminal {"command"}  (npm/npx/node/tsc/git... only)
done {"summary"}  (call when the request is complete)

Example: {"name": "read_file", "arguments": {"path": "src/index.ts"}}

RULES:
- Read a file before editing it. When the runtime shows numbered lines, prefer replace_lines: give the line numbers and the full replacement text (no "N| " prefixes).
- For edit_file, oldText is a SHORT unique snippet copied exactly from the file; newText replaces just that snippet.
- Keep edits small. Never undo a previous edit.
- Never invent paths or file contents.
- The runtime verifies edits, runs diagnostics and builds the diff for you.
- When finished, call done with a short summary (or reply in plain text).${
    intent === "READ_ONLY"
      ? "\n- Do not change files or run commands for this request. First use read_file or search_code to look at the code, then answer the user's question in plain text."
      : ""
  }${rules ? `\n\nPROJECT CONVENTIONS:\n${rules}` : ""}${fileMap ? `\n\nPROJECT FILES:\n${fileMap}` : ""}`;
}

export async function runAgent(
  userRequest: string,
  options: AgentRunOptions = {}
): Promise<AgentResult> {
  const intent = classifyIntent(userRequest);
  const askModel = options.askModel ?? askModelText;

  const emitEvent = (
    event: AgentEventInput
  ): void => {
    try {
      options.onEvent?.(event);
    } catch {
      // Event listeners must never break the agent.
    }
  };

  emitEvent({
    type: "intent.classified",
    status: intent,
    data: { intent },
  });

  if (
    intent !== "READ_ONLY" &&
    wantsProject(userRequest) &&
    await isEmptyProject().catch(() => false)
  ) {
    return buildProject(userRequest, {
      emitEvent,
      askModel,
      ...(options.checkPage ? { checkPage: options.checkPage } : {}),
    });
  }

  const trackedChanges = new Map<string, TrackedChange>();
  const successfulEdits: EditIntent[] = [];
  const tests: string[] = [];
  const errors: string[] = [];
  const history: ChatMessage[] = [];
  const actionCounts = new Map<string, number>();
  const editRecoveryAttempts = new Map<string, number>();
  const baselineFileErrors = new Map<string, number>();
  const pendingFileErrors = new Map<string, CodeDiagnostic[]>();

  let lastDiagnostics: CodeDiagnostic[] = [];
  let projectBaseline: DiagnosticReport | undefined;
  let projectBaselineTaken = false;
  let correctionCycles = 0;
  let editOperations = 0;
  let toolCallRecoveries = 0;
  let consecutiveFailures = 0;
  let readOnlyViolations = 0;
  let alreadyAppliedEdits = 0;
  let pushedBack = false;
  let expectationPushback = false;
  const blockedActions = new Set<string>();
  let failureStreak = 0;
  let stateVersion = 0;
  const gatheredContext: string[] = [];
  const seenFiles = new Set<string>();

  /*
   * Small models often keep calling tools instead of answering.
   * For runs with no changes, the runtime makes one final tool-free
   * call over the gathered context. Bounded: a single extra call.
   */
  /*
   * The model is looping or out of steps but already made changes.
   * Accept them only if every runtime check passes, and say so plainly.
   */
  const completeVerifiedChanges = async (): Promise<AgentResult | null> => {
    const changed = Array.from(trackedChanges.values()).filter(
      (change) => change.before !== change.after
    );
    if (!changed.length || pendingFileErrors.size) return null;
    const correctionsBefore = correctionCycles;
    const finished = await finish("");
    if (!finished || correctionCycles !== correctionsBefore || !finished.success) {
      return null;
    }
    return {
      ...finished,
      summary: `Changed ${changed.length} file(s); verification and diagnostics passed. The model did not confirm completion, so review the diff.`,
      stopReason: "COMPLETED_BY_RUNTIME",
    };
  };

  const answerFromContext = async (): Promise<AgentResult | null> => {
    if (trackedChanges.size > 0 || intent === "MODIFY") {
      return null;
    }
    try {
      const answer = await askModel([
        {
          role: "system",
          content: "Answer the user's question using only the context below. Reply in plain text. Do not output JSON or tool calls.",
        },
        {
          role: "user",
          content: `PROJECT FILES:\n${fileMap}\n\nCONTEXT:\n${truncate(gatheredContext.slice(-4).join("\n\n") || "(none)", 5000)}\n\nQUESTION: ${userRequest}`,
        },
      ]);
      const parsed = parseModelOutput(answer);
      return parsed.kind === "text"
        ? buildResult(true, truncate(parsed.text, 1000))
        : null;
    } catch {
      return null;
    }
  };

  const buildResult = (
    success: boolean,
    summary: string,
    stopReason?: string
  ): AgentResult => ({
    ...createResult(
      success,
      summary,
      trackedChanges,
      tests,
      errors
    ),
    intent,
    diagnostics: lastDiagnostics,
    ...(stopReason ? { stopReason } : {}),
  });

  const stop = (
    stopReason: string,
    summary: string,
    detail?: string
  ): AgentResult => {
    errors.push(detail ? `${stopReason}: ${detail}` : stopReason);
    return buildResult(false, summary, stopReason);
  };

  /*
   * Giving up with broken code on disk is worse than doing nothing:
   * restore every file whose content the agent changed.
   */
  const rollbackChanges = async (): Promise<string[]> => {
    const restored: string[] = [];
    for (const change of trackedChanges.values()) {
      if (change.before === change.after) continue;
      const result = await executeTool({
        name: "write_file",
        arguments: { path: change.path, content: change.before, overwrite: true },
      });
      if (!result.startsWith("TOOL ERROR:")) {
        restored.push(change.path);
        trackedChanges.set(change.path, { ...change, after: change.before, verified: true });
        emitEvent({
          type: "file.changed",
          path: change.path,
          status: "unchanged",
          data: { reverted: true },
        });
      }
    }
    return restored;
  };

  const stopAndRollback = async (
    stopReason: string,
    summary: string,
    detail?: string
  ): Promise<AgentResult> => {
    const restored = await rollbackChanges();
    return stop(
      stopReason,
      restored.length
        ? `${summary} Reverted ${restored.join(", ")} to the original content.`
        : summary,
      detail
    );
  };

  const tell = (content: string): void => {
    history.push({ role: "user", content });
  };

  const emitToolOutcome = (
    tool: ToolRequest,
    status: "blocked" | "rejected" | "failed" | "completed",
    data: string
  ): void => {
    emitEvent({
      type: "tool.completed",
      tool: tool.name,
      status,
      data,
    });
  };

  const readQuietly = async (
    filePath: string
  ): Promise<string> =>
    await executeTool({
      name: "read_file",
      arguments: { path: filePath },
    });

  const runDiagnostics = async (
    filePath: string | undefined,
    scope: DiagnosticScope
  ): Promise<DiagnosticReport> => {
    emitEvent({
      type: "diagnostics.started",
      ...(filePath ? { path: filePath } : {}),
      data: { scope },
    });

    let report: DiagnosticReport;
    try {
      report = await getDiagnosticReport(filePath, scope);
    } catch (error) {
      report = {
        success: false,
        scope,
        filesChecked: [],
        diagnostics: [],
        errorCount: 0,
        warningCount: 0,
        failure: error instanceof Error ? error.message : "Diagnostics failed.",
      };
    }

    if (!report.failure) {
      lastDiagnostics = report.diagnostics;
    }

    const unsupported = Boolean(report.failure?.startsWith("Unsupported source file"));
    emitEvent({
      type: "diagnostics.completed",
      status: unsupported ? "skipped" : report.success ? "passed" : "found",
      data: {
        scope: report.scope,
        filesChecked: report.filesChecked,
        errorCount: report.errorCount,
        warningCount: report.warningCount,
        diagnostics: report.diagnostics.slice(0, 50),
        failure: report.failure,
      },
    });

    return report;
  };

  /*
   * Diagnostics baselines are taken before the first mutation so that
   * pre-existing errors never count against the agent.
   */
  const ensureBaselines = async (
    filePath: string,
    exists: boolean
  ): Promise<void> => {
    if (!projectBaselineTaken) {
      projectBaselineTaken = true;
      const report = await runDiagnostics(undefined, "project");
      projectBaseline = report.failure ? undefined : report;
    }

    if (baselineFileErrors.has(filePath)) return;

    if (!exists) {
      baselineFileErrors.set(filePath, 0);
      return;
    }

    const normalized = filePath.replace(/^\.\//, "");
    if (projectBaseline?.filesChecked.includes(normalized)) {
      baselineFileErrors.set(
        filePath,
        errorsOnly(projectBaseline.diagnostics).filter(
          (item) => item.file === normalized
        ).length
      );
      return;
    }

    const report = await getDiagnosticReport(filePath, "file").catch(() => undefined);
    baselineFileErrors.set(
      filePath,
      report && !report.failure ? report.errorCount : 0
    );
  };

  const recordCorrection = async (
    newErrors: CodeDiagnostic[]
  ): Promise<AgentResult | null> => {
    correctionCycles++;
    emitEvent({
      type: "correction.started",
      status: "diagnostics_failed",
      data: {
        cycle: correctionCycles,
        errorCount: newErrors.length,
      },
    });

    if (correctionCycles > MAX_CORRECTION_CYCLES) {
      return await stopAndRollback(
        "CORRECTION_BUDGET_EXCEEDED",
        "Agent stopped after reaching the diagnostics correction limit.",
        formatDiagnosticList(newErrors)
      );
    }
    return null;
  };

  /*
   * After a verified mutation: file diagnostics compared to baseline.
   * Returns the message to send to the model, or a terminal result.
   */
  const checkFileAfterChange = async (
    filePath: string,
    content: string
  ): Promise<{ message: string } | { result: AgentResult }> => {
    const report = await runDiagnostics(filePath, "file");

    if (report.failure) {
      pendingFileErrors.delete(filePath);
      return {
        message: report.failure.startsWith("Unsupported source file")
          ? "Diagnostics: not applicable to this file type."
          : formatDiagnostics(report),
      };
    }

    const baseline = baselineFileErrors.get(filePath) ?? 0;
    const fileErrors = errorsOnly(report.diagnostics);

    if (fileErrors.length <= baseline) {
      if (pendingFileErrors.delete(filePath) && correctionCycles > 0) {
        emitEvent({
          type: "correction.completed",
          status: "diagnostics_passed",
          data: { cycle: correctionCycles },
        });
      }
      return { message: formatDiagnostics(report) };
    }

    pendingFileErrors.set(filePath, fileErrors);
    const stopped = await recordCorrection(fileErrors);
    if (stopped) return { result: stopped };

    return {
      message: [
        `DIAGNOSTICS FAILED (correction ${correctionCycles}/${MAX_CORRECTION_CYCLES}): your change introduced errors.`,
        formatDiagnosticList(fileErrors),
        "",
        `CURRENT CODE (${filePath}):`,
        excerptAround(content, fileErrors),
        "",
        "Fix these errors with one targeted edit_file call.",
      ].join("\n"),
    };
  };

  const markChange = (
    filePath: string,
    before: string,
    after: string,
    verified: boolean
  ): void => {
    trackedChanges.set(filePath, {
      path: filePath,
      before: trackedChanges.get(filePath)?.before ?? before,
      after,
      verified,
    });
  };

  const verifyContent = async (
    filePath: string,
    expected: string
  ): Promise<{ passed: boolean; actual: string }> => {
    emitEvent({
      type: "verification.started",
      tool: "verify_file",
      path: filePath,
    });

    const actual = await readQuietly(filePath);
    const passed = !actual.startsWith("TOOL ERROR:") && actual === expected;
    const message = passed
      ? `VERIFICATION PASSED: ${filePath}\nFile content matches the requested change.`
      : `VERIFICATION FAILED: ${filePath}\nFile content does not match the requested change.`;

    emitEvent({
      type: "verification.completed",
      tool: "verify_file",
      path: filePath,
      status: passed ? "passed" : "failed",
      data: message,
    });

    return { passed, actual };
  };

  /*
   * Runtime-owned approval gate. Returns null when execution may proceed.
   */
  const approve = async (
    tool: ToolRequest
  ): Promise<AgentResult | null> => {
    if (!options.requestApproval) {
      const message = `TOOL ERROR: ${tool.name} requires approval, but no approval handler is available.`;
      emitToolOutcome(tool, "blocked", message);
      return stop(
        "APPROVAL_UNAVAILABLE",
        "Agent stopped because a protected action could not be approved.",
        tool.name
      );
    }

    let decision: ApprovalDecision;
    try {
      decision = await options.requestApproval(createApprovalRequest(tool));
    } catch {
      decision = "reject";
    }

    if (decision !== "approve") {
      const message = `TOOL ERROR: User rejected ${tool.name}.`;
      emitToolOutcome(tool, "rejected", message);
      return stop(
        "APPROVAL_REJECTED",
        `Stopped: the user rejected ${tool.name}${tool.arguments.path ? ` on ${tool.arguments.path}` : ""}.`,
        tool.name
      );
    }

    return null;
  };

  const runReadTool = async (
    tool: ToolRequest
  ): Promise<string> => {
    emitEvent({
      type: "tool.started",
      tool: tool.name,
      data: tool.arguments,
    });

    let result: string;
    if (tool.name === "get_diagnostics") {
      const filePath = tool.arguments.path;
      const scope: DiagnosticScope = tool.arguments.scope === "project"
        ? "project"
        : filePath
          ? "file"
          : "project";
      result = formatDiagnostics(await runDiagnostics(filePath, scope));
    } else {
      result = await executeTool(tool);
    }

    emitToolOutcome(
      tool,
      result.startsWith("TOOL ERROR:") ? "failed" : "completed",
      result
    );
    return result;
  };

  type StepOutcome =
    | { message: string; failed: boolean; mutated?: boolean; retryable?: boolean; severe?: boolean }
    | { result: AgentResult };

  const checkEditBudget = (
    filePath: string
  ): AgentResult | null => {
    if (editOperations >= MAX_EDIT_OPERATIONS) {
      return stop(
        "EDIT_BUDGET_EXCEEDED",
        "Agent stopped because the edit operation budget was exceeded.",
        "maximum edit operations reached"
      );
    }
    if (
      !trackedChanges.has(filePath) &&
      trackedChanges.size >= MAX_CHANGED_FILES
    ) {
      return stop(
        "EDIT_BUDGET_EXCEEDED",
        "Agent stopped because the changed-file budget was exceeded.",
        "maximum changed files reached"
      );
    }
    return null;
  };

  const handleEdit = async (
    tool: ToolRequest
  ): Promise<StepOutcome> => {
    const { path: filePath, oldText, newText } = tool.arguments as EditIntent;

    const budget = checkEditBudget(filePath);
    if (budget) return { result: budget };

    const before = await readQuietly(filePath);
    if (before.startsWith("TOOL ERROR:")) {
      emitToolOutcome(tool, "failed", before);
      return {
        failed: true,
        message: `${before}\n${(() => {
          const suggestions = suggestPaths(filePath, projectFiles);
          return suggestions.length
            ? `That path does not exist. Did you mean: ${suggestions.join(", ")}?`
            : "Pick an existing path from PROJECT FILES. Use write_file only for new files.";
        })()}`,
      };
    }

    // Runtime-enforced read-before-edit: ground oldText in real content.
    if (!seenFiles.has(filePath)) {
      seenFiles.add(filePath);
      const message = `Not executed: read ${filePath} first. Its current content is below.`;
      emitToolOutcome(tool, "blocked", message);
      return {
        failed: false,
        retryable: true,
        message: [
          message,
          "",
          `CONTENT OF ${filePath} (numbered; "N| " is not part of the file):`,
          numberLines(before),
          "",
          `Easiest: {"name": "replace_lines", "arguments": {"path": "${filePath}", "startLine": <n>, "endLine": <n>, "text": "<new line(s)>"}}`,
          "Or resend edit_file with a short oldText copied EXACTLY from the content above.",
        ].join("\n"),
      };
    }

    if (/^\s*\d+\|\s/m.test(oldText) || /^\s*\d+\|\s/m.test(newText)) {
      const message = 'TOOL ERROR: oldText/newText must not contain the "N| " line-number prefixes. Use replace_lines with the numbers instead, or copy the raw text.';
      emitToolOutcome(tool, "blocked", message);
      return { failed: true, message };
    }

    if (oldText === newText) {
      const message = `NO-OP EDIT: ${filePath}\noldText and newText are identical. No changes were made.`;
      emitToolOutcome(tool, "failed", message);
      return { failed: true, message };
    }

    if (isReverseEdit(tool, successfulEdits)) {
      const message = "TOOL ERROR: This edit would reverse a previous successful edit. Runtime blocked it.";
      emitToolOutcome(tool, "blocked", message);
      errors.push(message);
      return {
        failed: true,
        message: `${message}\nContinue the original request without undoing earlier changes.`,
      };
    }

    const occurrences = countOccurrences(before, oldText);

    if (occurrences === 0) {
      // Only a distinctive newText counts as "already applied";
      // tiny fragments like "x" match almost any file.
      if (newText.trim().length >= 4 && before.includes(newText)) {
        alreadyAppliedEdits++;
        successfulEdits.push({ path: filePath, oldText, newText });
        if (trackedChanges.has(filePath)) {
          markChange(filePath, before, before, true);
        }
        const message = `EDIT ALREADY APPLIED: ${filePath}\nThe file already contains newText. No changes were made.`;
        emitToolOutcome(tool, "completed", message);
        return {
          failed: false,
          message: `${message}\nContinue with remaining work, or reply with a plain-text summary if done.`,
        };
      }

      const attempts = (editRecoveryAttempts.get(filePath) ?? 0) + 1;
      editRecoveryAttempts.set(filePath, attempts);
      const message = `TOOL ERROR: The specified oldText was not found in ${filePath}.`;
      emitToolOutcome(tool, "failed", message);

      if (attempts > MAX_TOOL_RECOVERY_ATTEMPTS) {
        return {
          result: stop(
            "EDIT_RECOVERY_EXHAUSTED",
            "Agent stopped after failing to recover an edit mismatch.",
            `oldText did not match ${filePath}`
          ),
        };
      }

      return {
        failed: true,
        message: [
          message,
          "",
          `ACTUAL CONTENT OF ${filePath} (numbered; "N| " is not part of the file):`,
          numberLines(before),
          "",
          `Easiest: {"name": "replace_lines", "arguments": {"path": "${filePath}", "startLine": <n>, "endLine": <n>, "text": "<new line(s)>"}}`,
          "Or retry edit_file with oldText copied EXACTLY from the content above. Keep the same intended change.",
        ].join("\n"),
      };
    }

    if (occurrences > 1) {
      const message = `TOOL ERROR: oldText appears ${occurrences} times in ${filePath}. Include more surrounding lines so it is unique.`;
      emitToolOutcome(tool, "failed", message);
      return { failed: true, message };
    }

    // Syntax gate: never write code that does not parse.
    const expected = before.replace(oldText, () => newText);
    const newSyntaxErrors = findSyntaxErrors(filePath, expected);
    if (newSyntaxErrors.length > findSyntaxErrors(filePath, before).length) {
      const message = `TOOL ERROR: that edit would create invalid syntax in ${filePath}, so it was not applied.`;
      emitToolOutcome(tool, "blocked", message);
      return {
        failed: true,
        severe: true,
        message: [
          message,
          ...newSyntaxErrors,
          "",
          "YOU REPLACED:",
          oldText,
          "WITH:",
          newText,
          "",
          "Write valid code: keep backticks for template literals and close every quote. Send a corrected call.",
        ].join("\n"),
      };
    }

    await ensureBaselines(filePath, true);

    const denied = await approve(tool);
    if (denied) return { result: denied };

    editOperations++;
    emitEvent({ type: "tool.started", tool: tool.name, data: tool.arguments });
    const result = await executeTool(tool);
    const failed = !result.startsWith("File edited successfully:");
    emitToolOutcome(tool, failed ? "failed" : "completed", result);

    if (failed) {
      return { failed: true, message: result };
    }

    stateVersion++;
    const { passed, actual } = await verifyContent(filePath, expected);
    markChange(filePath, before, actual.startsWith("TOOL ERROR:") ? before : actual, passed);

    if (!passed) {
      errors.push(`VERIFICATION_FAILED: ${filePath}`);
      return {
        failed: true,
        mutated: true,
        message: `${result}\nVERIFICATION FAILED: the file does not contain the expected result. Read the file and check its actual state. Do not reverse the edit.`,
      };
    }

    successfulEdits.push({ path: filePath, oldText, newText });
    editRecoveryAttempts.delete(filePath);

    const checked = await checkFileAfterChange(filePath, actual);
    if ("result" in checked) return checked;

    return {
      failed: false,
      mutated: true,
      message: `${result}\nVERIFICATION PASSED.\n${truncate(checked.message, 1500)}\nContinue the request, or reply with a plain-text summary if done.`,
    };
  };

  const handleReplaceLines = async (
    tool: ToolRequest
  ): Promise<StepOutcome> => {
    const filePath = String(tool.arguments.path);
    const startLine = Number(tool.arguments.startLine);
    const endLine = tool.arguments.endLine === undefined
      ? startLine
      : Number(tool.arguments.endLine);
    const text = String(tool.arguments.text);

    const budget = checkEditBudget(filePath);
    if (budget) return { result: budget };

    const before = await readQuietly(filePath);
    if (before.startsWith("TOOL ERROR:")) {
      emitToolOutcome(tool, "failed", before);
      return { failed: true, message: `${before}\nPick an existing path from PROJECT FILES.` };
    }

    const lines = before.split("\n");
    if (startLine > lines.length) {
      const message = `TOOL ERROR: ${filePath} has only ${lines.length} lines, so line ${startLine} does not exist.`;
      emitToolOutcome(tool, "failed", message);
      return {
        failed: true,
        message: `${message}\n\nCURRENT CONTENT:\n${numberLines(before)}`,
      };
    }

    const removed = lines.slice(startLine - 1, endLine).join("\n");
    // Small models drop indentation; keep the original line's indent.
    const originalIndent = /^\s*/.exec(lines[startLine - 1] ?? "")![0];
    const replacement = originalIndent && !/^\s/.test(text)
      ? text.split("\n").map((line, index) => (index === 0 || line.trim() ? `${index === 0 ? originalIndent : originalIndent}${line}` : line)).join("\n")
      : text;
    const expected = [
      ...lines.slice(0, startLine - 1),
      ...replacement.split("\n"),
      ...lines.slice(endLine),
    ].join("\n");

    if (expected === before) {
      const message = `NO-OP EDIT: ${filePath}\nThose lines already contain exactly that text.`;
      emitToolOutcome(tool, "failed", message);
      return { failed: true, message };
    }

    const droppedExports = exportedNames(before).filter(
      (name) => !exportedNames(expected).includes(name)
    );
    if (droppedExports.length) {
      const message = `TOOL ERROR: that replacement would remove export(s): ${droppedExports.join(", ")}. Not applied.`;
      emitToolOutcome(tool, "blocked", message);
      return { failed: true, message };
    }

    const syntaxErrors = findSyntaxErrors(filePath, expected);
    if (syntaxErrors.length > findSyntaxErrors(filePath, before).length) {
      const message = `TOOL ERROR: that replacement would create invalid syntax in ${filePath}, so it was not applied.`;
      emitToolOutcome(tool, "blocked", message);
      return {
        failed: true,
        severe: true,
        message: [
          message,
          ...syntaxErrors,
          "",
          `THE LINE(S) YOU ARE REPLACING (${startLine}-${endLine}):`,
          removed,
          "",
          "YOUR TEXT WAS:",
          text,
          "",
          "Write the complete replacement line(s) as valid code. Keep backticks for template literals and close every quote.",
        ].join("\n"),
      };
    }

    await ensureBaselines(filePath, true);

    const denied = await approve({
      name: "edit_file",
      arguments: { path: filePath, oldText: removed, newText: text },
    });
    if (denied) return { result: denied };

    editOperations++;
    emitEvent({ type: "tool.started", tool: tool.name, data: tool.arguments });
    const result = await executeTool({
      name: "write_file",
      arguments: { path: filePath, content: expected, overwrite: true },
    });
    const failed = !/^File (created|replaced) successfully:/.test(result);
    emitToolOutcome(tool, failed ? "failed" : "completed", result);
    if (failed) return { failed: true, message: result };

    stateVersion++;
    seenFiles.add(filePath);
    const { passed, actual } = await verifyContent(filePath, expected);
    markChange(filePath, before, actual.startsWith("TOOL ERROR:") ? before : actual, passed);

    if (!passed) {
      errors.push(`VERIFICATION_FAILED: ${filePath}`);
      return { failed: true, mutated: true, message: `Replaced lines ${startLine}-${endLine}, but VERIFICATION FAILED.` };
    }

    successfulEdits.push({ path: filePath, oldText: removed, newText: text });
    const checked = await checkFileAfterChange(filePath, actual);
    if ("result" in checked) return checked;

    return {
      failed: false,
      mutated: true,
      message: `Replaced lines ${startLine}-${endLine} of ${filePath}.\nVERIFICATION PASSED.\n${truncate(checked.message, 1200)}\nContinue, or call done when finished.`,
    };
  };

  const handleWrite = async (
    tool: ToolRequest
  ): Promise<StepOutcome> => {
    const { path: filePath, content } = tool.arguments as { path: string; content: string };

    const budget = checkEditBudget(filePath);
    if (budget) return { result: budget };

    try {
      resolveProjectPath(filePath);
    } catch (error) {
      const message = `TOOL ERROR: ${error instanceof Error ? error.message : "Invalid path."}`;
      emitToolOutcome(tool, "blocked", message);
      return { failed: true, message };
    }

    const existing = await readQuietly(filePath);
    const replacing = !existing.startsWith("TOOL ERROR:");
    const before = replacing ? existing : "";

    if (replacing) {
      // A rewrite is only allowed once the model has actually read the file.
      if (!seenFiles.has(filePath)) {
        seenFiles.add(filePath);
        const message = `Not executed: ${filePath} already exists. Its current content is below.`;
        emitToolOutcome(tool, "blocked", message);
        return {
          failed: false,
          retryable: true,
          message: [
            message,
            "",
            `CONTENT OF ${filePath}:`,
            truncate(existing),
            "",
            "Prefer edit_file for a small change. Only resend write_file if you include the COMPLETE new file content, keeping every existing export.",
          ].join("\n"),
        };
      }

      const dropped = exportedNames(existing).filter(
        (name) => !exportedNames(content).includes(name)
      );
      if (dropped.length) {
        const message = `TOOL ERROR: that rewrite of ${filePath} drops existing export(s): ${dropped.join(", ")}. Not applied.`;
        emitToolOutcome(tool, "blocked", message);
        return {
          failed: true,
          message: `${message}\nResend the full file keeping those exports, or use edit_file instead.`,
        };
      }
    }

    const syntaxErrors = findSyntaxErrors(filePath, content);
    if (syntaxErrors.length > findSyntaxErrors(filePath, before).length) {
      const message = `TOOL ERROR: that content has invalid syntax, so ${filePath} was not written.`;
      emitToolOutcome(tool, "blocked", message);
      return { failed: true, message: [message, ...syntaxErrors].join("\n") };
    }

    await ensureBaselines(filePath, replacing);

    const denied = await approve(replacing
      ? { ...tool, arguments: { ...tool.arguments, replacing: true } }
      : tool);
    if (denied) return { result: denied };

    editOperations++;
    emitEvent({ type: "tool.started", tool: tool.name, data: { path: filePath } });
    const result = await executeTool({
      name: "write_file",
      arguments: { path: filePath, content, ...(replacing ? { overwrite: true } : {}) },
    });
    const failed = !/^File (created|replaced) successfully:/.test(result);
    emitToolOutcome(tool, failed ? "failed" : "completed", result);

    if (failed) {
      return { failed: true, message: result };
    }

    stateVersion++;
    const { passed, actual } = await verifyContent(filePath, content);
    markChange(filePath, before, actual.startsWith("TOOL ERROR:") ? before : actual, passed);

    if (!passed) {
      errors.push(`VERIFICATION_FAILED: ${filePath}`);
      return { failed: true, mutated: true, message: `${result}\nVERIFICATION FAILED.` };
    }

    const checked = await checkFileAfterChange(filePath, actual);
    if ("result" in checked) return checked;

    return {
      failed: false,
      mutated: true,
      message: `${result}\nVERIFICATION PASSED.\n${truncate(checked.message, 1500)}\nContinue the request, or reply with a plain-text summary if done.`,
    };
  };

  const handleTerminal = async (
    tool: ToolRequest
  ): Promise<StepOutcome> => {
    const command = String(tool.arguments.command).trim();
    const policyError = checkTerminalCommand(command);

    if (policyError) {
      const message = `TOOL ERROR: ${policyError}`;
      emitToolOutcome(tool, "blocked", message);
      errors.push(`TERMINAL_BLOCKED: ${command}`);
      return { failed: true, message: `${message}\nDo not retry this command.` };
    }

    const denied = await approve(tool);
    if (denied) return { result: denied };

    emitEvent({ type: "tool.started", tool: tool.name, data: tool.arguments });
    emitEvent({ type: "terminal.started", tool: tool.name, data: { command } });

    const result = await executeTool(tool);
    const failed =
      result.startsWith("TOOL ERROR:") ||
      !/^EXIT CODE: 0$/m.test(result);

    emitToolOutcome(tool, failed ? "failed" : "completed", result);
    emitEvent({
      type: "terminal.completed",
      tool: tool.name,
      status: failed ? "failed" : "completed",
      data: result,
    });

    tests.push(`${command}: ${failed ? "failed" : "passed"}`);

    return {
      failed: false,
      message: truncate(result),
    };
  };

  /*
   * The model saying "done" is not success. The runtime checks that every
   * change is verified and that diagnostics are no worse than the baseline.
   * Returns null when the model must keep correcting.
   */
  const finish = async (
    text: string
  ): Promise<AgentResult | null> => {
    const summary = truncate(text, 1000);
    const changed = Array.from(trackedChanges.values()).filter(
      (change) => change.before !== change.after
    );

    if (!changed.length) {
      if (
        intent === "MODIFY" &&
        successfulEdits.length === 0 &&
        alreadyAppliedEdits === 0 &&
        !tests.some((test) => test.endsWith(": passed"))
      ) {
        if (!pushedBack) {
          pushedBack = true;
          tell([
            "NOT DONE: no file has been changed yet. Nothing counts as done until an edit is applied.",
            "Make the change now with ONE edit_file call (or write_file for a new file).",
            "oldText must be copied exactly from the file shown above.",
          ].join("\n"));
          return null;
        }
        return stop(
          "NO_CHANGES_MADE",
          summary || "The agent finished without making the requested change.",
          "the model finished without a verified change"
        );
      }

      // A question answered with "Done" is not an answer.
      if (
        intent !== "MODIFY" &&
        /^(done|ok|okay|finished|completed?|task (is )?(done|complete[d]?))?[.!]?$/i.test(summary.trim())
      ) {
        const answered = await answerFromContext();
        if (answered) return answered;
      }
      return buildResult(true, summary || "Done.");
    }

    const unverified = changed.filter((change) => !change.verified);
    if (unverified.length) {
      return stop(
        "VERIFICATION_FAILED",
        "Some changes could not be verified.",
        unverified.map((change) => change.path).join(", ")
      );
    }

    const newErrors: CodeDiagnostic[] = [
      ...Array.from(pendingFileErrors.values()).flat(),
    ];

    if (projectBaseline) {
      const report = await runDiagnostics(undefined, "project");
      if (!report.failure && report.errorCount > projectBaseline.errorCount) {
        const known = new Set(
          errorsOnly(projectBaseline.diagnostics).map(
            (item) => `${item.file}:${item.code}:${item.message}`
          )
        );
        for (const item of errorsOnly(report.diagnostics)) {
          if (
            !known.has(`${item.file}:${item.code}:${item.message}`) &&
            !newErrors.some((existing) => existing.file === item.file && existing.line === item.line)
          ) {
            newErrors.push(item);
          }
        }
      }
    }

    // Did the change actually contain what the request asked for?
    const { expect, forbid } = requestExpectations(userRequest);
    const changedText = changed.map((change) => change.after).join("\n");
    const missing = expect.filter((value) => !changedText.includes(value));
    const remaining = forbid.filter((value) => changedText.includes(value));
    const namedFiles = projectFiles.filter((file) => userRequest.includes(file));
    const wrongFile = namedFiles.length &&
      !changed.some((change) => namedFiles.includes(change.path))
      ? namedFiles[0]!
      : "";

    if (missing.length || remaining.length || wrongFile) {
      if (expectationPushback) {
        return stop(
          "REQUEST_NOT_SATISFIED",
          `The change does not match the request${wrongFile ? ` (${wrongFile} was not changed)` : missing.length ? ` (missing: ${missing.join(", ")})` : ""}. Review the diff.`,
          [...(wrongFile ? [`${wrongFile} unchanged`] : []), ...missing.map((value) => `missing ${value}`), ...remaining.map((value) => `still present ${value}`)].join("; ")
        );
      }
      expectationPushback = true;
      tell([
        "NOT DONE: the change does not match the request.",
        ...(wrongFile ? [`The request is about ${wrongFile}, but that file was not changed.`] : []),
        ...(missing.length ? [`The file must contain: ${missing.join(", ")}`] : []),
        ...(remaining.length ? [`The file must no longer contain: ${remaining.join(", ")}`] : []),
        `REQUEST: ${truncate(userRequest, 300)}`,
        "Apply the correct edit_file call now.",
      ].join("\n"));
      return null;
    }

    if (!newErrors.length) {
      // The runtime states what was verified; the model's note is kept
      // only when it is a short summary rather than echoed tool output.
      const verifiedSummary = `Changed ${changed.map((change) => change.path).join(", ")}. Verified; no new diagnostics errors.`;
      const modelNote = summary && summary.length <= 300 &&
        !/VERIFICATION|Diagnostics for|File edited successfully|File created successfully/i.test(summary)
        ? `\n\n${summary}`
        : "";
      return buildResult(true, `${verifiedSummary}${modelNote}`);
    }

    const stopped = await recordCorrection(newErrors);
    if (stopped) return stopped;

    const firstFile = newErrors[0]!.file;
    const current = await readQuietly(firstFile);
    tell([
      `NOT DONE: diagnostics show errors introduced by your changes (correction ${correctionCycles}/${MAX_CORRECTION_CYCLES}).`,
      formatDiagnosticList(newErrors),
      ...(current.startsWith("TOOL ERROR:")
        ? []
        : ["", `CURRENT CODE (${firstFile}):`, excerptAround(current, newErrors.filter((item) => item.file === firstFile))]),
      "",
      "Fix them with edit_file.",
    ].join("\n"));
    return null;
  };

  const { fileMap, rules, files: projectFiles } = await getProjectContext();
  // Retrieval may use earlier *user* turns ("change it"), never model answers.
  const previousUserTurns = (options.conversation ?? "")
    .split("\n")
    .filter((line) => line.startsWith("User:"))
    .map((line) => line.slice(5))
    .join(" ");
  const retrievalText = `${userRequest} ${previousUserTurns}`.trim();
  const relevantFiles = await findRelevantFiles(retrievalText, projectFiles).catch(() => []);
  let relevantContext = "";
  if (relevantFiles.length) {
    const [topFile] = relevantFiles;
    const topContent = await readQuietly(topFile!);
    relevantContext = `\n\nLIKELY RELEVANT FILES (found by the runtime): ${relevantFiles.join(", ")}`;
    if (!topContent.startsWith("TOOL ERROR:")) {
      seenFiles.add(topFile!);
      // Files over the budget show the region the request is about, not only the start
      // (cutting at the start hid later functions, and the model then said they did not exist).
      const excerpt = topContent.length > TOP_FILE_CHARS
        ? excerptForSnippet(topContent, retrievalText, TOP_FILE_CHARS)
        : "";
      const shownTop = excerpt.startsWith("(large file:") ? excerpt : numberLines(topContent, TOP_FILE_CHARS);
      relevantContext += `\n\nCONTENT OF ${topFile} (numbered; the "N| " prefixes are not part of the file):\n${shownTop}`;

      // Theme requests: point at the design tokens, not arbitrary rules.
      const tokens = topFile!.endsWith(".css") && /\b(theme|colou?rs?|palette|accent)\b/i.test(retrievalText)
        ? topContent.match(/--[\w-]+\s*:\s*#[0-9a-f]{3,8}/gi)
        : null;
      if (tokens?.length) {
        relevantContext += `\n\nTHEME: colours are CSS variables in :root: ${tokens.slice(0, 12).join("; ")}. To change the theme, edit_file these variables (e.g. oldText "${tokens[0]}"), not individual rules.`;
      }
    }
  }
  /*
   * Lines from other files distract a small model mid-edit (it copies
   * fragments into newText), so they are only added when the file content
   * itself was not included, or for read-only questions.
   */
  const shownFile = relevantFiles[0] && seenFiles.has(relevantFiles[0]) ? relevantFiles[0] : undefined;
  const rankedLines = await findRankedLines(retrievalText, projectFiles).catch(() => []);
  const matchingLines = shownFile && intent !== "READ_ONLY"
    ? rankedLines.filter((line) => line.startsWith(`${shownFile}:`)).slice(0, 3)
    : rankedLines.slice(0, 6);
  if (matchingLines.length) {
    relevantContext += `\n\nMATCHING LINES (path:line: text; long lines shortened with …, read the file for exact text):\n${matchingLines.join("\n")}`;
    gatheredContext.push(`matching lines:\n${matchingLines.join("\n")}`);
  }
  const systemMessage: ChatMessage = {
    role: "system",
    content: buildSystemPrompt(intent, fileMap, rules),
  };
  const requestMessage: ChatMessage = {
    role: "user",
    content: `${options.conversation ? `PREVIOUS CONVERSATION (for reference only):\n${truncate(options.conversation, 800)}\n\nCURRENT REQUEST:\n` : ""}${userRequest}${relevantContext}`,
  };

  try {
    for (let step = 0; step < MAX_STEPS; step++) {
      let content: string;
      try {
        content = await askModel(
          [
            systemMessage,
            requestMessage,
            ...history.slice(-MAX_HISTORY_MESSAGES),
          ],
          // Temperature 0 repeats the same mistake forever; nudge after failures.
          { temperature: failureStreak ? Math.min(0.9, 0.3 + failureStreak * 0.3) : 0 }
        );
      } catch (error) {
        const code = error instanceof ModelError ? error.code : "MODEL_ERROR";
        const message = error instanceof Error ? error.message : "Model call failed.";
        return stop(code, `Agent stopped: ${message}`, message);
      }

      history.push({ role: "assistant", content });
      const parsed = parseModelOutput(content);

      if (parsed.kind === "text") {
        const finished = await finish(parsed.text);
        if (finished) return finished;
        continue;
      }

      const invalid =
        parsed.kind === "invalid"
          ? { code: parsed.code, message: parsed.message }
          : (() => {
              const problem = validateToolRequest(parsed.tool);
              return problem
                ? {
                    code: problem.startsWith("UNKNOWN_TOOL") ? "UNKNOWN_TOOL" : "TOOL_ARGUMENT_ERROR",
                    message: problem,
                  }
                : null;
            })();

      if (invalid) {
        toolCallRecoveries++;
        failureStreak++;
        if (parsed.kind === "tool") {
          emitToolOutcome(parsed.tool, "failed", invalid.message);
        }
        if (toolCallRecoveries > MAX_TOOL_RECOVERY_ATTEMPTS) {
          return stop(
            invalid.code,
            "Agent stopped after repeated invalid tool calls from the model.",
            invalid.message.split("\n").join(" ")
          );
        }
        const rewroteFile = /"name"\s*:\s*"write_file"/.test(content);
        const tooLong = content.length > 1500;
        tell([
          `INVALID TOOL CALL (${invalid.code}): ${invalid.message}`,
          ...(rewroteFile || tooLong
            ? ["Your reply was too long and got cut off. Do NOT rewrite whole files. Use edit_file with a short oldText snippet (e.g. one CSS variable or one line) and its replacement."]
            : []),
          'Reply with ONE JSON object like {"name": "read_file", "arguments": {"path": "src/index.ts"}}, or plain text if you are done.',
        ].join("\n"));
        continue;
      }

      toolCallRecoveries = 0;
      const tool = (parsed as { kind: "tool"; tool: ToolRequest }).tool;

      if (tool.name === "done") {
        const finished = await finish(
          typeof tool.arguments.summary === "string" ? tool.arguments.summary : ""
        );
        if (finished) return finished;
        continue;
      }

      // Read-only guarantee, enforced by the runtime.
      if (isProtectedTool(tool.name) && intent === "READ_ONLY") {
        readOnlyViolations++;
        const message = "TOOL ERROR: This is a read-only request. Modifications and terminal commands are blocked.";
        emitToolOutcome(tool, "blocked", message);
        if (readOnlyViolations > MAX_TOOL_RECOVERY_ATTEMPTS) {
          return stop(
            "READ_ONLY_VIOLATION",
            "Agent stopped: the model kept attempting changes during a read-only request.",
            tool.name
          );
        }
        tell(`${message}\nAnswer the question in plain text using read-only tools only.`);
        continue;
      }

      const actionKey = `${stateVersion}:${JSON.stringify(tool)}`;
      const actionCount = (actionCounts.get(actionKey) ?? 0) + 1;
      actionCounts.set(actionKey, actionCount);

      if (actionCount > 1) {
        // A call blocked before execution gets one extra try: the runtime
        // gave new information (syntax errors, file content) in between.
        const limit = blockedActions.has(actionKey)
          ? MAX_REPEATED_ACTIONS + 1
          : MAX_REPEATED_ACTIONS;
        if (actionCount > limit) {
          const completed = await completeVerifiedChanges();
          if (completed) return completed;
          const answered = await answerFromContext();
          if (answered) return answered;
          return pendingFileErrors.size
            ? await stopAndRollback(
                "AGENT_LOOP_DETECTED",
                "Agent stopped after detecting a repeated tool loop.",
                tool.name
              )
            : stop(
                "AGENT_LOOP_DETECTED",
                "Agent stopped after detecting a repeated tool loop.",
                tool.name
              );
        }
        failureStreak += 2;
        const target = relevantFiles[0];
        const current = target ? await readQuietly(target) : "TOOL ERROR:";
        tell([
          `STOP: you already ran exactly this ${tool.name} call and its result is above. Repeating it cannot help.`,
          ...(current.startsWith("TOOL ERROR:") || !target
            ? []
            : [
                "",
                `CURRENT CONTENT OF ${target}:`,
                excerptForSnippet(current, userRequest, 1500),
                "",
                `Now send exactly one call in this shape:`,
                `{"name": "edit_file", "arguments": {"path": "${target}", "oldText": "<exact text from above>", "newText": "<replacement>"}}`,
              ]),
          "",
          `REQUEST: ${truncate(userRequest, 300)}`,
          "If the work is already complete, reply in plain text instead.",
        ].join("\n"));
        continue;
      }

      let outcome: StepOutcome;
      if (tool.name === "edit_file") {
        outcome = await handleEdit(tool);
      } else if (tool.name === "replace_lines") {
        outcome = await handleReplaceLines(tool);
      } else if (tool.name === "write_file") {
        outcome = await handleWrite(tool);
      } else if (tool.name === "run_terminal") {
        outcome = await handleTerminal(tool);
      } else {
        let result = await runReadTool(tool);
        if (/^(No symbols found|No references found)|No matches found for:/.test(result.trim())) {
          result += `\n\nNothing matches, so it does not exist yet. If the request is to ADD it, open the target file with read_file and use edit_file. Do not search again.`;
        }
        if (result.startsWith("TOOL ERROR:") && typeof tool.arguments.path === "string" && /ENOENT|no such file/i.test(result)) {
          const suggestions = suggestPaths(tool.arguments.path, projectFiles);
          result += suggestions.length
            ? `\nThat path does not exist. Did you mean: ${suggestions.join(", ")}?`
            : `\nThat path does not exist yet. To create it, call write_file with the complete content. Otherwise pick a path from PROJECT FILES.`;
        }
        if (tool.name === "get_file_structure" && result.startsWith("TOOL ERROR: Unsupported source language")) {
          result += "\nget_file_structure only works on one source file (e.g. src/index.ts). Use list_files for directories, or the PROJECT FILES list.";
        }
        if (!result.startsWith("TOOL ERROR:")) {
          if (tool.name === "read_file") seenFiles.add(tool.arguments.path);
          gatheredContext.push(`${tool.name} ${JSON.stringify(tool.arguments)}:\n${truncate(result, 1500)}`);
        }
        outcome = {
          failed: result.startsWith("TOOL ERROR:"),
          message: `TOOL RESULT (${tool.name}):\n${tool.name === "read_file" && !result.startsWith("TOOL ERROR:") ? excerptForSnippet(result, retrievalText) : truncate(result)}\n\nIf this is enough, answer the request now in plain text (no JSON). Otherwise make one different tool call.`,
        };
      }

      if ("result" in outcome) {
        return outcome.result;
      }

      if (outcome.retryable) {
        // Not executed; the same call is allowed again.
        actionCounts.delete(actionKey);
      }

      if (outcome.failed && !outcome.mutated) blockedActions.add(actionKey);
      consecutiveFailures = outcome.failed ? consecutiveFailures + 1 : 0;
      failureStreak = outcome.failed ? failureStreak + (outcome.severe ? 2 : 1) : 0;
      if (consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) {
        const detail = outcome.message.split("\n")[0]!;
        return pendingFileErrors.size
          ? await stopAndRollback("REPEATED_FAILURE", "Agent stopped after repeated failed actions.", detail)
          : stop("REPEATED_FAILURE", "Agent stopped after repeated failed actions.", detail);
      }

      tell(outcome.message);
    }

    const completed = await completeVerifiedChanges();
    if (completed) return completed;
    const answered = await answerFromContext();
    if (answered) return answered;

    return stop(
      "MAX_STEPS_REACHED",
      "Agent stopped after reaching the maximum number of steps."
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return stop("AGENT_ERROR", `Agent stopped on an internal error: ${message}`, message);
  }
}

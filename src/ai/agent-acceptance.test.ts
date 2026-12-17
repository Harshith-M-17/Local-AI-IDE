import assert from "node:assert/strict";
import {
  mkdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { runAgent, type AgentRunOptions } from "./agent.js";
import { ModelError } from "./model.js";
import type {
  AgentEventInput,
  ApprovalRequest,
} from "../events/agent-events.js";

const dir = "src/__agent_fixture__";
const fileA = `${dir}/a.ts`;
const fileB = `${dir}/b.ts`;
const originalA = "export const greeting = 'hello';\n";
const originalB = "export function double(n: number): number {\n  return n * 2;\n}\n";

const call = (name: string, args: Record<string, unknown>) =>
  JSON.stringify({ name, arguments: args });

async function reset(): Promise<void> {
  await rm(dir, { recursive: true, force: true });
  await mkdir(dir, { recursive: true });
  await writeFile(fileA, originalA, "utf8");
  await writeFile(fileB, originalB, "utf8");
}

type Harness = {
  approvals: ApprovalRequest[];
  events: AgentEventInput[];
  options: AgentRunOptions;
};

/** Scripted model: returns each response in turn, then "Done." forever. */
function harness(
  responses: string[],
  decision: "approve" | "reject" = "approve"
): Harness {
  const approvals: ApprovalRequest[] = [];
  const events: AgentEventInput[] = [];
  let index = 0;
  return {
    approvals,
    events,
    options: {
      askModel: async () => responses[index++] ?? "Done.",
      requestApproval: async (request) => {
        approvals.push(request);
        return decision;
      },
      onEvent: (event) => events.push(event),
    },
  };
}

const read = (file: string) => readFile(file, "utf8");
const results: string[] = [];

async function scenario(name: string, body: () => Promise<void>): Promise<void> {
  await reset();
  await body();
  results.push(name);
}

try {
  await scenario("1. read-only request cannot mutate", async () => {
    const h = harness([
      call("read_file", { path: fileA }),
      call("edit_file", { path: fileA, oldText: "hello", newText: "bye" }),
      "greeting is exported as 'hello'.",
    ]);
    const result = await runAgent(`Explain what ${fileA} exports.`, h.options);
    assert.equal(result.intent, "READ_ONLY");
    assert.equal(result.success, true);
    assert.equal(h.approvals.length, 0);
    assert.equal(await read(fileA), originalA);
    assert.ok(h.events.some((event) => event.status === "blocked"));

    const stubborn = harness([
      call("write_file", { path: `${dir}/x.ts`, content: "x" }),
      call("run_terminal", { command: "node --version" }),
      call("edit_file", { path: fileA, oldText: "hello", newText: "bye" }),
    ]);
    const stopped = await runAgent(`Explain ${fileA}.`, stubborn.options);
    assert.equal(stopped.success, false);
    assert.equal(stopped.stopReason, "READ_ONLY_VIOLATION");
    assert.equal(stubborn.approvals.length, 0);
    assert.equal(await read(fileA), originalA);
  });

  await scenario("2. simple file edit is verified with a diff", async () => {
    const h = harness([
      call("read_file", { path: fileA }),
      call("edit_file", { path: fileA, oldText: "'hello'", newText: "'hello world'" }),
      "Updated greeting.",
    ]);
    const result = await runAgent(`Change greeting in ${fileA} to 'hello world'.`, h.options);
    assert.equal(result.success, true, result.errors.join("\n"));
    assert.equal(h.approvals.length, 1);
    assert.equal(await read(fileA), "export const greeting = 'hello world';\n");
    const change = result.filesChanged.find((file) => file.path === fileA);
    assert.equal(change?.status, "modified");
    assert.equal(change?.verified, true);
    assert.match(change?.diff ?? "", /hello world/);
  });

  await scenario("3. malformed output is recovered, then bounded", async () => {
    const recovered = harness([
      call("read_file", { path: fileA }),
      '{"name": "edit_file", "arguments": {"path": ',
      call("edit_file", { path: fileA, oldText: "'hello'", newText: "'hi'" }),
      "Done.",
    ]);
    const ok = await runAgent(`Change greeting in ${fileA} to 'hi'.`, recovered.options);
    assert.equal(ok.success, true, ok.errors.join("\n"));

    await reset();
    const broken = harness(["{not json", "{still: bad}", '{"name": "read_file"}', "{oops"]);
    const failed = await runAgent(`Change greeting in ${fileA}.`, broken.options);
    assert.equal(failed.success, false);
    assert.equal(failed.stopReason, "MALFORMED_TOOL_CALL");
    assert.equal(broken.approvals.length, 0);
    assert.equal(await read(fileA), originalA);
  });

  await scenario("4. already-applied and reverse edits", async () => {
    await writeFile(fileA, "export const greeting = 'hi';\n", "utf8");
    const applied = harness([
      call("read_file", { path: fileA }),
      call("edit_file", { path: fileA, oldText: "'hello'", newText: "'hi'" }),
      "Already done.",
    ]);
    const done = await runAgent(`Change greeting in ${fileA} to 'hi'.`, applied.options);
    assert.equal(done.success, true, done.errors.join("\n"));
    assert.equal(applied.approvals.length, 0);

    await reset();
    const reverse = harness([
      call("read_file", { path: fileA }),
      call("edit_file", { path: fileA, oldText: "'hello'", newText: "'hi'" }),
      call("edit_file", { path: fileA, oldText: "'hi'", newText: "'hello'" }),
      "Done.",
    ]);
    const result = await runAgent(`Change greeting in ${fileA} to 'hi'.`, reverse.options);
    assert.equal(result.success, true, result.errors.join("\n"));
    assert.equal(reverse.approvals.length, 1);
    assert.equal(await read(fileA), "export const greeting = 'hi';\n");
    assert.ok(result.errors.some((error) => /reverse/.test(error)));
  });

  await scenario("5. diagnostics failure is repaired; unrepaired is not success", async () => {
    const repaired = harness([
      call("read_file", { path: fileB }),
      call("edit_file", { path: fileB, oldText: "return n * 2;", newText: "return 'two';" }),
      call("edit_file", { path: fileB, oldText: "return 'two';", newText: "return n + n;" }),
      "Fixed.",
    ]);
    const ok = await runAgent(`Modify double in ${fileB}.`, repaired.options);
    assert.equal(ok.success, true, ok.errors.join("\n"));
    assert.ok(repaired.events.some((event) => event.type === "correction.started"));
    assert.ok(repaired.events.some((event) => event.type === "correction.completed"));
    assert.match(await read(fileB), /return n \+ n;/);

    await reset();
    const unrepaired = harness([
      call("read_file", { path: fileB }),
      call("edit_file", { path: fileB, oldText: "return n * 2;", newText: "return 'two';" }),
      "Done.", "Done.", "Done.", "Done.",
    ]);
    const failed = await runAgent(`Modify double in ${fileB}.`, unrepaired.options);
    assert.equal(failed.success, false);
    assert.equal(failed.stopReason, "CORRECTION_BUDGET_EXCEEDED");
  });

  await scenario("6. repeated actions stop as a loop", async () => {
    const h = harness([
      call("read_file", { path: fileA }),
      call("read_file", { path: fileA }),
      call("read_file", { path: fileA }),
    ]);
    const result = await runAgent(`Change greeting in ${fileA}.`, h.options);
    assert.equal(result.stopReason, "AGENT_LOOP_DETECTED");

    const failing = harness([
      call("read_file", { path: fileA }),
      call("edit_file", { path: fileA, oldText: "nope1", newText: "x" }),
      call("edit_file", { path: fileA, oldText: "nope2", newText: "x" }),
      call("edit_file", { path: fileA, oldText: "nope3", newText: "x" }),
    ]);
    const exhausted = await runAgent(`Change greeting in ${fileA}.`, failing.options);
    assert.equal(exhausted.stopReason, "EDIT_RECOVERY_EXHAUSTED");
    assert.equal(failing.approvals.length, 0);
  });

  await scenario("7. terminal command requires approval", async () => {
    const h = harness([call("run_terminal", { command: "node --version" }), "Node works."]);
    const result = await runAgent("Run node --version.", h.options);
    assert.equal(result.success, true, result.errors.join("\n"));
    assert.equal(h.approvals[0]?.actionType, "terminal");
    assert.deepEqual(result.tests, ["node --version: passed"]);
  });

  await scenario("8. dangerous terminal commands are blocked before approval", async () => {
    const h = harness([
      call("run_terminal", { command: "rm -rf /" }),
      call("run_terminal", { command: "sudo ls" }),
      call("run_terminal", { command: "node -e \"process.exit(0)\"" }),
      "Could not run.",
    ]);
    const result = await runAgent("Run cleanup.", h.options);
    assert.equal(h.approvals.length, 0);
    assert.ok(result.errors.filter((error) => error.startsWith("TERMINAL_BLOCKED")).length === 3);
  });

  await scenario("9. multi-file change including a new file", async () => {
    const h = harness([
      call("read_file", { path: fileA }),
      call("edit_file", { path: fileA, oldText: "'hello'", newText: "'hey'" }),
      call("read_file", { path: fileB }),
      call("edit_file", { path: fileB, oldText: "n * 2", newText: "n * 3" }),
      call("write_file", { path: `${dir}/nested/c.ts`, content: "export const c = 1;\n" }),
      "Changed three files.",
    ]);
    const result = await runAgent(`Update ${fileA} and ${fileB} and add c.ts.`, h.options);
    assert.equal(result.success, true, result.errors.join("\n"));
    assert.equal(result.filesChanged.filter((file) => file.status === "modified" && file.verified).length, 3);
    assert.equal(h.approvals.length, 3);
  });

  await scenario("10/11. Ollama unavailable and model timeout", async () => {
    const unavailable = await runAgent("Explain the project.", {
      askModel: () => Promise.reject(new ModelError("MODEL_UNAVAILABLE", "Ollama is not reachable.")),
    });
    assert.equal(unavailable.success, false);
    assert.equal(unavailable.stopReason, "MODEL_UNAVAILABLE");

    const timeout = await runAgent("Explain the project.", {
      askModel: () => Promise.reject(new ModelError("MODEL_TIMEOUT", "Timed out.")),
    });
    assert.equal(timeout.stopReason, "MODEL_TIMEOUT");

    const crash = await runAgent("Explain the project.", {
      askModel: () => Promise.reject(new Error("boom")),
    });
    assert.equal(crash.stopReason, "MODEL_ERROR");

    // Real Ollama client; the npm script points OLLAMA_URL at a closed port.
    if (process.env.OLLAMA_URL === "http://127.0.0.1:9") {
      const real = await runAgent("Explain the project.");
      assert.equal(real.success, false);
      assert.equal(real.stopReason, "MODEL_UNAVAILABLE");
    }
  });

  await scenario("12. invalid tool arguments are bounded", async () => {
    const h = harness([
      call("edit_file", { path: fileA, newText: "x" }),
      call("edit_file", { path: fileA, oldText: 5, newText: "x" }),
      call("read_file", {}),
    ]);
    const result = await runAgent(`Change ${fileA}.`, h.options);
    assert.equal(result.stopReason, "TOOL_ARGUMENT_ERROR");
    assert.equal(h.approvals.length, 0);
  });

  await scenario("13. unknown tool is bounded", async () => {
    const h = harness([
      call("delete_file", { path: fileA }),
      call("shell", { cmd: "ls" }),
      call("delete_file", { path: fileB }),
    ]);
    const result = await runAgent(`Remove ${fileA}.`, h.options);
    assert.equal(result.stopReason, "UNKNOWN_TOOL");
    assert.equal(await read(fileA), originalA);
  });

  await scenario("14. missing file is reported, no approval", async () => {
    const h = harness([
      call("edit_file", { path: `${dir}/missing.ts`, oldText: "a", newText: "b" }),
      "The file does not exist.",
    ]);
    const result = await runAgent(`Fix ${dir}/missing.ts.`, h.options);
    assert.equal(result.success, false);
    assert.equal(result.stopReason, "NO_CHANGES_MADE");
    assert.equal(h.approvals.length, 0);
    assert.ok(h.events.some((event) => event.tool === "edit_file" && event.status === "failed"));
  });

  await scenario("15. rejected approval stops without changes", async () => {
    const h = harness([
      call("read_file", { path: fileA }),
      call("edit_file", { path: fileA, oldText: "'hello'", newText: "'hi'" }),
    ], "reject");
    const result = await runAgent(`Change greeting in ${fileA} to 'hi'.`, h.options);
    assert.equal(result.success, false);
    assert.equal(result.stopReason, "APPROVAL_REJECTED");
    assert.equal(await read(fileA), originalA);
  });

  await scenario("runtime: edit without read is grounded, not executed", async () => {
    const edit = call("edit_file", { path: fileA, oldText: "'hello'", newText: "'hi'" });
    const h = harness([edit, edit, "Done."]);
    // No path or keyword in the request, so the runtime cannot preload the file.
    const result = await runAgent("Update it.", h.options);
    assert.equal(result.success, true, result.errors.join("\n"));
    assert.equal(h.approvals.length, 1);
    assert.ok(h.events.some((event) => event.tool === "edit_file" && event.status === "blocked"));
  });

  await scenario("runtime: done tool and looping after verified change", async () => {
    const edit = call("edit_file", { path: fileA, oldText: "'hello'", newText: "'hi'" });
    const viaDone = harness([call("read_file", { path: fileA }), edit, call("done", { summary: "Greeting updated." })]);
    const done = await runAgent(`Change greeting in ${fileA} to 'hi'.`, viaDone.options);
    assert.equal(done.success, true, done.errors.join("\n"));
    assert.match(done.summary, /Changed .*a\.ts\. Verified/);
    assert.match(done.summary, /Greeting updated\./);

    await reset();
    const looping = harness([
      call("read_file", { path: fileA }), edit,
      call("read_file", { path: fileA }), call("read_file", { path: fileA }), call("read_file", { path: fileA }),
    ]);
    const result = await runAgent(`Change greeting in ${fileA} to 'hi'.`, looping.options);
    assert.equal(result.success, true, result.errors.join("\n"));
    assert.equal(result.stopReason, "COMPLETED_BY_RUNTIME");

    await reset();
    const broken = harness([
      call("read_file", { path: fileB }),
      call("edit_file", { path: fileB, oldText: "return n * 2;", newText: "return 'two';" }),
      call("read_file", { path: fileB }), call("read_file", { path: fileB }), call("read_file", { path: fileB }),
    ]);
    const notAccepted = await runAgent(`Modify double in ${fileB}.`, broken.options);
    assert.equal(notAccepted.success, false);
  });

  await scenario("runtime: generic 'Done' to a question is replaced by an answer", async () => {
    const h = harness([
      call("read_file", { path: fileA }),
      call("done", { summary: "Done" }),
      "greeting is 'hello'.",
    ]);
    const result = await runAgent(`What is greeting in ${fileA}?`, h.options);
    assert.equal(result.success, true);
    assert.equal(result.summary, "greeting is 'hello'.");
  });

  await scenario("security: no approval handler, path escapes, blocked dirs", async () => {
    const noHandler = await runAgent(`Change greeting in ${fileA} to 'hi'.`, {
      askModel: async () => call("edit_file", { path: fileA, oldText: "'hello'", newText: "'hi'" }),
    });
    assert.equal(noHandler.stopReason, "APPROVAL_UNAVAILABLE");
    assert.equal(await read(fileA), originalA);

    const h = harness([
      call("write_file", { path: "src/../node_modules/evil.js", content: "x" }),
      call("write_file", { path: "../outside.ts", content: "x" }),
      call("read_file", { path: "/etc/passwd" }),
      "Could not.",
    ]);
    const result = await runAgent("Create files.", h.options);
    assert.equal(h.approvals.length, 0);
    assert.equal(result.success, false);
  });
} finally {
  await rm(dir, { recursive: true, force: true });
}

console.log(`agent acceptance tests passed (${results.length} scenarios)`);

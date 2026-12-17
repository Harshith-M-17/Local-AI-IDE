import assert from "node:assert/strict";
import {
  classifyIntent,
  findRelevantFiles,
  parseModelOutput,
  validateToolRequest,
} from "./agent.js";
import { executeTool } from "./tool-executor.js";
import { checkTerminalCommand } from "../tools/terminal.js";
import { detectFrameworks, frameworkRules } from "./frameworks.js";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { findSyntaxErrors } from "../tools/diagnostics.js";

assert.equal(
  classifyIntent("Explain where authentication is implemented."),
  "READ_ONLY"
);
assert.equal(
  classifyIntent("Find references to AuthService."),
  "READ_ONLY"
);
assert.equal(
  classifyIntent("Fix the authentication bug."),
  "MODIFY"
);
assert.equal(
  classifyIntent("Please look at this code."),
  "UNKNOWN"
);
assert.equal(
  classifyIntent("Explain this file and do not change anything."),
  "READ_ONLY"
);

const missingEditArgument = validateToolRequest({
  name: "edit_file",
  arguments: {
    path: "src/example.ts",
    newText: "updated",
  },
});
assert.match(missingEditArgument ?? "", /TOOL_ARGUMENT_ERROR/);
assert.match(missingEditArgument ?? "", /oldText/);

const invalidDiagnosticsScope = validateToolRequest({
  name: "get_diagnostics",
  arguments: { path: "src/example.ts", scope: "workspace" },
});
assert.match(invalidDiagnosticsScope ?? "", /scope must be file or project/);

assert.equal(
  validateToolRequest({
    name: "find_symbol",
    arguments: { name: "AuthService" },
  }),
  null
);

assert.equal(
  parseModelOutput('{"name": "read_file", "arguments": {"path": "a.ts"}}').kind,
  "tool"
);
assert.equal(
  parseModelOutput('```json\n{"name": "git_status", "arguments": {}}\n```').kind,
  "tool"
);
assert.equal(parseModelOutput("The function returns 2.").kind, "text");
assert.equal(
  parseModelOutput('package.json has {"name": "local-ai-ide"} at the top.').kind,
  "text"
);
assert.deepEqual(
  parseModelOutput('{"name": "rm", "arguments": {}}'),
  { kind: "invalid", code: "UNKNOWN_TOOL", message: 'Unknown tool "rm".' }
);
assert.equal(parseModelOutput('{"name": "read_file", "path": "a.ts"}').kind, "invalid");
assert.equal(parseModelOutput('{"name": "read_file", "arguments": {').kind, "invalid");
assert.equal(parseModelOutput("").kind, "invalid");

assert.match(
  validateToolRequest({ name: "delete_file", arguments: {} }) ?? "",
  /UNKNOWN_TOOL/
);
assert.equal(
  validateToolRequest({
    name: "edit_file",
    arguments: { path: "a.ts", oldText: "remove me", newText: "" },
  }),
  null
);

assert.match(
  await executeTool({ name: "read_file", arguments: { path: "src/../node_modules/tsx/package.json" } }),
  /^TOOL ERROR: Access denied/
);
assert.match(
  await executeTool({ name: "read_file", arguments: { path: "../outside.txt" } }),
  /^TOOL ERROR: Access denied/
);

assert.equal(checkTerminalCommand("npm run build"), null);
assert.match(checkTerminalCommand("rm -rf dist") ?? "", /blocked|not allowed/);
assert.match(checkTerminalCommand("sudo npm i") ?? "", /blocked/);
assert.match(checkTerminalCommand("curl http://x") ?? "", /not allowed/);

const fixture = "__framework_fixture__";
await mkdir(`${fixture}/api`, { recursive: true });
try {
  await writeFile(`${fixture}/api/package.json`, JSON.stringify({ dependencies: { "@nestjs/core": "^10.0.0" } }));
  await writeFile(`${fixture}/package.json`, JSON.stringify({ dependencies: { react: "^19.0.0" } }));
  const frameworks = await detectFrameworks([`${fixture}/package.json`, `${fixture}/api/package.json`]);
  assert.deepEqual([...frameworks].sort(), ["nestjs", "react"]);
  assert.match(frameworkRules(frameworks), /@Injectable/);
  assert.match(frameworkRules(frameworks), /useEffect/);
  assert.deepEqual(await detectFrameworks([]), []);
} finally {
  await rm(fixture, { recursive: true, force: true });
}

assert.deepEqual(
  await findRelevantFiles("Change helloAgent in src/test-agent.ts", ["src/index.ts", "src/test-agent.ts"]),
  ["src/test-agent.ts"]
);
assert.equal(
  (await findRelevantFiles("change the theme color", ["src/frontend/styles.css", "src/ai/model.ts"]))[0],
  "src/frontend/styles.css"
);

const wsFixture = "__workspace_fixture__";
await rm(wsFixture, { recursive: true, force: true });
try {
  const { createWorkspaceFolder, scaffoldProject, setProjectRoot, getProjectRoot } =
    await import("../tools/workspace.js");
  const root = getProjectRoot();
  const created = await createWorkspaceFolder(wsFixture);
  const files = await scaffoldProject(created, "node-ts");
  assert.ok(files.includes("package.json") && files.includes("src/index.ts"));
  // Scaffolding twice must not overwrite existing files.
  assert.deepEqual(await scaffoldProject(created, "node-ts"), []);
  assert.deepEqual(await scaffoldProject(created, "empty"), []);

  const nestFolder = await createWorkspaceFolder(`${wsFixture}/nest`);
  const nestCreated = await scaffoldProject(nestFolder, "nestjs");
  for (const expected of [
    "package.json",
    "src/main.ts",
    "src/app.module.ts",
    "src/items/items.controller.ts",
    "src/items/items.service.ts",
    "src/items/dto/create-item.dto.ts",
  ]) {
    assert.ok(nestCreated.includes(expected), `missing ${expected}`);
  }
  for (const file of nestCreated.filter((name) => name.endsWith(".ts"))) {
    assert.deepEqual(
      findSyntaxErrors(file, await readFile(`${nestFolder}/${file}`, "utf8")),
      [],
      `syntax errors in ${file}`
    );
  }
  assert.ok(JSON.parse(await readFile(`${nestFolder}/package.json`, "utf8")).dependencies["@nestjs/swagger"]);

  const switched = await setProjectRoot(created);
  assert.equal(switched, created);
  assert.equal(getProjectRoot(), created);
  await setProjectRoot(root);

  await assert.rejects(setProjectRoot("/etc"), /home directory/);
  await assert.rejects(setProjectRoot(`${root}/does-not-exist-xyz`), /does not exist/);
} finally {
  await rm(wsFixture, { recursive: true, force: true });
}

console.log("agent reliability tests passed");
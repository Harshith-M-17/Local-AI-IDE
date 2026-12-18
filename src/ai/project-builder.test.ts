import assert from "node:assert/strict";
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import type { AgentEventInput } from "../events/agent-events.js";
import { findCertainCrashes } from "../tools/diagnostics.js";
import { runAgent } from "./agent.js";
import { ModelError } from "./model.js";
import { projectFolderName, wantsProject, wantsSeparateProject } from "./new-project.js";
import { chooseStack, extractCode, completeRules } from "./project-builder.js";

// ------------------------------------------------ recognising requests

for (const request of ["create a todo app", "make a snake game", "i want a expense tracker", "todo app in react", "can you build me a website"]) {
  assert.equal(wantsProject(request), true, request);
}
for (const request of ["hello", "what is a closure?", "how do I make an app?", "explain this project"]) {
  assert.equal(wantsProject(request), false, request);
}
assert.equal(wantsSeparateProject("create a notes app from scratch"), true);
assert.equal(wantsSeparateProject("start a new project: a chess game"), true);
assert.equal(wantsSeparateProject("add a dark mode to the app"), false);
assert.equal(wantsSeparateProject("rewrite this function from scratch"), false);

assert.equal(projectFolderName("Create a todo app with HTML and CSS"), "todo-app");
assert.equal(projectFolderName("make a ../../etc game!"), "etc-game");
assert.equal(projectFolderName("build something"), "something");
assert.equal(projectFolderName("make a project"), "my-project");

for (const [request, entry] of [
  ["make a calculator", "index.html"],
  ["todo app in react", "src/App.tsx"],
  ["python script that renames files", "main.py"],
  ["a cli tool for dates", "src/index.ts"],
  ["nestjs api for books", "src/items/items.service.ts"],
  ["website for my api company", "index.html"],
] as const) {
  assert.equal(chooseStack(request).entry, entry, request);
}

assert.deepEqual(extractCode("Sure!\n```js\nlet a = 1;\n```\nEnjoy"), { code: "let a = 1;\n", complete: true });
assert.equal(extractCode("```js\nlet a = 1;").complete, false);

assert.match(findCertainCrashes("script.js", "input.value = 1;")[0] ?? "", /line 1: Cannot find name 'input'/);
assert.match(findCertainCrashes("script.js", "const a = 1;\na = 2;")[0] ?? "", /line 2: Cannot assign to 'a'/);
assert.deepEqual(findCertainCrashes("script.js", "document.title = localStorage.getItem('x') ?? '';"), []);
assert.deepEqual(findCertainCrashes("index.ts", "import { argv } from 'node:process';\nconsole.log(argv, process.cwd());"), []);

// ------------------------------------------------ building

const HTML = `<!doctype html><html><head><title>Notes</title><style>b{}</style></head>
<body><main class="container"><input id="text"><button id="add">Add</button><ul id="list"></ul></main>
<script>alert("inline")</script></body></html>`;
const GOOD_JS = `const add = document.getElementById("add");
add.addEventListener("click", () => { document.getElementById("list").textContent = "x"; });`;
const CSS = "* { margin: 0 }\nbody { color: #111 }\n.container { padding: 1rem }";
const fence = (code: string) => `\`\`\`\n${code}\n\`\`\``;

const original = process.cwd();
// Templates are only allowed inside the home directory.
const folder = path.join(original, "__builder_fixture__");

async function build(
  request: string,
  replies: string[],
  checkPage?: (file: string) => Promise<string[]>
) {
  await rm(folder, { recursive: true, force: true });
  await mkdir(folder);
  process.chdir(folder);
  const prompts: string[] = [];
  const events: AgentEventInput[] = [];
  const result = await runAgent(request, {
    askModel: async (messages) => {
      prompts.push(messages.at(-1)!.content);
      return replies[prompts.length - 1] ?? "";
    },
    requestApproval: async () => assert.fail("a new project needs no approvals"),
    onEvent: (event) => events.push(event),
    ...(checkPage ? { checkPage } : {}),
  });
  return { result, prompts, events };
}

try {
  {
    const { result, prompts } = await build("make a notes app", ["- Add notes\nHere you go", fence(HTML), fence(GOOD_JS), fence(CSS)]);
    assert.equal(result.success, true, result.errors.join("\n"));
    assert.equal(result.entry, "index.html");
    assert.deepEqual((await readdir(folder)).sort(), ["index.html", "script.js", "style.css"]);
    const html = await readFile("index.html", "utf8");
    assert.match(html, /<link rel="stylesheet" href="style.css">/);
    assert.match(html, /<script src="script.js" defer><\/script>/);
    assert.doesNotMatch(html, /inline|<style>/);
    assert.match(prompts[2]!, /id="list"/, "script.js is written with index.html in view");
    assert.match(result.summary, /- Add notes/);
    assert.ok(result.filesChanged.every((file) => file.verified && file.diff));
  }

  {
    // Each mistake is reported back, and the corrected file is used.
    const bad = `document.getElementById("missing").onclick = () => {};\nnew Image().src = "cat.png";\nundefinedName();`;
    const { result, prompts, events } = await build("make a notes app", ["- A", fence(HTML), fence(bad), fence(GOOD_JS), fence(CSS)]);
    assert.equal(result.success, true, result.errors.join("\n"));
    assert.match(prompts[3]!, /no such id/);
    assert.match(prompts[3]!, /no such files exist \(cat\.png\)/);
    assert.match(prompts[3]!, /Cannot find name 'undefinedName'/);
    assert.ok(events.some((event) => event.type === "correction.started" && event.path === "script.js"));
  }

  {
    // Never reported as a success while something is known to be broken.
    const broken = fence("function ( {");
    const { result } = await build("make a notes app", ["- A", fence(HTML), broken, broken, broken, fence(CSS)]);
    assert.equal(result.success, false);
    assert.equal(result.stopReason, "BUILD_INCOMPLETE");
    assert.ok(result.errors.some((error) => error.startsWith("script.js: line 1")));
    assert.equal((await readdir(folder)).length, 3, "the files are kept");
  }

  {
    // Errors from really running the page lead to one more repair.
    const reports = [["Uncaught TypeError: boom (line 3)"], []];
    const { result, prompts } = await build(
      "make a notes app",
      ["- A", fence(HTML), fence(GOOD_JS), fence(CSS), fence(`${GOOD_JS}\n// fixed`)],
      async () => reports.shift() ?? []
    );
    assert.equal(result.success, true, result.errors.join("\n"));
    assert.match(prompts[4]!, /The browser reports: Uncaught TypeError: boom/);
    assert.match(await readFile("script.js", "utf8"), /fixed/);
  }

  {
    const app = `import { useState } from "react";\nimport "./App.css";\nfunction App() { const [n, setN] = useState(0); return <button onClick={() => setN(n + 1)}>{n}</button>; }\nexport default App;`;
    const { result, prompts } = await build("notes app in react", ["- A", fence(app.replace('"react"', '"axios"')), fence(app), fence(CSS)]);
    assert.equal(result.success, true, result.errors.join("\n"));
    assert.match(prompts[2]!, /imports "axios", which is not installed/);
    assert.ok((await readdir(folder)).includes("package.json"));
  }

  {
    const { result } = await build("make a notes app", []);
    assert.equal(result.success, false, "an empty model reply is not a project");
    await rm(folder, { recursive: true, force: true });
    await mkdir(folder);
    process.chdir(folder);
    const offline = await runAgent("make a notes app", {
      askModel: () => Promise.reject(new ModelError("MODEL_UNAVAILABLE", "Ollama is not reachable.")),
    });
    assert.equal(offline.stopReason, "MODEL_UNAVAILABLE");
    assert.deepEqual(await readdir(folder), []);
  }

  {
    // A folder with code in it is never treated as a new project.
    await writeFile("index.html", "<p>mine</p>");
    await runAgent("make a notes app", { askModel: async () => "Done." });
    assert.equal(await readFile("index.html", "utf8"), "<p>mine</p>");
  }
} finally {
  process.chdir(original);
  await rm(folder, { recursive: true, force: true });
}

// A style sheet that was cut off keeps its complete rules.
assert.equal(
  completeRules("a { color: red; }\n@media print { b { margin: 0; } }\nc { pad"),
  "a { color: red; }\n@media print { b { margin: 0; } }\n"
);

console.log("project builder tests passed");

import type { AgentEventInput } from "../events/agent-events.js";
import { findCertainCrashes, findSyntaxErrors } from "../tools/diagnostics.js";
import { createLocalDiff } from "../tools/diff.js";
import { readProjectFile, writeProjectFile } from "../tools/files.js";
import { listProjectFiles } from "../tools/project.js";
import {
  getProjectRoot,
  scaffoldProject,
  type ProjectTemplate,
} from "../tools/workspace.js";
import type { AgentFileChange, AgentResult } from "./agent.js";
import { ModelError, type AskOptions, type ChatMessage } from "./model.js";

/*
 * Builds a new project in an empty folder.
 *
 * The edit loop in agent.ts suits small changes to existing code; a small model
 * cannot also plan a project through it. Here the runtime owns the plan (stack,
 * files and their order) and the model only writes one complete file at a time,
 * as plain code instead of JSON. Each file is checked before it is accepted.
 */

const MAX_FILE_TOKENS = 3000;
const MAX_CSS_TOKENS = 1400;
const MAX_ATTEMPTS = 3;
const MAX_PAGE_FIXES = 2;

type Files = Record<string, string>;

type FileStep = {
  path: string;
  instructions: string | ((request: string) => string);
  /** Earlier files the model needs to see to match names. */
  context?: string[];
  normalize?: (code: string) => string;
  maxTokens?: number;
  /** Makes a reply that was cut off usable, instead of asking again. */
  salvage?: (code: string) => string;
  check: (code: string, files: Files) => string[];
};

type Stack = {
  name: string;
  matches: RegExp;
  template?: ProjectTemplate;
  steps: FileStep[];
  /** Opened in the editor when the build is done. */
  entry: string;
  howToRun: string;
};

// ---------------------------------------------------------------- checks

const PLACEHOLDER =
  /(\/\/|\/\*|<!--|#)\s*(\.\.\.|(your|add|insert|implement|rest of|remaining|more)\b[^\n]{0,40}\b(here|code|logic|styles?|elements?)\b)/i;

function commonProblems(code: string): string[] {
  return PLACEHOLDER.test(code)
    ? ["It contains a placeholder comment instead of real code. Write the code."]
    : [];
}

function codeProblems(file: string, code: string): string[] {
  const syntax = findSyntaxErrors(file, code);
  const crashes = () => findCertainCrashes(file, code).map((problem) => {
    const name = /Cannot find name '([\w$]+)'/.exec(problem)?.[1];
    return name && new RegExp(`(^|[^\\w$.])${name.replace(/\$/g, "\\$")}\\(`, "m").test(code)
      ? `${problem} It is called, but never written. Add the function ${name}() to this file.`
      : problem;
  });
  // Broken syntax makes every later finding unreliable.
  return [
    ...(syntax.length ? syntax : crashes()),
    ...commonProblems(code),
  ];
}

function matches(text: string, pattern: RegExp): string[] {
  return [...new Set([...text.matchAll(pattern)].map((match) => match[1]!))];
}

/** Nothing but the generated files exists, so any picture or sound is broken. */
function missingFiles(code: string): string[] {
  const files = matches(code, /["'`(]([^"'`()\s]+\.(?:jpe?g|png|gif|webp|svg|mp3|wav|ogg|mp4))["'`)]/gi)
    .filter((source) => !source.startsWith("data:"));
  const usesMedia =
    /<(img|audio|video|iframe)\b(?![^>]*\bsrc\s*=\s*["']data:)/i.test(code) ||
    /createElement\(\s*["'`](img|audio|video|iframe)["'`]|\bnew (Image|Audio)\(|\bimg\.src\s*=/i.test(code);
  if (!files.length && !usesMedia) return [];
  return [
    `It uses pictures or sounds, but no such files exist${files.length ? ` (${files.slice(0, 4).join(", ")})` : ""}. ` +
      "Remove them, and show a coloured <div> with an emoji as its text instead.",
  ];
}

const htmlIds = (text: string) => matches(text, /\bid\s*=\s*["'`]([\w-]+)["'`]/g);

/** Scripts and styles live in their own files, whatever the model wrote. */
function normalizeHtml(html: string): string {
  const clean = html
    .replace(/[ \t]*<link\b[^>]*rel=["']?stylesheet[^>]*>\s*\n?/gi, "")
    .replace(/[ \t]*<script\b[\s\S]*?<\/script>\s*\n?/gi, "")
    .replace(/[ \t]*<style\b[\s\S]*?<\/style>\s*\n?/gi, "");
  return clean.replace(
    /\s*<\/head>/i,
    '\n  <link rel="stylesheet" href="style.css">\n  <script src="script.js" defer></script>\n</head>'
  );
}

function checkHtml(html: string): string[] {
  return [
    ...commonProblems(html),
    ...(/<\/head>/i.test(html) && /<body[\s>]/i.test(html) && /<\/html>/i.test(html)
      ? []
      : ["It must be a complete page with <head>, <body> and a closing </html>."]),
    ...missingFiles(html),
    ...(/\bdata-key=/.test(html)
      ? KEYS.filter((key) => !html.includes(`data-key="${key}"`)).map((key) => `The button data-key="${key}" is missing.`)
      : []),
  ];
}

function checkScript(js: string, files: Files): string[] {
  const html = files["index.html"] ?? "";
  const known = new Set([
    ...htmlIds(html),
    ...htmlIds(js),
    ...matches(js, /\.id\s*=\s*["'`]([\w-]+)/g),
    ...matches(js, /setAttribute\(\s*["']id["']\s*,\s*["'`]([\w-]+)/g),
  ]);
  const used = [
    ...matches(js, /getElementById\(\s*["'`]([\w-]+)["'`]\s*\)/g),
    ...matches(js, /querySelector(?:All)?\(\s*["'`]#([\w-]+)/g),
  ];
  const handlers = matches(html, /\bon[a-z]+\s*=\s*["']\s*([A-Za-z_$][\w$]*)\s*\(/g);

  return [
    // Browsers expose every element with an id as a global variable.
    ...codeProblems("script.js", js).filter((problem) =>
      !htmlIds(html).includes(/Cannot find name '([^']+)'/.exec(problem)?.[1] ?? "")),
    ...(/^\s*(import|export)\s|\brequire\(/m.test(js)
      ? ["It must not use import, export or require. It runs directly in the browser."]
      : []),
    ...missingFiles(js),
    // Elsewhere a popup is only ugly; in a loop it comes back on every tick.
    ...(/\bsetInterval\(|\brequestAnimationFrame\(/.test(js) && /(^|[^\w.$])(window\.)?(alert|confirm|prompt)\s*\(/m.test(js)
      ? ["It must not use alert, confirm or prompt. Show the message in an element on the page."]
      : []),
    ...matches(js, /\b([A-Za-z_$][\w$]*)\s*=\s*(?:window\.)?setInterval\(/g)
      .filter((name) => !new RegExp(`clearInterval\\(\\s*${name.replace(/\$/g, "\\$")}\\b`).test(js))
      .map((name) => `The interval "${name}" is never stopped with clearInterval(${name}).`),
    ...used
      .filter((id) => !known.has(id))
      .map((id) => `It looks up the id "${id}", but index.html has no such id. The ids are: ${htmlIds(html).join(", ") || "(none)"}.`),
    ...handlers
      .filter((name) => !new RegExp(`function\\s+${name}\\b|\\b${name}\\s*=`).test(js))
      .map((name) => `index.html calls ${name}(), but it is not defined.`),
  ];
}

function checkCss(css: string): string[] {
  const opened = css.split("{").length;
  return [
    ...commonProblems(css),
    ...missingFiles(css),
    ...(opened < 4 || opened !== css.split("}").length
      ? ["It is not complete, valid CSS. Close every rule."]
      : []),
  ];
}

/** Every complete rule; a style sheet still works without its last ones. */
export function completeRules(css: string): string {
  let depth = 0;
  let end = 0;
  for (let index = 0; index < css.length; index++) {
    if (css[index] === "{") depth++;
    if (css[index] === "}" && --depth === 0) end = index + 1;
  }
  return `${css.slice(0, end)}\n`;
}

/** Only packages the template installs may be imported. */
function checkImports(code: string, allowed: RegExp): string[] {
  return matches(code, /(?:from|import|require\()\s*["']([^"']+)["']/g)
    .filter((source) => !allowed.test(source))
    .map((source) => `It imports "${source}", which is not installed. Remove that import and write that part yourself.`);
}

// ---------------------------------------------------------------- patterns

/*
 * Small models write fine statements but lose track of state: they append to a
 * list without clearing it, or leave a game loop running. Given a structure to
 * follow, they fill it in correctly.
 */

const GAME = /\b(games?|snake|tetris|pong|breakout|tic[- ]?tac[- ]?toe|flappy|space invaders|memory match|minesweeper|2048|hangman)\b/i;
const LOOP_GAME = /\b(snake|tetris|pong|breakout|flappy|invaders|shooter|runner|racing|platformer|arcade|dodge|asteroids?)\b/i;
const COLLECTION = /\b(to-?do|tasks?|notes?|list|tracker|expenses?|budget|habits?|contacts?|inventory|bookmarks?|recipes?|library|journal|diary|planner|manager|shopping|cart|kanban)\b/i;

const collectionPattern = (finishable: boolean) => `Follow this structure. Replace "text" with the real fields of the form in index.html, and show every field in the row:
\`\`\`js
const form = document.getElementById("form");
const list = document.getElementById("list");
const message = document.getElementById("message");
const textInput = document.getElementById("text"); // one line like this per field
let items = JSON.parse(localStorage.getItem("items") ?? "[]");

function update() {
  localStorage.setItem("items", JSON.stringify(items));
  render();
}

function render() {
  list.innerHTML = ""; // always rebuild the whole list from the data
  for (const item of items) {
    const row = document.createElement("li");
    row.className = ${finishable ? 'item.done ? "item done" : "item"' : '"item"'};
    const label = document.createElement("span");
    label.textContent = item.text;
${finishable ? `    const doneButton = document.createElement("button");
    doneButton.textContent = item.done ? "Undo" : "Done";
    doneButton.addEventListener("click", () => { item.done = !item.done; update(); });
` : ""}    const deleteButton = document.createElement("button");
    deleteButton.className = "delete";
    deleteButton.textContent = "Delete";
    deleteButton.addEventListener("click", () => { items = items.filter((other) => other.id !== item.id); update(); });
    row.append(label, ${finishable ? "doneButton, " : ""}deleteButton);
    list.append(row);
  }
}

form.addEventListener("submit", (event) => {
  event.preventDefault();
  const text = textInput.value.trim();
  if (!text) {
    message.textContent = "Please fill in every field.";
    return;
  }
  message.textContent = "";
  items.push({ id: Date.now(), text${finishable ? ", done: false" : ""} });
  form.reset();
  update();
});
render();
\`\`\`
Keep every button shown here. Show totals in render(). Change data only in the button handlers, then call update(). Never add rows to the page anywhere else.`;

const LOOP_GAME_PATTERN = `Follow this structure. Fill it in for this game:
\`\`\`js
const canvas = document.getElementById("canvas");
const context = canvas.getContext("2d");
const startButton = document.getElementById("startButton");
const score = document.getElementById("score");
const message = document.getElementById("message");
let state = null;
let loop = null;

function newState() {
  // every value that move() and draw() read: positions, direction, food, enemies...
  return { score: 0, over: false };
}

function start() {
  clearInterval(loop); // never two loops at once
  state = newState();
  message.textContent = "";
  loop = setInterval(tick, 120);
}

function move() {
  // move things, detect collisions and points, set state.over = true when lost
}

function draw() {
  context.clearRect(0, 0, canvas.width, canvas.height);
  // draw every object from state with context.fillStyle and context.fillRect
  score.textContent = "Score: " + state.score;
}

function tick() {
  move();
  draw();
  if (state.over) {
    clearInterval(loop);
    message.textContent = "Game over! Score: " + state.score + ". Press Start to play again.";
  }
}

document.addEventListener("keydown", (event) => {
  if (!state || state.over) return;
  if (event.key.startsWith("Arrow")) event.preventDefault();
  // change direction here
});
startButton.addEventListener("click", start);
\`\`\`
Write move() and draw() in full. Use exactly one setInterval. Register keydown once, outside start().
Moving games end on every collision the real game has (in Snake: a wall or its own body).`;

export const SNAKE_PATTERN = `Start from this working game. Keep all of it, and add the other features and nicer drawing:
\`\`\`js
const canvas = document.getElementById("canvas");
const context = canvas.getContext("2d");
const startButton = document.getElementById("startButton");
const score = document.getElementById("score");
const message = document.getElementById("message");
const CELL = 20;
const COLUMNS = canvas.width / CELL;
const ROWS = canvas.height / CELL;
const DIRECTIONS = {
  ArrowUp: { x: 0, y: -1 },
  ArrowDown: { x: 0, y: 1 },
  ArrowLeft: { x: -1, y: 0 },
  ArrowRight: { x: 1, y: 0 },
};
let state = null;
let loop = null;

function randomFood(snake) {
  let food;
  do {
    food = { x: Math.floor(Math.random() * COLUMNS), y: Math.floor(Math.random() * ROWS) };
  } while (snake.some((part) => part.x === food.x && part.y === food.y));
  return food;
}

function start() {
  clearInterval(loop);
  const snake = [{ x: 5, y: 10 }, { x: 4, y: 10 }, { x: 3, y: 10 }];
  state = { snake, direction: DIRECTIONS.ArrowRight, next: DIRECTIONS.ArrowRight, food: randomFood(snake), score: 0, over: false };
  message.textContent = "";
  startButton.blur();
  draw();
  loop = setInterval(tick, 120);
}

function tick() {
  state.direction = state.next;
  const head = { x: state.snake[0].x + state.direction.x, y: state.snake[0].y + state.direction.y };
  const hitsWall = head.x < 0 || head.y < 0 || head.x >= COLUMNS || head.y >= ROWS;
  if (hitsWall || state.snake.some((part) => part.x === head.x && part.y === head.y)) {
    state.over = true;
    clearInterval(loop);
    message.textContent = "Game over! Score: " + state.score + ". Press Start to play again.";
    return;
  }
  state.snake.unshift(head);
  if (head.x === state.food.x && head.y === state.food.y) {
    state.score++;
    state.food = randomFood(state.snake);
  } else {
    state.snake.pop();
  }
  draw();
}

function draw() {
  context.clearRect(0, 0, canvas.width, canvas.height);
  context.fillStyle = "crimson";
  context.fillRect(state.food.x * CELL, state.food.y * CELL, CELL - 1, CELL - 1);
  context.fillStyle = "seagreen";
  for (const part of state.snake) context.fillRect(part.x * CELL, part.y * CELL, CELL - 1, CELL - 1);
  score.textContent = "Score: " + state.score;
}

document.addEventListener("keydown", (event) => {
  const next = DIRECTIONS[event.key];
  if (!next || !state || state.over) return;
  event.preventDefault();
  if (next.x !== -state.direction.x || next.y !== -state.direction.y) state.next = next;
});
startButton.addEventListener("click", start);
\`\`\``;

const KEYS = [..."C789/456*123-0.=+"];
const KEYPAD = [
  '<div id="display">0</div>',
  '<div class="keys">',
  ...KEYS.map((key) => 
    `  <button data-key="${key}"${key === "C" ? ' style="grid-column: 1 / -1"' : ""}>${key}</button>`),
  "</div>",
].join("\n");

const CALCULATOR_PATTERN = `Follow this structure, and add the other features to it:
\`\`\`js
const display = document.getElementById("display");
let current = "0"; // the number being typed
let previous = null; // the number before the operator
let operator = null;
let startNew = true; // the next digit starts a new number

function render() {
  display.textContent = current;
}

function calculate() {
  if (operator === null || previous === null) return;
  const a = previous;
  const b = parseFloat(current);
  let result = 0;
  if (operator === "+") result = a + b;
  if (operator === "-") result = a - b;
  if (operator === "*") result = a * b;
  if (operator === "/") result = b === 0 ? NaN : a / b;
  current = Number.isFinite(result) ? String(parseFloat(result.toPrecision(12))) : "Error";
  previous = null;
  operator = null;
  startNew = true;
}

function press(key) {
  if (/^[0-9]$/.test(key)) {
    current = startNew || current === "0" ? key : current + key;
    startNew = false;
  } else if (key === ".") {
    if (startNew) current = "0";
    startNew = false;
    if (!current.includes(".")) current += ".";
  } else if (key === "C") {
    current = "0";
    previous = null;
    operator = null;
    startNew = true;
  } else if (key === "=") {
    calculate();
  } else if ("+-*/".includes(key)) {
    if (!startNew) calculate(); // 1 + 2 + 3
    previous = current === "Error" ? 0 : parseFloat(current);
    operator = key;
    startNew = true;
  }
  render();
}

for (const button of document.querySelectorAll("button[data-key]")) {
  button.addEventListener("click", () => press(button.dataset.key));
}
document.addEventListener("keydown", (event) => {
  if (event.key === "Enter") event.preventDefault();
  press(event.key === "Enter" ? "=" : event.key === "Escape" ? "C" : event.key);
});
render();
\`\`\``;

/** Entries that can be ticked off. */
const FINISHABLE = /\b(to-?do|tasks?|habits?|shopping|checklist|planner|kanban|list)\b/i;

// Other calculators (tip, loan, BMI) are forms, not a keypad.
const isCalculator = (request: string) =>
  /\bcalculator\b/i.test(request) &&
  !/\b(tip|loan|mortgage|emi|bmi|age|tax|gst|interest|percentage|discount|calorie|currency|grade|gpa|unit)\b/i.test(request);
const isLoopGame = (request: string) => LOOP_GAME.test(request);
const isCollection = (request: string) =>
  COLLECTION.test(request) && !GAME.test(request);

// Only what fits the project: a small model adds whatever is mentioned.
function webPageInstructions(request: string): string {
  return [
    "Write index.html: the full page structure with every element the features need, and nothing else.",
    "- Give each element that JavaScript uses a unique id, and each styled element a class.",
    "- Use a real <button> for everything that can be clicked, never a <div>.",
    "- Put real text and labels in it. Wrap everything in one <main class=\"container\">.",
    "- No <script>, no <style>, no inline event handlers: style.css and script.js are added later.",
    "- No <img>, <audio> or <video>: no such files exist. For a picture, use a coloured <div> with an emoji in it.",
    ...(isLoopGame(request)
      ? ["- Include exactly these, with these ids: <canvas id=\"canvas\" width=\"400\" height=\"400\">, <button id=\"startButton\">, <p id=\"score\"> and an empty <p id=\"message\">."]
      : GAME.test(request)
        ? ["- Include a start button, a score and an empty <p id=\"message\">."]
        : []),
    ...(isCalculator(request)
      ? [`- Copy these lines exactly, under a heading:\n${KEYPAD}`, "- Other controls may only be added below the keys."]
      : []),
    ...(isCollection(request)
      ? [
          "- Include exactly these, with these ids: <form id=\"form\"> with one labelled field per value (each with its own id) and a submit button, an empty <p id=\"message\">, and an empty <ul id=\"list\"> for the entries.",
          "- No Edit, Delete or Done buttons on the page: script.js adds them to each entry.",
        ]
      : []),
  ].join("\n");
}

function webScriptInstructions(request: string): string {
  return [
    "Write script.js: all the behaviour, so every feature really works.",
    "- Plain browser JavaScript, no libraries, no import or export.",
    "- Use only ids and classes that exist in index.html, spelled exactly the same.",
    "- Attach events with addEventListener. Handle empty or invalid input.",
    "- Never use alert, confirm or prompt. Show messages inside the page.",
    "- No pictures or sounds: no such files exist.",
    isLoopGame(request)
      ? `\n${/\bsnake\b/i.test(request) ? SNAKE_PATTERN : LOOP_GAME_PATTERN}`
      : isCalculator(request)
        ? `\n${CALCULATOR_PATTERN}`
        : isCollection(request)
          ? `\n${collectionPattern(FINISHABLE.test(request))}`
          : "- Keep the current state in a few variables and redraw the page from them in one render() function.",
  ].join("\n");
}

// ---------------------------------------------------------------- stacks

const WEB: Stack = {
  name: "web page (HTML, CSS and JavaScript)",
  matches: /./,
  entry: "index.html",
  howToRun: "Click Preview at the top to open it in your browser.",
  steps: [
    {
      path: "index.html",
      instructions: webPageInstructions,
      normalize: normalizeHtml,
      check: checkHtml,
    },
    {
      path: "script.js",
      context: ["index.html"],
      instructions: webScriptInstructions,
      check: checkScript,
    },
    {
      path: "style.css",
      context: ["index.html", "script.js"],
      instructions: [
        "Write style.css: a clean, modern look for this page.",
        "- Start with *{box-sizing:border-box} and colour variables in :root.",
        "- Centre .container with a max-width, padding, rounded corners and a soft shadow on a contrasting background.",
        "- Style the classes from index.html and script.js, with hover and focus states. At most 25 short rules: one shared rule per class, never one per id.",
        "- If there is a .keys element, make it a grid of 4 equal columns with a small gap.",
        "- Readable text contrast, a system font, comfortable spacing, and it must work on a phone.",
      ].join("\n"),
      maxTokens: MAX_CSS_TOKENS,
      salvage: completeRules,
      check: checkCss,
    },
  ],
};

const REACT: Stack = {
  name: "React app (Vite and TypeScript)",
  matches: /\b(react|jsx|tsx|vite)\b/i,
  template: "react",
  entry: "src/App.tsx",
  howToRun: "Run npm install, then Start project in the Terminal panel.",
  steps: [
    {
      path: "src/App.tsx",
      instructions: [
        "Write src/App.tsx: the whole app in one file, with small components above the main one.",
        "- TypeScript function components with hooks. Type all props and state.",
        "- First lines: import what you use from \"react\", then import \"./App.css\".",
        "- Import nothing else. No other packages or files exist.",
        "- End with: export default App;",
        "- Use className on every styled element.",
        "- Keep user data after a reload: useState(() => JSON.parse(localStorage.getItem(\"key\") ?? \"[]\")) to load, and one useEffect to save. Never load it in a useEffect.",
      ].join("\n"),
      check: (code) => [
        ...codeProblems("App.tsx", code),
        ...checkImports(code, /^(react|\.\/App\.css)$/),
        // Saving runs before that load is applied, so the stored data is lost.
        ...(/useEffect\(\s*\(\)\s*=>\s*\{[^}]*localStorage\.getItem/.test(code)
          ? ["It loads localStorage inside useEffect, which erases the saved data. Load it in the useState(() => ...) initializer."]
          : []),
        ...(/export\s+default\b/.test(code) ? [] : ["It must end with: export default App;"]),
      ],
    },
    {
      path: "src/App.css",
      context: ["src/App.tsx"],
      instructions: [
        "Write src/App.css: a clean, modern look for this app.",
        "- Start with *{box-sizing:border-box}, colour variables in :root, and the body background.",
        "- Style every className used in App.tsx, with hover and focus states. At most 25 short rules.",
        "- Readable text contrast, comfortable spacing, and it must work on a phone.",
      ].join("\n"),
      maxTokens: MAX_CSS_TOKENS,
      salvage: completeRules,
      check: checkCss,
    },
  ],
};

const NODE: Stack = {
  name: "command-line program (TypeScript on Node.js)",
  matches: /\b(cli|command[- ]?line|terminal|console|node(\.?js)?|typescript|script)\b/i,
  template: "node-ts",
  entry: "src/index.ts",
  howToRun: "Run npm install, then Start project in the Terminal panel.",
  steps: [
    {
      path: "src/index.ts",
      instructions: [
        "Write src/index.ts: the whole program in one file.",
        "- Modern TypeScript with small typed functions, ES module imports.",
        "- Import only built-in Node.js modules, with the node: prefix. No packages: write any parsing or formatting yourself.",
        "- Do not wait for keyboard input. Read options from process.argv, and print a useful demo when there are none.",
      ].join("\n"),
      check: (code) => [
        ...codeProblems("index.ts", code),
        ...checkImports(code, /^node:/),
      ],
    },
  ],
};

const PYTHON: Stack = {
  name: "Python program",
  matches: /\b(python|py)\b/i,
  entry: "main.py",
  howToRun: "Run it in Terminal with: python3 main.py",
  steps: [
    {
      path: "main.py",
      instructions: [
        "Write main.py: the whole program in one file.",
        "- Python 3 with small functions, and an if __name__ == \"__main__\": block at the end.",
        "- Import only the standard library.",
      ].join("\n"),
      check: commonProblems,
    },
  ],
};

const NEST: Stack = {
  name: "NestJS API with Swagger",
  matches: /\b(nest(\.?js)?|rest api|backend|crud api|api)\b/i,
  template: "nestjs",
  entry: "src/items/items.service.ts",
  howToRun: "Run npm install, then Start project in the Terminal panel. The API docs are at /api.",
  steps: [],
};

const MENTIONS_WEB = /\b(html|web ?site|web ?page|web ?app|landing|browser)\b/i;
const UNSUPPORTED =
  /\b(next\.?js|vue|nuxt|angular|svelte|flutter|react native|android|ios|swift|kotlin|java|django|flask|laravel|php|c\+\+|rust|golang|express|mongodb|mysql|postgres(?:ql)?|firebase)\b/i;

export function chooseStack(request: string): Stack {
  if (/react native/i.test(request)) return WEB;
  if (PYTHON.matches.test(request)) return PYTHON;
  if (REACT.matches.test(request)) return REACT;
  if (MENTIONS_WEB.test(request)) return WEB;
  if (NEST.matches.test(request)) return NEST;
  if (NODE.matches.test(request)) return NODE;
  return WEB;
}

// ---------------------------------------------------------------- build

/** Nothing here yet, apart from files a fresh repository may have. */
export async function isEmptyProject(): Promise<boolean> {
  const files = await listProjectFiles();
  return files.every((file) => /^(readme\.md|license|\.gitignore|\.gitattributes)$/i.test(file));
}

/** Code from a fenced reply. `complete` is false when it was cut off. */
export function extractCode(reply: string): { code: string; complete: boolean } {
  const open = /```[^\n]*\n/.exec(reply);
  if (!open) return { code: `${reply.trim()}\n`, complete: true };
  const rest = reply.slice(open.index + open[0].length);
  const end = rest.search(/^```/m);
  return {
    code: `${(end === -1 ? rest : rest.slice(0, end)).trimEnd()}\n`,
    complete: end !== -1,
  };
}

/** A small model finds the mistake more often when it sees the failing line. */
function withSourceLine(error: string, code: string): string {
  const line = code.split("\n")[Number(/\(line (\d+)\)$/.exec(error)?.[1] ?? 0) - 1]?.trim();
  return line ? `${error}: ${line}` : error;
}

export type BuildOptions = {
  emitEvent: (event: AgentEventInput) => void;
  askModel: (messages: ChatMessage[], options?: AskOptions) => Promise<string>;
  /** Loads the page and returns the errors it raises. Only in the app. */
  checkPage?: (file: string) => Promise<string[]>;
};

export async function buildProject(
  request: string,
  { emitEvent, askModel, checkPage }: BuildOptions
): Promise<AgentResult> {
  const stack = chooseStack(request);
  const files: Files = {};
  const written = new Map<string, string[]>();

  const result = (success: boolean, summary: string, stopReason?: string): AgentResult => ({
    success,
    summary,
    filesChanged: [...written].map(([path, problems]): AgentFileChange => ({
      path,
      status: "modified",
      verified: problems.length === 0,
      diff: createLocalDiff({ path, before: "", after: files[path]! }),
    })),
    tests: [],
    errors: [...written].flatMap(([path, problems]) =>
      problems.map((problem) => `${path}: ${problem}`)),
    intent: "MODIFY",
    ...(written.has(stack.entry) ? { entry: stack.entry } : {}),
    ...(stopReason ? { stopReason } : {}),
  });

  const write = async (path: string, content: string, problems: string[]) => {
    await writeProjectFile(path, content, { overwrite: true });
    files[path] = content;
    written.set(path, problems);
  };

  const ask = async (
    step: FileStep,
    features: string,
    problems: string[],
    previous: string,
    attempt: number
  ): Promise<{ code: string; problems: string[] }> => {
    const reply = await askModel(
      [
        {
          role: "system",
          content: "You are an expert developer who writes complete, working code. Reply with exactly one fenced code block containing the entire file. No explanations, no placeholders, nothing left out.",
        },
        {
          role: "user",
          content: [
            `PROJECT: ${request}`,
            `TYPE: ${stack.name}`,
            features && `FEATURES:\n${features}`,
            ...(step.context ?? []).map((path) => `${path} (already written):\n\`\`\`\n${files[path]}\`\`\``),
            typeof step.instructions === "string"
              ? step.instructions
              : step.instructions(request),
            problems.length
              ? `Your previous version of ${step.path} had these problems:\n${problems.map((item) => `- ${item}`).join("\n")}\n\nPREVIOUS VERSION:\n\`\`\`\n${previous.slice(0, 6000)}\`\`\`\n\nWrite the complete corrected file.`
              : "",
          ].filter(Boolean).join("\n\n"),
        },
      ],
      { temperature: attempt === 0 ? 0.2 : 0.5, maxTokens: step.maxTokens ?? MAX_FILE_TOKENS }
    );

    const { code: raw, complete: finished } = extractCode(reply);
    const complete = finished || Boolean(step.salvage);
    const usable = finished ? raw : step.salvage?.(raw) ?? raw;
    const code = step.normalize?.(usable) ?? usable;
    return {
      code,
      problems: [
        ...(complete ? [] : ["It was cut off before the end. Write a shorter version that is complete."]),
        ...step.check(code, files),
      ],
    };
  };

  /** Asks until the checks pass; otherwise keeps the attempt with fewest problems. */
  const produce = async (
    step: FileStep,
    features: string,
    startProblems: string[] = []
  ): Promise<void> => {
    emitEvent({ type: "tool.started", tool: "write_file", data: { path: step.path } });
    let best: { code: string; problems: string[] } | undefined;
    let problems = startProblems;
    let previous = files[step.path] ?? "";

    for (let attempt = startProblems.length ? 1 : 0; attempt < MAX_ATTEMPTS; attempt++) {
      const candidate = await ask(step, features, problems, previous, attempt);
      if (!best || candidate.problems.length < best.problems.length) best = candidate;
      if (!candidate.problems.length) break;
      ({ problems } = candidate);
      previous = candidate.code;
      emitEvent({
        type: "correction.started",
        status: "diagnostics_failed",
        path: step.path,
        data: { cycle: attempt + 1, problems },
      });
    }

    await write(step.path, best!.code, best!.problems);
    emitEvent({
      type: "tool.completed",
      tool: "write_file",
      path: step.path,
      status: "completed",
      data: `Wrote ${step.path}`,
    });
    emitEvent({
      type: "verification.completed",
      tool: "verify_file",
      path: step.path,
      status: best!.problems.length ? "failed" : "passed",
      data: best!.problems.join("\n"),
    });
  };

  try {
    if (stack.template) {
      for (const path of await scaffoldProject(getProjectRoot(), stack.template)) {
        files[path] = await readProjectFile(path);
        written.set(path, []);
      }
    }

    let features = "";
    if (stack.steps.length) {
      features = (await askModel(
        [
          { role: "system", content: "You plan small software projects. Reply with a plain list only." },
          {
            role: "user",
            content: `PROJECT: ${request}\nTYPE: ${stack.name}\n\nList the 3 or 4 most important features for a simple first version, one short line each, starting with "- ". Include everything the request asks for. No accounts, servers or external services.`,
          },
        ],
        { temperature: 0.2, maxTokens: 250 }
      ))
        .split("\n")
        .filter((line) => /^\s*([-*•]|\d+[.)])\s+/.test(line))
        .map((line) => `- ${line.replace(/^\s*([-*•]|\d+[.)])\s+/, "").trim()}`)
        .slice(0, 6)
        .join("\n");
    }

    for (const step of stack.steps) {
      await produce(step, features);
    }

    // The real test: does the page load without errors?
    if (stack === WEB && checkPage) {
      const script = WEB.steps[1]!;
      let pageErrors = await checkPage("index.html");
      for (let round = 0; round < MAX_PAGE_FIXES && pageErrors.length; round++) {
        const before = { code: files[script.path]!, problems: written.get(script.path)! };
        await produce(script, features, [
          ...before.problems,
          ...pageErrors.map((error) => `The browser reports: ${withSourceLine(error, before.code)}`),
        ]);
        const remaining = await checkPage("index.html");
        const now = remaining.length + written.get(script.path)!.length;
        if (now > pageErrors.length + before.problems.length) {
          await write(script.path, before.code, before.problems);
        } else {
          pageErrors = remaining;
        }
      }
      written.get(script.path)!.push(...pageErrors);
    }

    const failed = [...written].filter(([, problems]) => problems.length);
    const unsupported = UNSUPPORTED.exec(request)?.[0];
    const summary = [
      `Created a ${stack.name}.`,
      ...(unsupported && stack === WEB
        ? [`I can't set up ${unsupported} projects yet, so this is a plain web version.`]
        : []),
      ...(stack === NEST
        ? ["This is the starter API with a working \"items\" example. Ask me to change it to fit your project."]
        : []),
      ...(features ? ["", "Planned features:", features] : []),
      "",
      failed.length
        ? `${failed.map(([path]) => path).join(", ")} still has problems I could not fix. See the details below.`
        : stack.howToRun,
    ].join("\n");

    return failed.length
      ? result(false, summary, "BUILD_INCOMPLETE")
      : result(true, summary);
  } catch (error) {
    const message = error instanceof Error ? error.message : "The build failed.";
    return {
      ...result(false, `Stopped: ${message}${written.size ? " The files written so far were kept." : ""}`,
        error instanceof ModelError ? error.code : "AGENT_ERROR"),
      errors: [message],
    };
  }
}

import assert from "node:assert/strict";
import { executeTool } from "../ai/tool-executor.js";
import {
  ProjectIndex,
  formatFindSymbols,
  parseSource,
} from "./code-intelligence.js";
import { searchCode } from "./search.js";

const source = `
import { User } from "./user";
export interface Account { id: string }
export type Role = "admin" | "user";
export class AuthService {
  login(user: User) { return user; }
}
export const token = "token";
export function authenticate() { return true; }
`;

const structure = parseSource("fixture.ts", source);
assert.equal(structure.language, "typescript");
assert.deepEqual(
  structure.symbols.map((symbol) => [symbol.name, symbol.type]),
  [
    ["Account", "interface"],
    ["Role", "type"],
    ["AuthService", "class"],
    ["login", "method"],
    ["token", "constant"],
    ["authenticate", "function"],
  ]
);
assert.deepEqual(structure.imports.map((item) => item.source), ["./user"]);
assert.deepEqual(
  structure.exports.map((item) => item.name),
  ["Account", "Role", "AuthService", "token", "authenticate"]
);
assert.equal(
  structure.symbols.find((symbol) => symbol.name === "login")?.exported,
  false
);

const tsx = parseSource(
  "fixture.tsx",
  "import React from 'react'; export const App = () => <main />;"
);
assert.equal(tsx.language, "tsx");
assert.equal(tsx.symbols[0]?.name, "App");

const javascript = parseSource(
  "fixture.jsx",
  "import { render } from 'ui'; export function renderApp() { return render(<div />); }"
);
assert.equal(javascript.language, "jsx");
assert.equal(javascript.symbols[0]?.name, "renderApp");

const malformed = parseSource(
  "broken.ts",
  "export function broken( {"
);
assert.ok(malformed.parseError);
assert.deepEqual(malformed.symbols, []);

const index = new ProjectIndex();
await index.build();
const selfStructure = await index.reindexFile("src/tools/code-intelligence.ts");
assert.ok(selfStructure?.symbols.some((symbol) => symbol.name === "ProjectIndex"));
assert.equal(index.findSymbols("ProjectIndex", "class").length, 1);
assert.ok((await index.reindexFile("src/does-not-exist.ts")) === null);
index.removeFile("src/tools/code-intelligence.ts");
assert.equal(index.findSymbols("ProjectIndex").length, 0);

const symbolOutput = await executeTool({
  name: "find_symbol",
  arguments: { name: "ProjectIndex", type: "class" },
});
assert.match(symbolOutput, /Found 1 symbol/);
assert.match(symbolOutput, /src\/tools\/code-intelligence\.ts/);

const structureOutput = await executeTool({
  name: "get_file_structure",
  arguments: { path: "src/tools/code-intelligence.ts" },
});
assert.match(structureOutput, /imports:/);
assert.match(structureOutput, /exports:/);
assert.doesNotMatch(structureOutput, /import type \{/);

const referenceOutput = await executeTool({
  name: "find_references",
  arguments: { name: "ProjectIndex" },
});
assert.match(referenceOutput, /definition:/);
assert.match(referenceOutput, /reference:/);

const securityOutput = await executeTool({
  name: "get_file_structure",
  arguments: { path: "../package.json" },
});
assert.match(securityOutput, /TOOL ERROR/);

const searchOutput = await searchCode("ProjectIndex");
assert.match(searchOutput, /code-intelligence\.ts/);

console.log("code intelligence tests passed");

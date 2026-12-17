import assert from "node:assert/strict";
import {
  mkdir,
  rm,
  writeFile,
} from "node:fs/promises";
import {
  getDiagnosticReport,
  formatDiagnostics,
} from "./diagnostics.js";
import { executeTool } from "../ai/tool-executor.js";

const fixtureDirectory = "src/__diagnostics_fixture__";
const fixturePath = `${fixtureDirectory}/example.ts`;
const tsxPath = `${fixtureDirectory}/component.tsx`;
const jsPath = `${fixtureDirectory}/example.js`;

await mkdir(fixtureDirectory, { recursive: true });

try {
  await writeFile(
    fixturePath,
    "export function add(a: number, b: number) { return a + b; }\n",
    "utf8"
  );
  const valid = await getDiagnosticReport(fixturePath, "file");
  assert.equal(valid.errorCount, 0);
  assert.equal(valid.success, true);

  await writeFile(
    fixturePath,
    "export function add(a: number, b: number): number { const result: number = a + 'hello'; return result; }\n",
    "utf8"
  );
  const typeError = await getDiagnosticReport(fixturePath, "file");
  assert.ok(typeError.errorCount > 0);
  assert.ok(typeError.diagnostics.some((item) => item.line === 1));
  assert.match(formatDiagnostics(typeError), /ERROR TS/);

  await writeFile(
    fixturePath,
    "import { missing } from './does-not-exist.js'; export const value = missing;\n",
    "utf8"
  );
  const moduleError = await getDiagnosticReport(fixturePath, "file");
  assert.ok(moduleError.diagnostics.some((item) => /module/i.test(item.message)));

  await writeFile(
    fixturePath,
    "export function broken( {\n",
    "utf8"
  );
  const syntaxError = await getDiagnosticReport(fixturePath, "file");
  assert.ok(syntaxError.errorCount > 0);

  await writeFile(
    tsxPath,
    "export const App = () => <main />;\n",
    "utf8"
  );
  const tsxReport = await getDiagnosticReport(tsxPath, "file");
  assert.equal(tsxReport.success, true);

  await writeFile(
    jsPath,
    "export function render(value) { return value; }\n",
    "utf8"
  );
  const jsReport = await getDiagnosticReport(jsPath, "file");
  assert.equal(jsReport.errorCount, 0);

  const projectReport = await getDiagnosticReport(undefined, "project");
  assert.ok(Array.isArray(projectReport.filesChecked));

  const toolOutput = await executeTool({
    name: "get_diagnostics",
    arguments: { path: fixturePath, scope: "file" },
  });
  assert.match(toolOutput, /Diagnostics for/);

  const securityOutput = await executeTool({
    name: "get_diagnostics",
    arguments: { path: "../outside.ts", scope: "file" },
  });
  assert.match(securityOutput, /DIAGNOSTICS FAILED|TOOL ERROR/);
} finally {
  await rm(fixtureDirectory, { recursive: true, force: true });
}

console.log("diagnostics tests passed");

import { stat } from "node:fs/promises";
import path from "node:path";
import Parser, { type SyntaxNode } from "tree-sitter";
import typescriptGrammars from "tree-sitter-typescript";
import javascriptGrammar from "tree-sitter-javascript";
import {
  readProjectFile,
} from "./files.js";
import {
  listProjectFiles,
} from "./project.js";

export type SupportedLanguage =
  | "typescript"
  | "tsx"
  | "javascript"
  | "jsx";

export type SymbolType =
  | "function"
  | "class"
  | "method"
  | "interface"
  | "type"
  | "variable"
  | "constant";

export type CodeSymbol = {
  name: string;
  type: SymbolType;
  file: string;
  startLine: number;
  endLine: number;
  exported: boolean;
};

export type ImportInfo = {
  source: string;
  file: string;
  startLine: number;
};

export type ExportInfo = {
  name: string;
  type: SymbolType | "unknown";
  file: string;
  startLine: number;
};

export type FileStructure = {
  path: string;
  language: SupportedLanguage;
  symbols: CodeSymbol[];
  imports: ImportInfo[];
  exports: ExportInfo[];
  parseError?: string;
};

type IndexedFile = FileStructure & {
  signature: string;
};

type NodeMatch = {
  node: SyntaxNode;
  type: SymbolType;
  name: string;
};

const SOURCE_EXTENSIONS: Record<string, SupportedLanguage> = {
  ".ts": "typescript",
  ".tsx": "tsx",
  ".js": "javascript",
  ".jsx": "jsx",
};

const MAX_RESULTS = 50;

export function languageForPath(
  filePath: string
): SupportedLanguage | null {
  return SOURCE_EXTENSIONS[
    path.extname(filePath).toLowerCase()
  ] ?? null;
}

function lineNumber(node: SyntaxNode): number {
  return node.startPosition.row + 1;
}

function endLineNumber(node: SyntaxNode): number {
  return node.endPosition.row + 1;
}

function nodeName(node: SyntaxNode): string | null {
  const name = node.childForFieldName("name");
  if (name?.text) return name.text;

  const identifier = node.namedChildren.find(
    (child) => child.type === "identifier" || child.type === "type_identifier"
  );
  return identifier?.text ?? null;
}

function isExported(node: SyntaxNode): boolean {
  if (node.type === "method_definition") return false;

  let current: SyntaxNode | null = node;
  while (current && current.parent) {
    if (
      current.parent.type === "export_statement"
    ) {
      return true;
    }

    if (
      current.type.endsWith("_declaration") ||
      current.type === "lexical_declaration"
    ) {
      return false;
    }

    current = current.parent;
  }
  return false;
}

function collectNodes(
  root: SyntaxNode,
  callback: (node: SyntaxNode) => void
): void {
  callback(root);
  for (const child of root.namedChildren) {
    collectNodes(child, callback);
  }
}

function classifyDeclaration(
  node: SyntaxNode
): NodeMatch | null {
  const typeMap: Record<string, SymbolType> = {
    function_declaration: "function",
    generator_function_declaration: "function",
    class_declaration: "class",
    method_definition: "method",
    interface_declaration: "interface",
    type_alias_declaration: "type",
  };

  const symbolType = typeMap[node.type];
  if (symbolType) {
    const name = nodeName(node);
    return name ? { node, type: symbolType, name } : null;
  }

  if (node.type !== "variable_declarator") return null;
  const name = nodeName(node);
  if (!name) return null;

  const declaration = node.parent;
  const declarationText = declaration?.text ?? "";
  const variableType = /\bconst\b/.test(declarationText)
    ? "constant"
    : "variable";

  return {
    node,
    type: variableType,
    name,
  };
}

function extractImport(
  node: SyntaxNode,
  filePath: string
): ImportInfo | null {
  if (node.type !== "import_statement") return null;
  const sourceNode = node.namedChildren.find(
    (child) => child.type === "string"
  );
  const source = sourceNode?.text.replace(/^['"]|['"]$/g, "");
  return source
    ? {
        source,
        file: filePath,
        startLine: lineNumber(node),
      }
    : null;
}

function exportName(
  node: SyntaxNode
): { name: string; type: SymbolType | "unknown" } | null {
  const declaration = node.namedChildren.find(
    (child) => child.type.endsWith("declaration") || child.type === "lexical_declaration"
  );
  const match = declaration ? classifyDeclaration(declaration) : null;
  if (match) return { name: match.name, type: match.type };

  const nestedVariable = declaration?.namedChildren.find(
    (child) => child.type === "variable_declarator"
  );
  const variableMatch = nestedVariable
    ? classifyDeclaration(nestedVariable)
    : null;
  if (variableMatch) {
    return {
      name: variableMatch.name,
      type: variableMatch.type,
    };
  }

  const text = node.text;
  const named = text.match(/\b(?:as\s+)?([A-Za-z_$][\w$]*)\s*;?$/);
  return named ? { name: named[1]!, type: "unknown" } : null;
}

function parserFor(
  language: SupportedLanguage
): Parser {
  const parser = new Parser();
  const grammar = language === "typescript"
    ? typescriptGrammars.typescript
    : language === "tsx"
      ? typescriptGrammars.tsx
      : javascriptGrammar;
  parser.setLanguage(grammar);
  return parser;
}

export function parseSource(
  filePath: string,
  source: string
): FileStructure {
  const language = languageForPath(filePath);
  if (!language) {
    throw new Error(`Unsupported source language: ${filePath}`);
  }

  try {
    const tree = parserFor(language).parse(source);
    const symbols: CodeSymbol[] = [];
    const imports: ImportInfo[] = [];
    const exports: ExportInfo[] = [];
    const seenSymbols = new Set<string>();

    collectNodes(tree.rootNode, (node) => {
      const match = classifyDeclaration(node);
      if (match) {
        const key = `${match.type}:${match.name}:${lineNumber(match.node)}`;
        if (!seenSymbols.has(key)) {
          seenSymbols.add(key);
          symbols.push({
            name: match.name,
            type: match.type,
            file: filePath,
            startLine: lineNumber(match.node),
            endLine: endLineNumber(match.node),
            exported: isExported(match.node),
          });
        }
      }

      const importInfo = extractImport(node, filePath);
      if (importInfo) imports.push(importInfo);

      if (node.type === "export_statement") {
        const exported = exportName(node);
        if (exported) {
          exports.push({
            ...exported,
            file: filePath,
            startLine: lineNumber(node),
          });
        }
      }
    });

    return {
      path: filePath,
      language,
      symbols,
      imports,
      exports,
      ...(tree.rootNode.hasError ? { parseError: "Source contains parser errors." } : {}),
    };
  } catch (error) {
    return {
      path: filePath,
      language,
      symbols: [],
      imports: [],
      exports: [],
      parseError: error instanceof Error ? error.message : "Parser failed.",
    };
  }
}

function formatSymbol(symbol: CodeSymbol): string {
  return `${symbol.name}\ntype: ${symbol.type}\nfile: ${symbol.file}\nlines: ${symbol.startLine}-${symbol.endLine}\nexported: ${symbol.exported}`;
}

export class ProjectIndex {
  private readonly files = new Map<string, IndexedFile>();

  async build(): Promise<void> {
    const files = await listProjectFiles();
    const sourceFiles = files.filter((file) => languageForPath(file));
    const current = new Set(sourceFiles);

    for (const filePath of this.files.keys()) {
      if (!current.has(filePath)) this.files.delete(filePath);
    }

    await Promise.all(sourceFiles.map((filePath) => this.reindexFile(filePath)));
  }

  async reindexFile(filePath: string): Promise<FileStructure | null> {
    if (!languageForPath(filePath)) {
      return null;
    }

    try {
      const source = await readProjectFile(filePath);
      const fileStat = await stat(path.resolve(process.cwd(), filePath));
      const signature = `${fileStat.mtimeMs}:${fileStat.size}`;
      const existing = this.files.get(filePath);
      if (existing?.signature === signature) return existing;

      const structure = parseSource(filePath, source);
      this.files.set(filePath, { ...structure, signature });
      return structure;
    } catch {
      this.files.delete(filePath);
      return null;
    }
  }

  removeFile(filePath: string): void {
    this.files.delete(filePath);
  }

  getFileStructure(filePath: string): FileStructure | null {
    return this.files.get(filePath) ?? null;
  }

  findSymbols(
    name: string,
    type?: SymbolType
  ): CodeSymbol[] {
    return Array.from(this.files.values())
      .flatMap((file) => file.symbols)
      .filter((symbol) => symbol.name === name && (!type || symbol.type === type))
      .slice(0, MAX_RESULTS);
  }

  findReferences(name: string): Array<{
    file: string;
    line: number;
    kind: "definition" | "reference";
  }> {
    const references: Array<{
      file: string;
      line: number;
      kind: "definition" | "reference";
    }> = [];
    for (const file of this.files.values()) {
      for (const symbol of file.symbols) {
        if (symbol.name === name) {
          references.push({ file: symbol.file, line: symbol.startLine, kind: "definition" });
        }
      }
    }

    return references.slice(0, MAX_RESULTS);
  }

  async findReferencesFromSource(name: string): Promise<Array<{
    file: string;
    line: number;
    kind: "definition" | "reference";
  }>> {
    const references = this.findReferences(name);
    const files = Array.from(this.files.values());
    for (const file of files) {
      const source = await readProjectFile(file.path).catch(() => "");
      const lines = source.split("\n");
      lines.forEach((line, index) => {
        if (!identifierPatternFor(name).test(line)) return;
        const isDefinition = references.some(
          (reference) => reference.file === file.path && reference.line === index + 1 && reference.kind === "definition"
        );
        if (!isDefinition) references.push({ file: file.path, line: index + 1, kind: "reference" });
      });
    }
    return references.slice(0, MAX_RESULTS);
  }
}

function identifierPatternFor(name: string): RegExp {
  return new RegExp(`\\b${name.replace(/[.*+?^${}()|[\\]\\]/g, "\\\\$&")}\\b`);
}

let sharedIndex: ProjectIndex | null = null;
let buildPromise: Promise<ProjectIndex> | null = null;

/** Drop the cached index, e.g. after the workspace folder changes. */
export function resetProjectIndex(): void {
  sharedIndex = null;
  buildPromise = null;
}

export async function getProjectIndex(): Promise<ProjectIndex> {
  if (sharedIndex) return sharedIndex;
  if (!buildPromise) {
    buildPromise = (async () => {
      const index = new ProjectIndex();
      await index.build();
      sharedIndex = index;
      return index;
    })();
  }
  return buildPromise;
}

export async function findSymbols(
  name: string,
  type?: SymbolType
): Promise<CodeSymbol[]> {
  const index = await getProjectIndex();
  await index.build();
  return index.findSymbols(name, type);
}

export async function getFileStructure(
  filePath: string
): Promise<FileStructure> {
  const language = languageForPath(filePath);
  if (!language) throw new Error(`Unsupported source language: ${filePath}`);
  const index = await getProjectIndex();
  const structure = await index.reindexFile(filePath);
  if (!structure) throw new Error(`Unable to index file: ${filePath}`);
  return structure;
}

export async function findReferences(
  name: string
): Promise<Array<{ file: string; line: number; kind: "definition" | "reference" }>> {
  const index = await getProjectIndex();
  await index.build();
  return await index.findReferencesFromSource(name);
}

export function formatFindSymbols(
  symbols: CodeSymbol[],
  name: string
): string {
  if (!symbols.length) return `No symbols found for: ${name}`;
  return [`Found ${symbols.length} symbol${symbols.length === 1 ? "" : "s"}:`, "", ...symbols.map(formatSymbol)].join("\n\n");
}

export function formatFileStructure(
  structure: FileStructure
): string {
  const lines = structure.symbols.map((symbol) => `${symbol.name} (${symbol.type})`);
  return [
    `${structure.path} (${structure.language})`,
    "",
    ...lines,
    "",
    "imports:",
    ...structure.imports.map((item) => `  ${item.source}`),
    "",
    "exports:",
    ...structure.exports.map((item) => `  ${item.name} (${item.type})`),
    ...(structure.parseError ? ["", `parse warning: ${structure.parseError}`] : []),
  ].join("\n");
}

export function formatReferences(
  references: Array<{ file: string; line: number; kind: "definition" | "reference" }>,
  name: string
): string {
  if (!references.length) return `No references found for: ${name}`;
  return [`Found ${references.length} result${references.length === 1 ? "" : "s"} for ${name}:`, "", ...references.map((reference) => `${reference.kind}: ${reference.file}:${reference.line}`)].join("\n");
}

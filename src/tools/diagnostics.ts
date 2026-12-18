import path from "node:path";
import * as ts from "typescript";
import {
  listProjectFiles,
} from "./project.js";
import {
  readProjectFile,
} from "./files.js";

export type DiagnosticSeverity =
  | "error"
  | "warning"
  | "suggestion"
  | "message";

export type CodeDiagnostic = {
  file: string;
  severity: DiagnosticSeverity;
  message: string;
  line: number;
  column: number;
  endLine: number;
  endColumn: number;
  code: number;
};

export type DiagnosticScope = "file" | "project";

export type DiagnosticReport = {
  success: boolean;
  scope: DiagnosticScope;
  filesChecked: string[];
  diagnostics: CodeDiagnostic[];
  errorCount: number;
  warningCount: number;
  failure?: string;
};

const SOURCE_EXTENSIONS = new Set([
  ".ts",
  ".tsx",
  ".js",
  ".jsx",
]);

const DEFAULT_OPTIONS: ts.CompilerOptions = {
  allowJs: true,
  checkJs: false,
  noEmit: true,
  jsx: ts.JsxEmit.Preserve,
  module: ts.ModuleKind.NodeNext,
  moduleResolution: ts.ModuleResolutionKind.NodeNext,
  target: ts.ScriptTarget.ESNext,
  skipLibCheck: true,
};

function isSupportedSource(
  filePath: string
): boolean {
  return SOURCE_EXTENSIONS.has(
    path.extname(filePath).toLowerCase()
  );
}

function relativeFilePath(
  fileName: string
): string {
  return path.relative(process.cwd(), fileName).replaceAll(path.sep, "/");
}

function severityFor(
  category: ts.DiagnosticCategory
): DiagnosticSeverity {
  switch (category) {
    case ts.DiagnosticCategory.Error:
      return "error";
    case ts.DiagnosticCategory.Warning:
      return "warning";
    case ts.DiagnosticCategory.Suggestion:
      return "suggestion";
    default:
      return "message";
  }
}

function diagnosticPosition(
  diagnostic: ts.Diagnostic,
  sourceFile?: ts.SourceFile
): Pick<CodeDiagnostic, "line" | "column" | "endLine" | "endColumn"> {
  if (!sourceFile || diagnostic.start === undefined) {
    return {
      line: 1,
      column: 1,
      endLine: 1,
      endColumn: 1,
    };
  }

  const start = sourceFile.getLineAndCharacterOfPosition(
    diagnostic.start
  );
  const endPosition = diagnostic.start + (diagnostic.length ?? 1);
  const end = sourceFile.getLineAndCharacterOfPosition(
    Math.min(endPosition, sourceFile.getFullText().length)
  );

  return {
    line: start.line + 1,
    column: start.character + 1,
    endLine: end.line + 1,
    endColumn: end.character + 1,
  };
}

function toDiagnostic(
  diagnostic: ts.Diagnostic
): CodeDiagnostic {
  const sourceFile = diagnostic.file;
  return {
    file: sourceFile ? relativeFilePath(sourceFile.fileName) : "project",
    severity: severityFor(diagnostic.category),
    message: ts.flattenDiagnosticMessageText(
      diagnostic.messageText,
      "\n"
    ),
    code: diagnostic.code,
    ...diagnosticPosition(diagnostic, sourceFile),
  };
}

function findConfigPath(): string | undefined {
  return ts.findConfigFile(
    process.cwd(),
    ts.sys.fileExists,
    "tsconfig.json"
  );
}

function loadProjectOptions(): {
  options: ts.CompilerOptions;
  fileNames: string[];
  configError?: string;
} {
  const configPath = findConfigPath();
  if (!configPath) {
    return {
      options: DEFAULT_OPTIONS,
      fileNames: [],
    };
  }

  const config = ts.readConfigFile(
    configPath,
    ts.sys.readFile
  );

  if (config.error) {
    return {
      options: DEFAULT_OPTIONS,
      fileNames: [],
      configError: ts.flattenDiagnosticMessageText(
        config.error.messageText,
        "\n"
      ),
    };
  }

  const parsed = ts.parseJsonConfigFileContent(
    config.config,
    ts.sys,
    path.dirname(configPath),
    undefined,
    configPath
  );

  return {
    options: {
      ...parsed.options,
      noEmit: true,
    },
    fileNames: parsed.fileNames,
    ...(parsed.errors.length
      ? {
          configError: parsed.errors
            .map((error) =>
              ts.flattenDiagnosticMessageText(
                error.messageText,
                "\n"
              )
            )
            .join("\n"),
        }
      : {}),
  };
}

function createProgram(
  rootNames: string[],
  options: ts.CompilerOptions
): ts.Program {
  return ts.createProgram({
    rootNames,
    options,
  });
}

function reportFromDiagnostics(
  scope: DiagnosticScope,
  fileNames: string[],
  diagnostics: ts.Diagnostic[],
  failure?: string
): DiagnosticReport {
  const normalized = diagnostics.map(toDiagnostic);
  return {
    success: !failure && !normalized.some((item) => item.severity === "error"),
    scope,
    filesChecked: fileNames.map((file) => relativeFilePath(file)),
    diagnostics: normalized,
    errorCount: normalized.filter((item) => item.severity === "error").length,
    warningCount: normalized.filter((item) => item.severity === "warning").length,
    ...(failure ? { failure } : {}),
  };
}

export async function getDiagnosticReport(
  filePath?: string,
  scope: DiagnosticScope = filePath ? "file" : "project"
): Promise<DiagnosticReport> {
  if (filePath && !isSupportedSource(filePath)) {
    return {
      success: false,
      scope,
      filesChecked: [],
      diagnostics: [],
      errorCount: 0,
      warningCount: 0,
      failure: `Unsupported source file: ${filePath}`,
    };
  }

  if (filePath) {
    try {
      await readProjectFile(filePath);
    } catch (error) {
      return {
        success: false,
        scope,
        filesChecked: [],
        diagnostics: [],
        errorCount: 0,
        warningCount: 0,
        failure: error instanceof Error ? error.message : "File could not be read.",
      };
    }
  }

  const project = loadProjectOptions();
  const absoluteTarget = filePath
    ? path.resolve(process.cwd(), filePath)
    : undefined;
  const rootNames = scope === "project"
    ? project.fileNames
    : project.fileNames.includes(absoluteTarget!)
      ? project.fileNames
      : [absoluteTarget!];

  if (!rootNames.length) {
    const sourceFiles = (await listProjectFiles()).filter(isSupportedSource);
    rootNames.push(...sourceFiles.map((file) => path.resolve(process.cwd(), file)));
  }

  const program = createProgram(rootNames, project.options);
  const sourceFile = absoluteTarget
    ? program.getSourceFile(absoluteTarget)
    : undefined;
  const diagnostics = sourceFile
    ? [
        ...program.getSyntacticDiagnostics(sourceFile),
        ...program.getSemanticDiagnostics(sourceFile),
      ]
    : [
        ...program.getSyntacticDiagnostics(),
        ...program.getSemanticDiagnostics(),
      ];
  const filtered = filePath
    ? diagnostics.filter((item) => item.file?.fileName === absoluteTarget)
    : diagnostics;

  return reportFromDiagnostics(
    scope,
    filePath ? [absoluteTarget!] : rootNames,
    filtered,
    project.configError
  );
}

export function formatDiagnostics(
  report: DiagnosticReport
): string {
  if (report.failure) {
    return `DIAGNOSTICS FAILED\n${report.failure}`;
  }

  const heading = report.scope === "file" && report.filesChecked[0]
    ? `Diagnostics for:\n\n${report.filesChecked[0]}`
    : "Project diagnostics";
  const summary = `${report.errorCount} error${report.errorCount === 1 ? "" : "s"}, ${report.warningCount} warning${report.warningCount === 1 ? "" : "s"}`;

  if (!report.diagnostics.length) {
    return `${heading}\n\nNo diagnostics found.\n\n${summary}`;
  }

  const details = report.diagnostics.map((diagnostic) =>
    `${diagnostic.severity.toUpperCase()} TS${diagnostic.code}\n${diagnostic.file}:${diagnostic.line}:${diagnostic.column}\n${diagnostic.message}`
  );
  return [heading, "", summary, "", ...details].join("\n\n");
}

export async function getDiagnostics(
  filePath?: string,
  scope: DiagnosticScope = filePath ? "file" : "project"
): Promise<string> {
  const report = await getDiagnosticReport(filePath, scope);
  return formatDiagnostics(report);
}

export async function getDiagnosticsEventData(
  filePath?: string,
  scope: DiagnosticScope = filePath ? "file" : "project"
): Promise<DiagnosticReport> {
  return await getDiagnosticReport(filePath, scope);
}

/**
 * Parse-only syntax check (no type program): fast enough to run before
 * writing a file, so broken code never lands on disk.
 */
export function findSyntaxErrors(
  filePath: string,
  content: string
): string[] {
  if (!isSupportedSource(filePath)) return [];

  const sourceFile = ts.createSourceFile(
    filePath,
    content,
    ts.ScriptTarget.Latest,
    true,
    filePath.endsWith(".tsx") || filePath.endsWith(".jsx")
      ? ts.ScriptKind.TSX
      : undefined
  );

  return ((sourceFile as unknown as { parseDiagnostics?: ts.Diagnostic[] }).parseDiagnostics ?? [])
    .map((diagnostic) => {
      const position = diagnostic.start !== undefined
        ? sourceFile.getLineAndCharacterOfPosition(diagnostic.start)
        : undefined;
      const message = ts.flattenDiagnosticMessageText(diagnostic.messageText, " ");
      return position
        ? `line ${position.line + 1}: ${message}`
        : message;
    })
    .slice(0, 5);
}

// Undefined name (2304, 2552), use before declaration (2448), assignment to a
// constant (2588). Each one throws at run time, whatever the types are.
const CERTAIN_CRASHES = new Set([2304, 2552, 2448, 2588]);

/**
 * Mistakes in one file that are sure to crash it, found without the project's
 * packages. Type errors are left out: they would mostly be missing packages.
 */
export function findCertainCrashes(
  fileName: string,
  content: string
): string[] {
  // Read JavaScript as TypeScript: in .js files "input.value = 1" silently
  // declares "input" instead of reporting that it does not exist.
  const file = path.join(path.sep, fileName.replace(/\.js$/, ".ts"));
  const options: ts.CompilerOptions = {
    noEmit: true,
    noResolve: true,
    types: [],
    target: ts.ScriptTarget.ESNext,
    jsx: ts.JsxEmit.Preserve,
    lib: ["lib.esnext.d.ts", "lib.dom.d.ts", "lib.dom.iterable.d.ts"],
  };
  const host = ts.createCompilerHost(options);
  const readSource = host.getSourceFile.bind(host);
  host.getSourceFile = (name, languageVersion) =>
    name === file
      ? ts.createSourceFile(name, content, languageVersion, true)
      : readSource(name, languageVersion);

  const program = ts.createProgram([file], options, host);
  const source = program.getSourceFile(file);
  if (!source) return [];

  return [...new Set(
    program.getSemanticDiagnostics(source)
      .filter((item) => CERTAIN_CRASHES.has(item.code))
      .map((item) => {
        const { line } = source.getLineAndCharacterOfPosition(item.start ?? 0);
        return `line ${line + 1}: ${ts.flattenDiagnosticMessageText(item.messageText, " ")}`;
      })
  )].slice(0, 5);
}

/** Exported names, so a full-file rewrite cannot silently drop code. */
export function exportedNames(
  content: string
): string[] {
  const names = new Set<string>();
  const pattern = /export\s+(?:default\s+)?(?:async\s+)?(?:function|class|const|let|var|interface|type|enum)\s+([A-Za-z_$][\w$]*)/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(content))) {
    names.add(match[1]!);
  }
  return [...names];
}

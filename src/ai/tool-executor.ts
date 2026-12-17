
import {
  readProjectFile,
  writeProjectFile,
  editProjectFile,
} from "../tools/files.js";

import { listProjectFiles } from "../tools/project.js";
import { searchCode } from "../tools/search.js";
import { verifyFile } from "../tools/verify.js";
import {
  getProjectDiff,
  getGitStatus,
} from "../tools/diff.js";
import { runTerminal } from "../tools/terminal.js";
import {
  getDiagnostics,
  type DiagnosticScope,
} from "../tools/diagnostics.js";
import {
  findReferences,
  findSymbols,
  formatFileStructure,
  formatFindSymbols,
  formatReferences,
  getFileStructure,
  type SymbolType,
} from "../tools/code-intelligence.js";

type ToolCall = {
  name: string;
  arguments: any;
};

export async function executeTool(
  toolCall: ToolCall
): Promise<string> {
  switch (toolCall.name) {
    case "read_file": {
      const filePath =
        toolCall.arguments?.path;

      if (!filePath) {
        return "TOOL ERROR: read_file requires a path.";
      }

      try {
        return await readProjectFile(
          filePath
        );
      } catch (error) {
        return `TOOL ERROR: ${
          error instanceof Error
            ? error.message
            : "Unknown error"
        }`;
      }
    }

    case "write_file": {
      const filePath =
        toolCall.arguments?.path;

      const content =
        toolCall.arguments?.content;

      if (!filePath) {
        return "TOOL ERROR: write_file requires a path.";
      }

      if (
        typeof content !== "string"
      ) {
        return "TOOL ERROR: write_file requires content as a string.";
      }

      try {
        return await writeProjectFile(
          filePath,
          content,
          // Only the agent runtime sets this, after its own checks.
          { overwrite: toolCall.arguments?.overwrite === true }
        );
      } catch (error) {
        return `TOOL ERROR: ${
          error instanceof Error
            ? error.message
            : "Unknown error"
        }`;
      }
    }

    case "edit_file": {
      const filePath =
        toolCall.arguments?.path;

      const oldText =
        toolCall.arguments?.oldText;

      const newText =
        toolCall.arguments?.newText;

      if (!filePath) {
        return "TOOL ERROR: edit_file requires a path.";
      }

      if (
        typeof oldText !== "string"
      ) {
        return "TOOL ERROR: edit_file requires oldText as a string.";
      }

      if (
        typeof newText !== "string"
      ) {
        return "TOOL ERROR: edit_file requires newText as a string.";
      }

      try {
        return await editProjectFile(
          filePath,
          oldText,
          newText
        );
      } catch (error) {
        return `TOOL ERROR: ${
          error instanceof Error
            ? error.message
            : "Unknown error"
        }`;
      }
    }

    case "list_files": {
      const requestedPath =
        toolCall.arguments?.path ?? ".";

      try {
        const files =
          await listProjectFiles(
            requestedPath
          );

        return JSON.stringify(
          files,
          null,
          2
        );
      } catch (error) {
        return `TOOL ERROR: ${
          error instanceof Error
            ? error.message
            : "Unknown error"
        }`;
      }
    }

    case "search_code": {
      const query =
        toolCall.arguments?.query;

      if (!query) {
        return "TOOL ERROR: search_code requires a query.";
      }

      try {
        return await searchCode(query);
      } catch (error) {
        return `TOOL ERROR: ${
          error instanceof Error
            ? error.message
            : "Unknown error"
        }`;
      }
    }

    case "find_symbol": {
      const name = toolCall.arguments?.name;
      const type = toolCall.arguments?.type as SymbolType | undefined;

      if (!name || typeof name !== "string") {
        return "TOOL ERROR: find_symbol requires a name.";
      }

      try {
        return formatFindSymbols(
          await findSymbols(name, type),
          name
        );
      } catch (error) {
        return `TOOL ERROR: ${error instanceof Error ? error.message : "Symbol search failed."}`;
      }
    }

    case "find_references": {
      const name = toolCall.arguments?.name;

      if (!name || typeof name !== "string") {
        return "TOOL ERROR: find_references requires a name.";
      }

      try {
        return formatReferences(
          await findReferences(name),
          name
        );
      } catch (error) {
        return `TOOL ERROR: ${error instanceof Error ? error.message : "Reference search failed."}`;
      }
    }

    case "get_file_structure": {
      const filePath = toolCall.arguments?.path;

      if (!filePath || typeof filePath !== "string") {
        return "TOOL ERROR: get_file_structure requires a path.";
      }

      try {
        return formatFileStructure(
          await getFileStructure(filePath)
        );
      } catch (error) {
        return `TOOL ERROR: ${error instanceof Error ? error.message : "File structure lookup failed."}`;
      }
    }

    case "get_diagnostics": {
      const filePath = toolCall.arguments?.path;
      const requestedScope = toolCall.arguments?.scope;
      const scope: DiagnosticScope = requestedScope === "file"
        ? "file"
        : requestedScope === "project"
          ? "project"
          : filePath
            ? "file"
            : "project";

      if (filePath !== undefined && typeof filePath !== "string") {
        return "TOOL ERROR: get_diagnostics path must be a string.";
      }

      try {
        return await getDiagnostics(filePath, scope);
      } catch (error) {
        return `TOOL ERROR: ${error instanceof Error ? error.message : "Diagnostics failed."}`;
      }
    }

    case "verify_file": {
      const filePath =
        toolCall.arguments?.path;

      const expectedText =
        toolCall.arguments?.expectedText;

      const unexpectedText =
        toolCall.arguments?.unexpectedText;

      if (!filePath) {
        return "TOOL ERROR: verify_file requires a path.";
      }

      if (
        typeof expectedText !== "string"
      ) {
        return "TOOL ERROR: verify_file requires expectedText as a string.";
      }

      if (
        unexpectedText !== undefined &&
        typeof unexpectedText !== "string"
      ) {
        return "TOOL ERROR: verify_file requires unexpectedText as a string.";
      }

      try {
        return await verifyFile(
          filePath,
          expectedText,
          unexpectedText
        );
      } catch (error) {
        return `TOOL ERROR: ${
          error instanceof Error
            ? error.message
            : "Unknown error"
        }`;
      }
    }

    case "get_diff": {
      try {
        return await getProjectDiff(
          Array.isArray(
            toolCall.arguments?.snapshots
          )
            ? toolCall.arguments.snapshots
            : []
        );
      } catch (error) {
        return `TOOL ERROR: ${
          error instanceof Error
            ? error.message
            : "Unknown error"
        }`;
      }
    }

    case "git_status": {
      try {
        return await getGitStatus();
      } catch (error) {
        return `TOOL ERROR: ${
          error instanceof Error
            ? error.message
            : "Unknown error"
        }`;
      }
    }

    case "run_terminal": {
      const command =
        toolCall.arguments?.command;

      if (!command) {
        return "TOOL ERROR: run_terminal requires a command.";
      }

      try {
        return await runTerminal(
          command
        );
      } catch (error) {
        return `TOOL ERROR: ${
          error instanceof Error
            ? error.message
            : "Unknown error"
        }`;
      }
    }

    default:
      return `TOOL ERROR: Unknown tool "${toolCall.name}".`;
  }
}


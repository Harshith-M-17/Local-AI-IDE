import { loader } from "@monaco-editor/react";
import * as monaco from "monaco-editor";
import EditorWorker from "monaco-editor/esm/vs/editor/editor.worker?worker";
import CssWorker from "monaco-editor/esm/vs/language/css/css.worker?worker";
import HtmlWorker from "monaco-editor/esm/vs/language/html/html.worker?worker";
import JsonWorker from "monaco-editor/esm/vs/language/json/json.worker?worker";
import TsWorker from "monaco-editor/esm/vs/language/typescript/ts.worker?worker";

/*
 * Bundle the editor. By default @monaco-editor/react downloads it from a CDN,
 * which breaks offline use and puts remote code in a window with file access.
 */
self.MonacoEnvironment = {
  getWorker(_id, label) {
    switch (label) {
      case "css":
      case "scss":
      case "less":
        return new CssWorker();
      case "html":
        return new HtmlWorker();
      case "json":
        return new JsonWorker();
      case "typescript":
      case "javascript":
        return new TsWorker();
      default:
        return new EditorWorker();
    }
  },
};

loader.config({ monaco });

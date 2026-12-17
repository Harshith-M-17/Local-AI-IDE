declare module "tree-sitter" {
  export type Point = {
    row: number;
    column: number;
  };

  export class SyntaxNode {
    type: string;
    text: string;
    namedChildren: SyntaxNode[];
    parent: SyntaxNode | null;
    startPosition: Point;
    endPosition: Point;
    hasError: boolean;
    childForFieldName(name: string): SyntaxNode | null;
  }

  export default class Parser {
    static Language: unknown;
    setLanguage(language: unknown): void;
    parse(input: string): { rootNode: SyntaxNode };
  }
}

declare module "tree-sitter-typescript" {
  import type Parser from "tree-sitter";
  export const typescript: unknown;
  export const tsx: unknown;
  const grammars: {
    typescript: unknown;
    tsx: unknown;
  };
  export default grammars;
}

declare module "tree-sitter-javascript" {
  const javascript: unknown;
  export default javascript;
}

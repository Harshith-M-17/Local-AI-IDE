import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const MAX_RESULTS = 50;

const SEARCH_GLOBS = [
  "--glob",
  "!node_modules/**",
  "--glob",
  "!.git/**",
  "--glob",
  "!dist/**",
  "--glob",
  "!build/**",
  "--glob",
  "!coverage/**",
  "--glob",
  "!*.map",
  "--glob",
  "!package-lock.json",
  "--glob",
  "!yarn.lock",
  "--glob",
  "!pnpm-lock.yaml",
  "--glob",
  "!.DS_Store",

  // Do not search the search tool itself.
  "--glob",
  "!src/tools/search.ts",
];

async function runRipgrep(
  query: string
): Promise<string> {
  try {
    const { stdout } = await execFileAsync(
      "rg",
      [
        "--line-number",
        "--column",
        "--no-heading",
        "--color",
        "never",
        "--fixed-strings",
        ...SEARCH_GLOBS,
        query,
        ".",
      ],
      {
        cwd: process.cwd(),
        maxBuffer: 2 * 1024 * 1024,
      }
    );

    return stdout.trim();
  } catch (error: any) {
    if (error.code === 1) {
      return "";
    }

    throw new Error(
      error.stderr ||
        error.message ||
        "Code search failed."
    );
  }
}

function formatResults(
  results: string,
  originalQuery: string
): string {
  if (!results) {
    return `
No matches found for:

"${originalQuery}"

The search tool could not find this exact text in the project.

Try another concrete implementation term such as:

- URL
- API path
- function name
- class name
- variable name
- import
- package name
`;
  }

  const lines = results.split("\n");

  const limitedResults =
    lines.slice(0, MAX_RESULTS);

  let output = limitedResults.join("\n");

  if (lines.length > MAX_RESULTS) {
    output += `\n\n... ${
      lines.length - MAX_RESULTS
    } additional matches omitted.`;
  }

  return output;
}

export async function searchCode(
  query: string
): Promise<string> {
  if (!query || !query.trim()) {
    throw new Error(
      "Search query is required."
    );
  }

  const trimmedQuery = query.trim();

  // First search exactly what the model requested.
  const directResults =
    await runRipgrep(trimmedQuery);

  if (directResults) {
    return formatResults(
      directResults,
      trimmedQuery
    );
  }

  // Automatic fallback terms for common concepts.
  const fallbackQueries: string[] = [];

  const lowerQuery =
    trimmedQuery.toLowerCase();

  if (
    lowerQuery.includes("ollama") ||
    lowerQuery.includes("local model") ||
    lowerQuery.includes("llm") ||
    lowerQuery.includes("model")
  ) {
    fallbackQueries.push(
      "localhost:11434",
      "/api/chat",
      "api/chat"
    );
  }

  if (
    lowerQuery.includes("http") ||
    lowerQuery.includes("request") ||
    lowerQuery.includes("api")
  ) {
    fallbackQueries.push(
      "fetch(",
      "fetch"
    );
  }

  const uniqueFallbackQueries =
    [...new Set(fallbackQueries)].filter(
      (fallback) =>
        fallback !== trimmedQuery
    );

  for (const fallbackQuery of uniqueFallbackQueries) {
    const fallbackResults =
      await runRipgrep(fallbackQuery);

    if (fallbackResults) {
      return `
Original search:

"${trimmedQuery}"

No direct match was found.

The search tool automatically tried:

"${fallbackQuery}"

Matches found:

${formatResults(
  fallbackResults,
  fallbackQuery
)}
`;
    }
  }

  return formatResults(
    "",
    trimmedQuery
  );
}   
/**
 * Case-insensitive match counts per file for several terms at once.
 * Used by the agent runtime to pick likely-relevant files cheaply.
 */
export async function countMatchesByFile(
  terms: string[]
): Promise<Map<string, number>> {
  const counts = new Map<string, number>();
  const patterns = terms.filter((term) => term.trim()).flatMap((term) => ["-e", term]);

  if (!patterns.length) return counts;

  try {
    const { stdout } = await execFileAsync(
      "rg",
      [
        "--count-matches",
        "--ignore-case",
        "--fixed-strings",
        "--color",
        "never",
        ...SEARCH_GLOBS,
        ...patterns,
        ".",
      ],
      {
        cwd: process.cwd(),
        maxBuffer: 1024 * 1024,
      }
    );

    for (const line of stdout.trim().split("\n")) {
      const separator = line.lastIndexOf(":");
      if (separator <= 0) continue;
      const file = line.slice(0, separator).replace(/^\.\//, "");
      counts.set(file, Number(line.slice(separator + 1)) || 0);
    }
  } catch {
    // rg exits 1 when nothing matches; treat any failure as no matches.
  }

  return counts;
}

/** Keep "path:line:" and a window around the first matched term of long lines. */
function excerptLine(
  line: string,
  lowerTerms: string[]
): string {
  if (line.length <= 220) return line;
  const prefixEnd = line.indexOf(":", line.indexOf(":") + 1) + 1;
  const prefix = line.slice(0, prefixEnd);
  const body = line.slice(prefixEnd);
  const lower = body.toLowerCase();
  const hit = Math.min(
    ...lowerTerms.map((term) => lower.indexOf(term)).filter((index) => index >= 0),
    body.length
  );
  const start = Math.max(0, hit - 90);
  return `${prefix}${start > 0 ? "…" : ""}${body.slice(start, start + 200)}…`;
}

/**
 * Matching lines for several terms, best lines first (most distinct terms).
 * Gives the model exact snippets without a tool round-trip.
 */
export async function findMatchingLines(
  terms: string[],
  limit = 8
): Promise<string[]> {
  const patterns = terms.filter((term) => term.trim()).flatMap((term) => ["-e", term]);
  if (!patterns.length) return [];

  try {
    const { stdout } = await execFileAsync(
      "rg",
      [
        "--line-number",
        "--no-heading",
        "--ignore-case",
        "--fixed-strings",
        "--max-count",
        "5",
        "--color",
        "never",
        ...SEARCH_GLOBS,
        "--glob",
        "!*.test.ts",
        ...patterns,
        ".",
      ],
      {
        cwd: process.cwd(),
        maxBuffer: 1024 * 1024,
      }
    );

    const lowerTerms = terms.map((term) => term.toLowerCase());
    return stdout
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => {
        const lower = line.toLowerCase();
        const score = lowerTerms.filter((term) => lower.includes(term)).length;
        return { line: excerptLine(line.replace(/^\.\//, "").replace(/\s+/g, " "), lowerTerms), score };
      })
      .sort((a, b) => b.score - a.score)
      .slice(0, limit)
      .map((item) => item.line);
  } catch {
    return [];
  }
}

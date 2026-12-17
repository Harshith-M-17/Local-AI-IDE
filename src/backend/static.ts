import { readFile } from "node:fs/promises";
import type { ServerResponse } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

// Resolved from this file: process.cwd() changes when a workspace is opened.
const DIST = fileURLToPath(new URL("../../dist", import.meta.url));

const CONTENT_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".ttf": "font/ttf",
  ".woff2": "font/woff2",
};

/** Serves the built frontend. Returns false when there is no such file. */
export async function serveFrontend(
  pathname: string,
  response: ServerResponse
): Promise<boolean> {
  const target = path.join(
    DIST,
    pathname === "/" ? "index.html" : decodeURIComponent(pathname)
  );

  if (!target.startsWith(DIST + path.sep)) {
    return false;
  }

  const content = await readFile(target).catch(() => null);

  if (!content) {
    return false;
  }

  response.writeHead(200, {
    "Content-Type":
      CONTENT_TYPES[path.extname(target)] ?? "application/octet-stream",
    // Vite puts a content hash in asset names, so only those are cacheable.
    "Cache-Control": pathname.startsWith("/assets/")
      ? "public, max-age=31536000, immutable"
      : "no-cache",
    // The approval buttons must not be clickable from inside another site.
    "X-Frame-Options": "DENY",
  });
  response.end(content);
  return true;
}

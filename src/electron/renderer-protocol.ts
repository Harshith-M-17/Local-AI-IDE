import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { protocol } from "electron";

/*
 * Serves the built interface from app://ide/ instead of file://, so it has a
 * real origin that a content security policy and IPC checks can rely on.
 */

export const APP_ORIGIN = "app://ide";

// Relative to the bundle in dist-electron/.
const DIST = fileURLToPath(new URL("../dist", import.meta.url));

const CONTENT_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".ttf": "font/ttf",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
};

const CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  // Monaco sets inline styles and embeds its icon font.
  "style-src 'self' 'unsafe-inline'",
  "font-src 'self' data:",
  "img-src 'self' data:",
  "object-src 'none'",
  "base-uri 'none'",
].join("; ");

/** Must run before the app is ready. */
export function registerAppScheme(): void {
  protocol.registerSchemesAsPrivileged([
    {
      scheme: "app",
      privileges: { standard: true, secure: true, supportFetchAPI: true },
    },
  ]);
}

export function serveRenderer(): void {
  protocol.handle("app", async (request) => {
    const { pathname } = new URL(request.url);
    const target = path.join(
      DIST,
      pathname === "/" ? "index.html" : decodeURIComponent(pathname)
    );
    const content = target.startsWith(DIST + path.sep)
      ? await readFile(target).catch(() => null)
      : null;

    if (!content) {
      return new Response("Not found", { status: 404 });
    }

    return new Response(new Uint8Array(content), {
      headers: {
        "Content-Type":
          CONTENT_TYPES[path.extname(target)] ?? "application/octet-stream",
        "Content-Security-Policy": CONTENT_SECURITY_POLICY,
      },
    });
  });
}

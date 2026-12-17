import type { IncomingMessage } from "node:http";

/*
 * The API can edit files and run project scripts, so being bound to loopback
 * is not enough: any website open in the browser can also reach 127.0.0.1.
 * Only the IDE's own pages may call it.
 */

// The Vite dev server. Keep the port in sync with vite.config.ts.
const DEV_ORIGINS = new Set([
  "http://127.0.0.1:5180",
  "http://localhost:5180",
]);

const LOOPBACK_HOST = /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i;

/** Returns the reason a request must be refused, or null when it is allowed. */
export function checkRequestSource(
  headers: IncomingMessage["headers"]
): string | null {
  const { host, origin } = headers;

  // A foreign Host means DNS rebinding: an outside domain pointed at loopback.
  if (!host || !LOOPBACK_HOST.test(host)) {
    return "Host not allowed.";
  }

  // No Origin: a same-origin GET, or a local tool such as curl.
  if (
    origin !== undefined &&
    origin !== `http://${host}` &&
    !DEV_ORIGINS.has(origin)
  ) {
    return "Origin not allowed.";
  }

  return null;
}

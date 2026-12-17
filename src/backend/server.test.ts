import assert from "node:assert/strict";
import { request } from "node:http";
import type { AddressInfo } from "node:net";
import { createBackendServer } from "./server.js";

const { server } = createBackendServer();
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
const { port } = server.address() as AddressInfo;
const self = `127.0.0.1:${port}`;

// node:http instead of fetch, which does not allow setting Host or Origin.
function call(
  method: string,
  path: string,
  headers: Record<string, string> = {},
  body?: string
): Promise<{ status: number; allowOrigin: string | undefined; text: string }> {
  return new Promise((resolve, reject) => {
    const outgoing = request(
      { host: "127.0.0.1", port, method, path, headers: { host: self, ...headers } },
      (response) => {
        let text = "";
        response.on("data", (chunk) => { text += String(chunk); });
        response.on("end", () => resolve({
          status: response.statusCode ?? 0,
          allowOrigin: response.headers["access-control-allow-origin"],
          text,
        }));
      }
    );
    outgoing.on("error", reject);
    outgoing.end(body);
  });
}

try {
  // Other websites can neither read nor change anything, preflight included.
  for (const origin of ["https://evil.example", "http://localhost:5173", "null"]) {
    for (const [method, path] of [
      ["GET", "/api/file?path=package.json"],
      ["POST", "/api/project/start"],
      ["OPTIONS", "/api/edit"],
    ] as const) {
      const refused = await call(method, path, { origin });
      assert.equal(refused.status, 403, `${origin} ${method} ${path}`);
      assert.equal(refused.allowOrigin, undefined);
    }
  }

  // DNS rebinding: an outside domain that resolves to loopback.
  const rebound = await call("GET", "/api/workspace", {
    host: `evil.example:${port}`,
    origin: `http://evil.example:${port}`,
  });
  assert.equal(rebound.status, 403);

  // The IDE's own page, the dev server and local tools still work.
  assert.equal((await call("GET", "/api/workspace")).status, 200);
  for (const origin of [`http://${self}`, "http://127.0.0.1:5180"]) {
    const allowed = await call("GET", "/api/workspace", { origin });
    assert.equal(allowed.status, 200);
    assert.equal(allowed.allowOrigin, origin);
  }

  // Commands only run through the agent, which asks for approval.
  const terminal = await call("POST", "/api/terminal", {}, '{"command":"node --version"}');
  assert.equal(terminal.status, 404);

  // Static serving must not escape dist/.
  for (const path of ["/../package.json", "/..%2fpackage.json", "/%2e%2e/package.json"]) {
    const escaped = await call("GET", path);
    assert.equal(escaped.status, 404, path);
    assert.doesNotMatch(escaped.text, /local-ai-ide/);
  }
} finally {
  server.close();
}

console.log("server tests passed");

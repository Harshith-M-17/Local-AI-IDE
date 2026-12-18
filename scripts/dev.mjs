// Runs the app against the Vite dev server, so interface edits hot reload.
import { spawn } from "node:child_process";
import electron from "electron";
import { createServer } from "vite";

const server = await createServer();
await server.listen();

const app = spawn(electron, ["."], {
  stdio: "inherit",
  env: { ...process.env, IDE_DEV_URL: server.resolvedUrls.local[0] },
});

app.on("exit", async (code) => {
  await server.close();
  process.exit(code ?? 0);
});

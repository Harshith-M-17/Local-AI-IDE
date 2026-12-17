import "../env.js";
import { createBackendServer } from "./server.js";

const port = Number(process.env.PORT) || 3000;
const { server, stopProject } = createBackendServer();

server.on("error", (error: NodeJS.ErrnoException) => {
  console.error(
    error.code === "EADDRINUSE"
      ? `Port ${port} is already in use. Set PORT in .env to use another one.`
      : `Could not start the server: ${error.message}`
  );
  process.exit(1);
});

server.listen(port, "127.0.0.1", () => {
  console.log(`LOCAL AI IDE listening on http://127.0.0.1:${port}`);
});

let stopping = false;

async function shutdown(): Promise<void> {
  if (stopping) return;
  stopping = true;
  // The user's project runs in its own process group and would outlive us.
  await stopProject();
  process.exit(0);
}

process.on("SIGINT", () => void shutdown());
process.on("SIGTERM", () => void shutdown());

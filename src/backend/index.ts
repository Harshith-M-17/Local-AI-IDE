import { createBackendServer } from "./server.js";

const port = Number(process.env.PORT ?? 3000);
const server = createBackendServer();

server.listen(port, "127.0.0.1", () => {
  console.log(`LOCAL AI IDE API listening on http://127.0.0.1:${port}`);
});

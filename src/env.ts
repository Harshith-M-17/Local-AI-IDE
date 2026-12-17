import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

/*
 * Loads the optional .env file. Entry points import this first, because
 * other modules read process.env while they load.
 */
const file = fileURLToPath(new URL("../.env", import.meta.url));

if (existsSync(file)) {
  process.loadEnvFile(file);
}

import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { BrowserWindow, session } from "electron";

/*
 * Tries out a page the agent just wrote, in a hidden sandboxed window without
 * network access, and returns the errors it raises.
 */

const TIMEOUT_MS = 10_000;

// Fills in the fields and presses everything, as an impatient user would.
const TRY_EVERYTHING = `
  const samples = { number: "12", range: "12", date: "2026-01-15", time: "10:30", email: "a@example.com", url: "https://example.com", color: "#336699" };
  for (let round = 0; round < 2; round++) {
    for (const field of document.querySelectorAll("input, textarea")) {
      if (["checkbox", "radio", "file", "button", "submit", "reset"].includes(field.type)) continue;
      field.value = samples[field.type] ?? "Test";
      field.dispatchEvent(new Event("input", { bubbles: true }));
    }
    for (const button of [...document.querySelectorAll("button")].slice(0, 40)) button.click();
    for (const key of ["ArrowUp", "ArrowLeft", "Enter", " "]) {
      document.body.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }));
    }
  }
`;

export async function checkPage(file: string): Promise<string[]> {
  // Not "persist:", so it only lives in memory.
  const storage = session.fromPartition("page-check");
  await storage.clearStorageData();
  storage.webRequest.onBeforeRequest(
    { urls: ["http://*/*", "https://*/*"] },
    (_details, respond) => respond({ cancel: true })
  );

  const page = new BrowserWindow({
    show: false,
    webPreferences: {
      session: storage,
      disableDialogs: true,
      backgroundThrottling: false,
    },
  });
  const errors = new Set<string>();

  page.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  page.webContents.on("will-navigate", (event) => event.preventDefault());
  page.webContents.on("console-message", ({ message, lineNumber }) => {
    if (message.startsWith("Uncaught")) {
      errors.add(`${message} (line ${lineNumber})`);
    }
  });

  const tryPage = async () => {
    const target = path.join(process.cwd(), file);
    await page.loadFile(target);
    await delay(400);
    await page.webContents.executeJavaScript(`{${TRY_EVERYTHING}} null`);
    await delay(800);
    // Again, now that the page may have saved something to restore.
    await page.loadFile(target);
    await delay(400);
  };

  try {
    const finished = await Promise.race([
      tryPage().then(() => true),
      delay(TIMEOUT_MS, false),
    ]);
    if (!finished) {
      errors.add("The page stopped responding. Look for a loop that never ends.");
    }
  } finally {
    page.destroy();
  }

  return [...errors].slice(0, 5);
}

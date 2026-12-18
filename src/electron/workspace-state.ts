import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { app } from "electron";
import type { WorkspaceResponse } from "../api/types.js";
import { needsInstall, setProjectRoot } from "../tools/workspace.js";

/*
 * The app always starts without a folder, ready for a new project. An app
 * started from Finder has "/" as its working directory, so "nothing open" has
 * to be explicit.
 */

const PROJECTS_FOLDER = path.join(os.homedir(), "local-ai-projects");

let root: string | null = null;

const stateFile = () => path.join(app.getPath("userData"), "state.json");

export function isWorkspaceOpen(): boolean {
  return root !== null;
}

/** The folder from last time, if it still exists. */
export async function lastWorkspace(): Promise<string | null> {
  try {
    const { workspace } = JSON.parse(await readFile(stateFile(), "utf8")) as {
      workspace?: string;
    };
    return workspace && (await stat(workspace)).isDirectory() ? workspace : null;
  } catch {
    return null;
  }
}

export async function currentWorkspace(): Promise<WorkspaceResponse> {
  return {
    root,
    needsInstall: root !== null && await needsInstall(),
    last: await lastWorkspace(),
  };
}

export async function openWorkspace(
  folder: string
): Promise<WorkspaceResponse> {
  root = await setProjectRoot(folder);
  await mkdir(path.dirname(stateFile()), { recursive: true });
  await writeFile(stateFile(), JSON.stringify({ workspace: root }), "utf8");
  return currentWorkspace();
}

/** A new folder in ~/local-ai-projects. Never reuses an existing one. */
export async function createProjectFolder(name: string): Promise<string> {
  await mkdir(PROJECTS_FOLDER, { recursive: true });

  for (let count = 1; ; count++) {
    const folder = path.join(PROJECTS_FOLDER, count === 1 ? name : `${name}-${count}`);
    try {
      await mkdir(folder);
      return folder;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  }
}

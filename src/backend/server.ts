import { checkModelHealth } from "../ai/model.js";
import {
  createWorkspaceFolder,
  getProjectRoot,
  needsInstall,
  scaffoldProject,
  setProjectRoot,
} from "../tools/workspace.js";
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { URL } from "node:url";
import { MAX_FILES } from "../tools/project.js";
import { ProjectRunner } from "./services/project-runner.js";
import { ApplicationService } from "./services/application-service.js";
import { EventBus } from "./events/event-bus.js";
import { checkRequestSource } from "./security.js";
import { serveFrontend } from "./static.js";
import type { AgentEvent } from "../events/agent-events.js";

const MAX_BODY_SIZE = 2 * 1024 * 1024;

function sendJson(
  response: ServerResponse,
  statusCode: number,
  body: unknown
): void {
  response.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
  });
  response.end(JSON.stringify(body));
}

function sendError(
  response: ServerResponse,
  statusCode: number,
  message: string
): void {
  sendJson(response, statusCode, {
    success: false,
    error: message,
  });
}

async function readJsonBody(
  request: IncomingMessage
): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;

  for await (const chunk of request) {
    const buffer = Buffer.from(chunk);
    size += buffer.length;

    if (size > MAX_BODY_SIZE) {
      throw new Error("Request body is too large.");
    }

    chunks.push(buffer);
  }

  const body = JSON.parse(
    Buffer.concat(chunks).toString("utf8") || "{}"
  );

  if (!body || typeof body !== "object") {
    throw new Error("Request body must be a JSON object.");
  }

  return body as Record<string, unknown>;
}

function requiredString(
  body: Record<string, unknown>,
  field: string
): string {
  const value = body[field];

  if (typeof value !== "string" || !value.trim()) {
    throw new Error(`${field} must be a non-empty string.`);
  }

  return value;
}

function writeSseEvent(
  response: ServerResponse,
  event: AgentEvent,
  id: number
): void {
  // The id lets EventSource resume with Last-Event-ID instead of replaying.
  response.write(
    `id: ${id}\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`
  );
}

async function handleRequest(
  request: IncomingMessage,
  response: ServerResponse,
  service: ApplicationService,
  runner: ProjectRunner
): Promise<void> {
  response.setHeader("X-Content-Type-Options", "nosniff");

  const refusal = checkRequestSource(request.headers);

  if (refusal) {
    sendError(response, 403, refusal);
    return;
  }

  if (request.headers.origin) {
    response.setHeader("Access-Control-Allow-Origin", request.headers.origin);
    response.setHeader("Vary", "Origin");
  }

  if (request.method === "OPTIONS") {
    response.writeHead(204, {
      "Access-Control-Allow-Headers": "Content-Type",
      "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
    });
    response.end();
    return;
  }

  const requestUrl = new URL(
    request.url ?? "/",
    `http://${request.headers.host ?? "localhost"}`
  );
  const pathname = requestUrl.pathname;

  if (
    request.method === "POST" &&
    pathname === "/api/project/install"
  ) {
    sendJson(response, 200, await runner.install());
    return;
  }

  if (
    request.method === "POST" &&
    pathname === "/api/project/start"
  ) {
    const body = await readJsonBody(request);
    const script = typeof body.script === "string" ? body.script : "start";
    const port = typeof body.port === "string" ? body.port : undefined;
    sendJson(response, 200, runner.start(script, port));
    return;
  }

  if (
    request.method === "POST" &&
    pathname === "/api/project/stop"
  ) {
    sendJson(response, 200, await runner.stop());
    return;
  }

  if (
    request.method === "GET" &&
    pathname === "/api/project/status"
  ) {
    sendJson(response, 200, runner.status());
    return;
  }

  if (
    request.method === "GET" &&
    pathname === "/api/workspace"
  ) {
    sendJson(response, 200, { root: getProjectRoot(), needsInstall: await needsInstall() });
    return;
  }

  if (
    request.method === "POST" &&
    pathname === "/api/workspace"
  ) {
    const body = await readJsonBody(request);
    const folder = requiredString(body, "path");
    const root = await setProjectRoot(folder, { create: body.create === true });
    sendJson(response, 200, { root, needsInstall: await needsInstall() });
    return;
  }

  if (
    request.method === "POST" &&
    pathname === "/api/workspace/folder"
  ) {
    const body = await readJsonBody(request);
    const name = requiredString(body, "name");
    const created = await createWorkspaceFolder(name);
    const files = await scaffoldProject(
      created,
      body.template === "node-ts" || body.template === "nestjs"
        ? body.template
        : "empty"
    );
    const root = body.open === true
      ? await setProjectRoot(created)
      : getProjectRoot();
    sendJson(response, 200, { created, root, files, needsInstall: await needsInstall() });
    return;
  }

  if (
    request.method === "GET" &&
    pathname === "/api/health"
  ) {
    sendJson(response, 200, {
      backend: true,
      root: getProjectRoot(),
      ...(await checkModelHealth()),
    });
    return;
  }

  if (
    request.method === "GET" &&
    pathname === "/api/files"
  ) {
    const files = await service.listFiles();
    sendJson(response, 200, {
      files,
      truncated: files.length >= MAX_FILES,
    });
    return;
  }

  if (
    request.method === "GET" &&
    pathname === "/api/file"
  ) {
    const filePath = requestUrl.searchParams.get("path");

    if (!filePath) {
      sendError(response, 400, "path is required.");
      return;
    }

    sendJson(response, 200, await service.readFile(filePath));
    return;
  }

  if (
    request.method === "GET" &&
    pathname === "/api/diff"
  ) {
    sendJson(response, 200, await service.getDiff());
    return;
  }

  if (
    request.method === "GET" &&
    pathname === "/api/git/status"
  ) {
    sendJson(response, 200, await service.getGitStatus());
    return;
  }

  const sessionEventsMatch = pathname.match(
    /^\/api\/agent\/([^/]+)\/events$/
  );

  if (
    request.method === "GET" &&
    sessionEventsMatch
  ) {
    const sessionId = sessionEventsMatch[1]!;
    const session = service.getSession(sessionId);

    if (!session) {
      sendError(response, 404, "Agent session not found.");
      return;
    }

    response.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
    });

    const lastEventId = Number(request.headers["last-event-id"]);
    let nextId = Number.isInteger(lastEventId) && lastEventId >= 0
      ? lastEventId + 1
      : 0;

    for (const event of session.events.slice(nextId)) {
      writeSseEvent(response, event, nextId++);
    }

    if (session.completed) {
      response.end();
      return;
    }

    const unsubscribe = service.subscribeToSession(
      sessionId,
      (event) => {
        writeSseEvent(response, event, nextId++);

        if (
          event.type === "agent.completed" ||
          event.type === "agent.failed"
        ) {
          unsubscribe();
          response.end();
        }
      }
    );

    request.on("close", () => {
      unsubscribe();
    });
    return;
  }

  const approvalMatch = pathname.match(
    /^\/api\/agent\/([^/]+)\/approval$/
  );

  if (
    request.method === "POST" &&
    approvalMatch
  ) {
    const sessionId = approvalMatch[1]!;
    const body = await readJsonBody(request);
    const actionId = requiredString(body, "actionId");
    const decision = requiredString(body, "decision");

    if (decision !== "approve" && decision !== "reject") {
      sendError(response, 400, "decision must be approve or reject.");
      return;
    }

    if (!service.getSession(sessionId)) {
      sendError(response, 404, "Agent session not found.");
      return;
    }

    sendJson(
      response,
      200,
      service.decideApproval(
        sessionId,
        actionId,
        decision
      )
    );
    return;
  }

  if (
    request.method === "POST" &&
    pathname === "/api/agent"
  ) {
    const body = await readJsonBody(request);
    const prompt = requiredString(body, "prompt");
    const context = typeof body.context === "string"
      ? body.context.slice(0, 2000)
      : undefined;
    if (requestUrl.searchParams.get("stream") === "true") {
      sendJson(response, 202, await service.startAgent(prompt, context));
    } else {
      sendJson(response, 200, await service.runAgent(prompt, context));
    }
    return;
  }

  if (
    request.method === "POST" &&
    pathname === "/api/file"
  ) {
    const body = await readJsonBody(request);
    const filePath = requiredString(body, "path");
    const content = requiredString(body, "content");
    sendJson(
      response,
      200,
      await service.createFile(filePath, content)
    );
    return;
  }

  if (
    request.method === "POST" &&
    pathname === "/api/edit"
  ) {
    const body = await readJsonBody(request);
    const filePath = requiredString(body, "path");
    const oldText = requiredString(body, "oldText");
    const newText = requiredString(body, "newText");
    sendJson(
      response,
      200,
      await service.editFile(filePath, oldText, newText)
    );
    return;
  }

  if (
    request.method === "GET" &&
    !pathname.startsWith("/api/") &&
    await serveFrontend(pathname, response)
  ) {
    return;
  }

  sendError(
    response,
    404,
    pathname === "/"
      ? "The frontend is not built. Run: npm run build"
      : "Route not found."
  );
}

export function createBackendServer() {
  const eventBus = new EventBus();
  const service = new ApplicationService(eventBus);
  const runner = new ProjectRunner();

  const server = createServer((request, response) => {
    void handleRequest(request, response, service, runner).catch(
      (error: unknown) => {
        sendError(
          response,
          400,
          error instanceof Error
            ? error.message
            : "Request failed."
        );
      }
    );
  });

  return { server, stopProject: () => runner.stop() };
}

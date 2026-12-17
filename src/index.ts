import "./env.js";
import { createInterface } from "node:readline/promises";
import { runAgent } from "./ai/agent.js";
import type {
  ApprovalDecision,
  ApprovalRequest,
} from "./events/agent-events.js";

async function askApproval(
  request: ApprovalRequest
): Promise<ApprovalDecision> {
  if (!process.stdin.isTTY) {
    console.log(`\n⛔ ${request.description} (no interactive terminal, rejected)`);
    return "reject";
  }

  const prompt = createInterface({
    input: process.stdin,
    output: process.stdout,
  });

  try {
    const answer = await prompt.question(
      `\n⚠️  Approve [${request.risk}] ${request.description}? (y/N) `
    );
    return /^y(es)?$/i.test(answer.trim()) ? "approve" : "reject";
  } finally {
    prompt.close();
  }
}

async function main() {
  const request =
    process.argv
      .slice(2)
      .join(" ")
      .trim() ||
    "Modify src/test-agent.ts so that helloAgent returns 'Hello World' instead of 'Hello from my local AI agent'. Do not change anything else.";

  console.log(
    "\n================================"
  );
  console.log("LOCAL AI IDE AGENT");
  console.log(
    "================================"
  );

  console.log(
    "\nREQUEST:"
  );

  console.log(request);

  const result =
    await runAgent(request, {
      requestApproval: askApproval,
      onEvent: (event) => {
        if (event.type === "tool.started") {
          console.log(`🔧 ${event.tool}`);
        } else if (event.type === "tool.completed" && event.status !== "completed") {
          console.log(`   ${event.tool}: ${event.status}`);
        } else if (event.type === "verification.completed" || event.type === "diagnostics.completed") {
          console.log(`🔍 ${event.type} ${event.status}`);
        }
      },
    });

  console.log(
    "\n================================"
  );
  console.log("FINAL ANSWER");
  console.log(
    "================================"
  );

  console.log(
    JSON.stringify(result, null, 2)
  );
}

main().catch((error) => {
  console.error(
    "\n❌ Fatal error:"
  );

  console.error(error);

  process.exit(1);
});


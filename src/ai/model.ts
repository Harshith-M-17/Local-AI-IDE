const OLLAMA_URL =
  process.env.OLLAMA_URL ?? "http://localhost:11434";
const OLLAMA_MODEL =
  process.env.OLLAMA_MODEL ?? "qwen2.5-coder:3b";
// Hard cap on generated tokens so a runaway reply cannot stall the agent.
const MAX_OUTPUT_TOKENS =
  Number(process.env.OLLAMA_NUM_PREDICT) || 1024;
const MODEL_TIMEOUT_MS =
  Number(process.env.OLLAMA_TIMEOUT_MS) || 180_000;

export type ChatMessage = {
  role: string;
  content: string;
};

export type ModelErrorCode =
  | "MODEL_UNAVAILABLE"
  | "MODEL_TIMEOUT"
  | "MODEL_ERROR";

export class ModelError extends Error {
  public constructor(
    public readonly code: ModelErrorCode,
    message: string
  ) {
    super(message);
    this.name = "ModelError";
  }
}

export type AskOptions = {
  /** Raised by the agent to escape deterministic repetition after failures. */
  temperature?: number;
  /** For whole files; the default cap suits tool calls. */
  maxTokens?: number;
};

export async function askAI(
  messages: ChatMessage[],
  options: AskOptions = {}
) {
  let response: Response;
  // A long file takes proportionally longer to generate.
  const timeout = Math.ceil(
    MODEL_TIMEOUT_MS * Math.max(1, (options.maxTokens ?? 0) / MAX_OUTPUT_TOKENS)
  );

  try {
    response = await fetch(
      `${OLLAMA_URL}/api/chat`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          model: OLLAMA_MODEL,
          messages,
          stream: false,
          options: {
            temperature: options.temperature ?? 0,
            num_ctx: 8192,
            num_predict: Math.max(options.maxTokens ?? 0, MAX_OUTPUT_TOKENS),
          },
        }),
        signal: AbortSignal.timeout(timeout),
      }
    );
  } catch (error) {
    if (
      error instanceof Error &&
      (error.name === "TimeoutError" || error.name === "AbortError")
    ) {
      throw new ModelError(
        "MODEL_TIMEOUT",
        `Ollama did not respond within ${Math.round(timeout / 1000)}s.`
      );
    }

    throw new ModelError(
      "MODEL_UNAVAILABLE",
      `Ollama is not reachable at ${OLLAMA_URL}. Is it running?`
    );
  }

  if (!response.ok) {
    const detail = await response.text().catch(() => "");
    throw new ModelError(
      "MODEL_ERROR",
      `Ollama request failed: ${response.status}${detail ? ` ${detail.slice(0, 200)}` : ""}`
    );
  }

  return response.json();
}

/**
 * Returns the assistant text for a chat request.
 * Throws ModelError on transport, timeout or HTTP failures.
 */
export async function askModelText(
  messages: ChatMessage[],
  options: AskOptions = {}
): Promise<string> {
  const response = await askAI(messages, options);
  const content = response?.message?.content;

  if (typeof content !== "string") {
    throw new ModelError(
      "MODEL_ERROR",
      "Ollama returned a response without message content."
    );
  }

  return content;
}

export type ModelHealth = {
  ollama: boolean;
  model: string;
  modelInstalled: boolean;
};

export async function checkModelHealth(): Promise<ModelHealth> {
  try {
    const response = await fetch(`${OLLAMA_URL}/api/tags`, {
      signal: AbortSignal.timeout(3000),
    });
    const body = (await response.json()) as { models?: { name: string }[] };
    return {
      ollama: response.ok,
      model: OLLAMA_MODEL,
      modelInstalled: Boolean(body.models?.some((item) => item.name === OLLAMA_MODEL)),
    };
  } catch {
    return { ollama: false, model: OLLAMA_MODEL, modelInstalled: false };
  }
}

// A small client for Groq's OpenAI-compatible chat completions API, with tool calls.
import type { GroqConfig } from "../../config.ts";

export interface ToolCall {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
}

export type ChatMessage =
  | { role: "system" | "user"; content: string }
  | { role: "assistant"; content: string | null; tool_calls?: ToolCall[] }
  | { role: "tool"; tool_call_id: string; content: string };

export class GroqError extends Error {
  readonly status: number | null;
  constructor(message: string, status: number | null = null) {
    super(message);
    this.status = status;
  }
}

/** One chat completion. Throws GroqError on a timeout, a non-2xx answer or a reply with no message. */
export async function chat(
  config: GroqConfig & { apiKey: string },
  messages: ChatMessage[],
  tools: readonly object[],
): Promise<{ message: Extract<ChatMessage, { role: "assistant" }>; model: string }> {
  let response: Response;
  try {
    response = await fetch(`${config.baseUrl}/chat/completions`, {
      method: "POST",
      headers: { authorization: `Bearer ${config.apiKey}`, "content-type": "application/json" },
      body: JSON.stringify({
        model: config.model,
        messages,
        tools,
        tool_choice: "auto",
        temperature: 0,
        max_completion_tokens: 1024,
      }),
      signal: AbortSignal.timeout(config.timeoutMs),
    });
  } catch (error) {
    throw new GroqError(
      `Groq request failed: ${(error as Error).name === "TimeoutError" ? "timed out" : String(error)}`,
    );
  }
  if (!response.ok) {
    const text = await response.text().catch(() => "");
    throw new GroqError(`Groq answered ${response.status}: ${text.slice(0, 300)}`, response.status);
  }
  const body = (await response.json()) as {
    model?: string;
    choices?: { message?: { content?: string | null; tool_calls?: ToolCall[] } }[];
  };
  const message = body.choices?.[0]?.message;
  if (!message) throw new GroqError("Groq answered without a message.");
  return {
    message: {
      role: "assistant",
      content: message.content ?? null,
      ...(message.tool_calls?.length ? { tool_calls: message.tool_calls } : {}),
    },
    model: body.model ?? config.model,
  };
}

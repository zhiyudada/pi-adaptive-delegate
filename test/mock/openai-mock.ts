import { EventEmitter, once } from "node:events";
import { createServer, type ServerResponse } from "node:http";

export const MOCK_MODEL = "probe-model";
export const MOCK_REPLY = "PROBE-OK";

interface RecordedRequest {
  method: string;
  url: string;
  body: string;
}

interface CompletionRequest {
  stream?: boolean;
  stream_options?: { include_usage?: boolean };
  messages?: Array<{ role?: string; tool_call_id?: string }>;
}

export type MockCompletionStep = { text: string } | {
  toolCalls: readonly { id: string; name: string; arguments: Record<string, unknown> }[];
} | { httpError: { status: number; message: string } };

export interface OpenAIMockOptions {
  firstByteDelayMs?: number;
  holdCompletions?: boolean;
  script?: readonly MockCompletionStep[];
  selectCompletion?: (requestBody: string) => MockCompletionStep | Promise<MockCompletionStep>;
}

interface CompletionTiming {
  receivedAt: number;
  responseStartedAt?: number;
}

function sendJson(response: ServerResponse, status: number, body: object): void {
  response.writeHead(status, { "content-type": "application/json" });
  response.end(JSON.stringify(body));
}

async function sendCompletion(
  response: ServerResponse,
  body: string,
  chooseStep: (payload: CompletionRequest, body: string) => MockCompletionStep | Promise<MockCompletionStep>,
  responseStarting: () => void,
): Promise<void> {
  let payload: CompletionRequest;
  try {
    payload = JSON.parse(body);
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
      throw new Error("expected a JSON object");
    }
  } catch {
    sendJson(response, 400, { error: { message: "expected a JSON object" } });
    return;
  }

  let step: MockCompletionStep;
  try {
    step = await chooseStep(payload, body);
  } catch (error) {
    if (response.destroyed) return;
    responseStarting();
    sendJson(response, 409, { error: { message: String(error) } });
    return;
  }
  if (response.destroyed) return;
  responseStarting();
  if ("httpError" in step) {
    const { status, message } = step.httpError;
    sendJson(response, status, { error: { message, type: "server_error" } });
    return;
  }
  const completion = { id: "chatcmpl-mock", created: 0, model: MOCK_MODEL };
  const calls = "toolCalls" in step ? step.toolCalls.map((call) => ({
    id: call.id,
    type: "function",
    function: { name: call.name, arguments: JSON.stringify(call.arguments) },
  })) : undefined;
  const message = { role: "assistant", content: "text" in step ? step.text : null, tool_calls: calls };
  const finishReason = calls ? "tool_calls" : "stop";
  const usage = { prompt_tokens: 10, completion_tokens: 3, total_tokens: 13 };
  if (payload.stream !== true) {
    sendJson(response, 200, {
      ...completion,
      object: "chat.completion",
      choices: [{ index: 0, message, finish_reason: finishReason }],
      usage,
    });
    return;
  }

  const chunk = { ...completion, object: "chat.completion.chunk" };
  const delta = calls
    ? { role: "assistant", tool_calls: calls.map((call, index) => ({ index, ...call })) }
    : message;
  const events = [
    { ...chunk, choices: [{ index: 0, delta, finish_reason: null }] },
    { ...chunk, choices: [{ index: 0, delta: {}, finish_reason: finishReason }] },
  ];
  response.writeHead(200, {
    "content-type": "text/event-stream",
    "cache-control": "no-cache",
  });
  for (const event of events) {
    response.write(`data: ${JSON.stringify(event)}\n\n`);
  }
  if (payload.stream_options?.include_usage) {
    response.write(`data: ${JSON.stringify({ ...chunk, choices: [], usage })}\n\n`);
  }
  response.end("data: [DONE]\n\n");
}

export async function startOpenAIMock(
  port = 0,
  { firstByteDelayMs = 0, holdCompletions = false, script, selectCompletion }: OpenAIMockOptions = {},
) {
  const requests: RecordedRequest[] = [];
  const completionTimings: CompletionTiming[] = [];
  const completionEvents = new EventEmitter();
  let fail = false;
  let closing: Promise<void> | undefined;
  let scriptIndex = 0;
  const chooseStep = ({ messages }: CompletionRequest, body: string): MockCompletionStep | Promise<MockCompletionStep> => {
    if (selectCompletion) return selectCompletion(body);
    if (!script) return { text: MOCK_REPLY };
    const step = script[scriptIndex];
    if (!step) throw new Error("Mock script exhausted");
    const previous = script[scriptIndex - 1];
    if (previous && "toolCalls" in previous && !previous.toolCalls.every(({ id }) =>
      Array.isArray(messages) && messages.some((message) => message?.role === "tool" && message.tool_call_id === id),
    )) throw new Error("Mock script expected the preceding tool results");
    scriptIndex++;
    return step;
  };

  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("error", () => response.destroy());
    request.on("end", () => {
      const method = request.method ?? "";
      const url = request.url ?? "";
      const body = Buffer.concat(chunks).toString("utf8");
      requests.push({ method, url, body });
      const path = url.split("?", 1)[0];

      if (method === "GET" && path === "/v1/models") {
        sendJson(response, 200, {
          object: "list",
          data: [{ id: MOCK_MODEL, object: "model", created: 0, owned_by: "mock" }],
        });
        return;
      }

      if (method !== "POST" || path !== "/v1/chat/completions") {
        sendJson(response, 404, { error: { message: "mock route not found" } });
        return;
      }

      const timing: CompletionTiming = { receivedAt: performance.now() };
      completionTimings.push(timing);
      completionEvents.emit("request");
      if (fail) {
        timing.responseStartedAt = performance.now();
        sendJson(response, 500, {
          error: { message: "mock failure injected", type: "server_error", code: "mock_error" },
        });
        return;
      }
      if (holdCompletions) return;

      const respond = () => {
        void sendCompletion(response, body, chooseStep, () => {
          timing.responseStartedAt = performance.now();
        }).catch(() => response.destroy());
      };
      if (firstByteDelayMs) {
        const timer = setTimeout(respond, firstByteDelayMs);
        response.once("close", () => clearTimeout(timer));
      } else {
        respond();
      }
    });
  });

  const ready = once(server, "listening");
  server.listen(port, "127.0.0.1");
  await ready;
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("mock server did not bind to a TCP port");
  }

  return {
    port: address.port,
    baseUrl: `http://127.0.0.1:${address.port}/v1`,
    requests: requests as readonly RecordedRequest[],
    completionTimings: completionTimings as readonly CompletionTiming[],
    async waitForCompletionRequest(signal: AbortSignal): Promise<void> {
      signal.throwIfAborted();
      if (completionTimings.length === 0) await once(completionEvents, "request", { signal });
    },
    setFailure(enabled: boolean): void {
      fail = enabled;
    },
    close(): Promise<void> {
      return closing ??= new Promise((resolve, reject) => {
        server.close((error) => error ? reject(error) : resolve());
        server.closeAllConnections();
      });
    },
  };
}

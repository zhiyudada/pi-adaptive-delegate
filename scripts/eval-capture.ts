import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { once } from "node:events";
import { randomUUID } from "node:crypto";

export type Lane = "main" | "external" | "local";
export interface Endpoint {
  baseUrl: string;
  apiKey?: string;
}
export interface CapturedRequest {
  attemptId: string;
  endpoint: Lane;
  method: string;
  url: string;
  body: string;
  status?: number;
  sent: boolean;
  responseId?: string;
  usage?: { input: number; output: number; total: number; cachedInput: number | null };
}

export function usageSummary(rows: CapturedRequest[], mock: boolean) {
  const unique = new Map(rows.filter(({ sent, usage }) => sent && usage).map((row) => [
    row.endpoint + ":" + (row.responseId ?? row.attemptId), row.usage!,
  ]));
  const knownTotal = [...unique.values()].reduce((sum, usage) => sum + usage.total, 0);
  const sent = rows.filter((row) => row.sent);
  const missing = sent.filter((row) => !unique.has(row.endpoint + ":" + (row.responseId ?? row.attemptId))).length;
  return { status: mock ? "mock_usage_missing" : !sent.length || missing > 0 ? "incomplete" : "captured",
    total: mock || !sent.length || missing > 0 ? null : knownTotal,
    knownTotal: mock ? null : knownTotal, missing, responses: unique.size, mock };
}

/** Private loopback relay for OpenAI Chat Completions. Only the operator supplies upstream destinations. */
export async function openCapture(
  upstreams: Partial<Record<Lane, Endpoint>>, limits: { requests: number; tokens: number; maxOutput: number }, mock: boolean,
) {
  const requests: CapturedRequest[] = [];
  const abort = new AbortController();
  let exhausted = false;
  for (const endpoint of Object.values(upstreams)) {
    const url = new URL(endpoint.baseUrl);
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
      throw new Error("Invalid operator endpoint URL");
    }
  }
  const server = createServer(async (req, res) => {
    const reject = (status: number, message: string) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: { message } }));
    };
    try {
      const match = /^\/(main|external|local)\/v1\/chat\/completions$/.exec(req.url ?? "");
      if (req.method !== "POST" || !match) return reject(404, "Evaluation relay only accepts chat completions");
      const lane = match[1] as Lane;
      const endpoint = upstreams[lane];
      if (!endpoint) return reject(404, "Evaluation endpoint unavailable");
      const chunks: Buffer[] = [];
      let bytes = 0;
      for await (const chunk of req) {
        bytes += chunk.length;
        if (bytes > 4 * 1024 * 1024) return reject(413, "Evaluation body limit");
        chunks.push(chunk);
      }
      const payload = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      payload.max_tokens = Math.min(payload.max_tokens ?? limits.maxOutput, limits.maxOutput);
      if (payload.stream) payload.stream_options = { ...payload.stream_options, include_usage: true };
      const body = JSON.stringify(payload);
      const row: CapturedRequest = { attemptId: randomUUID(), endpoint: lane, method: req.method, url: req.url!, body, sent: false };
      const used = usageSummary(requests, mock).knownTotal ?? 0;
      if (requests.filter(({ sent }) => sent).length >= limits.requests || used >= limits.tokens) {
        exhausted = true;
        row.status = 400;
        requests.push(row);
        return reject(400, "Common evaluation budget reached");
      }
      row.sent = true;
      requests.push(row);
      const response = await fetch(endpoint.baseUrl.replace(/\/$/, "") + "/chat/completions", {
        method: "POST", body, redirect: "error", signal: abort.signal,
        headers: { "Content-Type": "application/json", ...(endpoint.apiKey && { Authorization: "Bearer " + endpoint.apiKey }) },
      });
      row.status = response.status;
      res.writeHead(response.status, { "Content-Type": response.headers.get("content-type") ?? "application/json" });
      const chunksReceived: Buffer[] = [];
      let receivedBytes = 0;
      if (response.body) for await (const part of response.body) {
        const buffer = Buffer.from(part);
        receivedBytes += buffer.length;
        if (receivedBytes <= 8 * 1024 * 1024) chunksReceived.push(buffer);
        res.write(buffer);
      }
      if (receivedBytes <= 8 * 1024 * 1024) {
        const text = Buffer.concat(chunksReceived).toString("utf8");
        const messages = text.startsWith("data:") ? text.split(/\r?\n/).filter((line) => line.startsWith("data:") &&
          line.slice(5).trim() !== "[DONE]").map((line) => line.slice(5).trim()) : [text];
        for (const message of messages) {
          try {
            const { id, usage } = JSON.parse(message);
            if (typeof id === "string") row.responseId = id;
            if (usage && [usage.prompt_tokens, usage.completion_tokens, usage.total_tokens].every(Number.isSafeInteger)) {
              row.usage = { input: usage.prompt_tokens, output: usage.completion_tokens, total: usage.total_tokens,
                cachedInput: usage.prompt_tokens_details?.cached_tokens ?? null };
            }
          } catch { /* Some streaming events and failed responses have no usage. */ }
        }
      }
      if ((usageSummary(requests, mock).knownTotal ?? 0) > limits.tokens) exhausted = true;
      res.end();
    } catch {
      if (res.headersSent) res.destroy();
      else reject(502, "Evaluation relay could not complete the provider request");
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address() as AddressInfo;
  return {
    url: (lane: Lane) => `http://127.0.0.1:${address.port}/${lane}/v1`,
    requests,
    exhausted: () => exhausted,
    async close() {
      abort.abort();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

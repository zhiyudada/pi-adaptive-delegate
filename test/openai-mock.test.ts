import assert from "node:assert/strict";
import { request } from "node:http";
import { test, type TestContext } from "node:test";
import { MOCK_MODEL, MOCK_REPLY, startOpenAIMock } from "./mock/openai-mock.js";

async function startMock(t: TestContext) {
  const mock = await startOpenAIMock(0);
  t.after(() => mock.close());
  return mock;
}

function call(url: string, body?: string) {
  return new Promise<{ status: number; contentType: string | undefined; body: string }>((resolve, reject) => {
    const req = request(url, {
      method: body === undefined ? "GET" : "POST",
      headers: body === undefined ? {} : { "content-type": "application/json" },
      agent: false,
    }, (res) => {
      res.setEncoding("utf8");
      let content = "";
      res.on("data", (chunk: string) => { content += chunk; });
      res.on("error", reject);
      res.on("end", () => resolve({
        status: res.statusCode ?? 0,
        contentType: res.headers["content-type"],
        body: content,
      }));
    });
    req.setTimeout(5_000, () => req.destroy(new Error("mock request timed out")));
    req.on("error", reject);
    req.end(body);
  });
}

test("streams the assistant delta, stop event, usage and [DONE]", async (t) => {
  const mock = await startMock(t);
  assert.equal(new URL(mock.baseUrl).hostname, "127.0.0.1");
  assert.ok(mock.port > 0);

  const response = await call(`${mock.baseUrl}/chat/completions`, JSON.stringify({
    model: MOCK_MODEL,
    stream: true,
    stream_options: { include_usage: true },
  }));
  assert.equal(response.status, 200);
  assert.equal(response.contentType, "text/event-stream");

  const [first, stop, usage, done, trailing] = response.body.split("\n\n");
  assert.match(first, /^data: /);
  const firstChunk = JSON.parse(first.slice("data: ".length));
  assert.equal(firstChunk.object, "chat.completion.chunk");
  assert.equal(firstChunk.model, MOCK_MODEL);
  assert.deepEqual(firstChunk.choices, [
    { index: 0, delta: { role: "assistant", content: MOCK_REPLY }, finish_reason: null },
  ]);
  assert.equal(JSON.parse(stop.slice(6)).choices[0].finish_reason, "stop");
  assert.deepEqual(JSON.parse(usage.slice(6)).usage, {
    prompt_tokens: 10,
    completion_tokens: 3,
    total_tokens: 13,
  });
  assert.equal(done, "data: [DONE]");
  assert.equal(trailing, "");
});

test("returns a JSON completion for stream=false", async (t) => {
  const mock = await startMock(t);
  const response = await call(`${mock.baseUrl}/chat/completions`, JSON.stringify({
    model: MOCK_MODEL,
    stream: false,
  }));
  assert.equal(response.status, 200);
  assert.equal(response.contentType, "application/json");
  const completion = JSON.parse(response.body);
  assert.equal(completion.object, "chat.completion");
  assert.deepEqual(completion.choices, [
    { index: 0, message: { role: "assistant", content: MOCK_REPLY }, finish_reason: "stop" },
  ]);
});

test("switches between HTTP 500 injection and normal completions", async (t) => {
  const mock = await startMock(t);
  const url = `${mock.baseUrl}/chat/completions`;
  mock.setFailure(true);
  const failed = await call(url, '{"stream":true}');
  assert.equal(failed.status, 500);
  assert.equal(JSON.parse(failed.body).error.code, "mock_error");
  mock.setFailure(false);
  assert.equal((await call(url, '{"stream":true}')).status, 200);
});

test("records the exact request body even on an injected error", async (t) => {
  const mock = await startMock(t);
  const body = '{"messages": [{"role":"user","content":"合成标记"}], "stream":false}';
  mock.setFailure(true);
  assert.equal((await call(`${mock.baseUrl}/chat/completions`, body)).status, 500);
  assert.deepEqual(mock.requests, [{ method: "POST", url: "/v1/chat/completions", body }]);
});

test("lists the mock model on GET /v1/models", async (t) => {
  const mock = await startMock(t);
  const response = await call(`${mock.baseUrl}/models`);
  assert.equal(response.status, 200);
  assert.deepEqual(JSON.parse(response.body), {
    object: "list",
    data: [{ id: MOCK_MODEL, object: "model", created: 0, owned_by: "mock" }],
  });
});

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createProxyServer } from "../server.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const TEST_KEY = "kp-test-key";
const quietLogger = { log() {}, error() {} };

let server;
let baseUrl;
let tmpDir;

test.before(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "kiro-proxy-test-"));
  const fakeBin = path.join(tmpDir, "fake-kiro.mjs");
  fs.copyFileSync(path.join(__dirname, "..", "fixtures", "fake-kiro.mjs"), fakeBin);
  fs.chmodSync(fakeBin, 0o755);

  server = createProxyServer({
    host: "127.0.0.1",
    port: 0,
    kiroBin: fakeBin,
    workdir: path.join(tmpDir, "workspace"),
    keysFile: path.join(tmpDir, "api-keys.json"),
    apiKeysEnv: `test:${TEST_KEY}`,
    defaultModel: "auto",
    timeoutMs: 10000,
    maxConcurrency: 2,
    maxQueue: 5,
    maxBodyBytes: 100000,
    maxPromptChars: 10000,
    logger: quietLogger,
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  baseUrl = `http://127.0.0.1:${port}`;
});

test.after(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
  if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
});

async function call(pathname, options = {}) {
  const { method = "GET", body, key = TEST_KEY, headers = {} } = options;
  const response = await fetch(baseUrl + pathname, {
    method,
    headers: {
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      ...(key ? { Authorization: `Bearer ${key}` } : {}),
      ...headers,
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await response.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {}
  return { status: response.status, text, json, headers: response.headers };
}

test("health endpoint is public", async () => {
  const result = await call("/health", { key: "" });
  assert.equal(result.status, 200);
  assert.equal(result.json.status, "ok");
  assert.equal(result.json.service, "kiro-proxy");
  assert.equal(result.json.kiro_binary, true);
});

test("prompt requires API key", async () => {
  const result = await call("/v1/prompt", {
    method: "POST",
    body: { prompt: "hi" },
    key: "",
  });
  assert.equal(result.status, 401);
  assert.equal(result.json.error.code, "unauthorized");
});

test("prompt accepts x-api-key header", async () => {
  const result = await call("/v1/prompt", {
    method: "POST",
    body: { prompt: "hi" },
    key: "",
    headers: { "x-api-key": TEST_KEY },
  });
  assert.equal(result.status, 200);
  assert.equal(result.json.text, "Hello from fake: hi");
});

test("prompt returns documented response shape", async () => {
  const result = await call("/v1/prompt", {
    method: "POST",
    body: { prompt: "ping", model: "claude-haiku-5.5" },
  });
  assert.equal(result.status, 200);
  assert.equal(result.json.object, "kiro.proxy.response");
  assert.equal(result.json.model, "claude-haiku-5.5");
  assert.equal(result.json.text, "Hello from fake: ping");
  assert.equal(result.json.reasoning, "");
  assert.equal(result.json.session_id, "sess_fake_123");
  assert.equal(result.json.engine, "v2");
  assert.equal(result.json.status, "success");
  assert.equal(result.json.finish_reason, "end_turn");
  assert.equal(result.json.usage.credits, 0.01);
  assert.equal(result.json.usage.turn_duration_ms, 42);
  assert.equal(typeof result.json.duration_ms, "number");
  assert.match(result.json.id, /^resp_[0-9a-f]{24}$/);
});

test("prompt resumes an existing session", async () => {
  const result = await call("/v1/prompt", {
    method: "POST",
    body: { prompt: "continue", session_id: "sess_existing_456" },
  });
  assert.equal(result.status, 200);
  assert.equal(result.json.session_id, "sess_existing_456");
});

test("prompt supports streaming SSE events", async () => {
  const response = await fetch(baseUrl + "/v1/prompt", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${TEST_KEY}`,
    },
    body: JSON.stringify({ prompt: "stream me", stream: true }),
  });
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type"), /text\/event-stream/);
  const text = await response.text();
  assert.match(text, /event: start/);
  assert.match(text, /event: session/);
  assert.match(text, /event: delta/);
  assert.match(text, /event: done/);
  const doneLine = text.split("\n").find((line) => line.startsWith("data: ") && line.includes('"kiro.proxy.response"'));
  const done = JSON.parse(doneLine.slice(6));
  assert.equal(done.text, "Hello from fake: stream me");
});

test("prompt validates missing prompt", async () => {
  const result = await call("/v1/prompt", { method: "POST", body: {} });
  assert.equal(result.status, 400);
  assert.equal(result.json.error.code, "invalid_request");
});

test("prompt surfaces kiro failures as 502", async () => {
  const result = await call("/v1/prompt", {
    method: "POST",
    body: { prompt: "FAIL_KIRO" },
  });
  assert.equal(result.status, 502);
  assert.equal(result.json.error.code, "kiro_failed");
  assert.match(result.json.error.message, /simulated kiro failure/);
});

test("models endpoint returns OpenAI-style list", async () => {
  const result = await call("/v1/models");
  assert.equal(result.status, 200);
  assert.equal(result.json.object, "list");
  assert.equal(result.json.default_model, "auto");
  assert.equal(result.json.data[0].id, "auto");
  assert.equal(result.json.data[0].object, "model");
  assert.equal(result.json.data[0].owned_by, "kiro");
});

test("chat completions returns OpenAI-compatible response", async () => {
  const result = await call("/v1/chat/completions", {
    method: "POST",
    body: {
      model: "auto",
      messages: [
        { role: "system", content: "Be brief." },
        { role: "user", content: "ping" },
      ],
    },
  });
  assert.equal(result.status, 200);
  assert.equal(result.json.object, "chat.completion");
  assert.equal(result.json.choices[0].message.role, "assistant");
  assert.equal(result.json.choices[0].message.content, "Hello from fake: System:\nBe brief.\n\nUser:\nping");
  assert.equal(result.json.choices[0].finish_reason, "stop");
  assert.equal(result.json.kiro.session_id, "sess_fake_123");
  assert.equal(result.json.kiro.credits, 0.01);
});

test("chat completions supports streaming chunks", async () => {
  const response = await fetch(baseUrl + "/v1/chat/completions", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${TEST_KEY}`,
    },
    body: JSON.stringify({
      model: "auto",
      stream: true,
      messages: [{ role: "user", content: "stream me" }],
    }),
  });
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type"), /text\/event-stream/);
  const text = await response.text();
  assert.match(text, /"object":"chat\.completion\.chunk"/);
  assert.match(text, /"role":"assistant"/);
  assert.match(text, /data: \[DONE\]/);
});

test("unknown routes return 404", async () => {
  const result = await call("/v1/nope");
  assert.equal(result.status, 404);
  assert.equal(result.json.error.code, "not_found");
});

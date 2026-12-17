#!/usr/bin/env node
import http from "node:http";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const VERSION = "1.0.0";

function loadDotEnv(file) {
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    return;
  }
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (!(key in process.env)) process.env[key] = value;
  }
}

function envConfig() {
  loadDotEnv(path.join(__dirname, ".env"));
  return {
    host: process.env.HOST || "0.0.0.0",
    port: Number(process.env.PORT || process.env.PROXY_PORT || 8788),
    kiroBin:
      process.env.KIRO_BIN ||
      path.join(os.homedir(), ".local", "bin", "kiro-cli"),
    workdir: path.resolve(
      process.env.KIRO_WORKDIR || path.join(os.tmpdir(), "kiro-proxy-workspace"),
    ),
    defaultModel: process.env.KIRO_MODEL || "auto",
    defaultAgent: process.env.KIRO_AGENT || "",
    defaultTrustTools: process.env.KIRO_TRUST_TOOLS ?? "",
    timeoutMs: Number(process.env.KIRO_TIMEOUT_MS || 180000),
    maxConcurrency: Math.max(1, Number(process.env.KIRO_MAX_CONCURRENCY || 2)),
    maxQueue: Math.max(0, Number(process.env.KIRO_MAX_QUEUE || 50)),
    maxBodyBytes: Number(process.env.MAX_BODY_BYTES || 1000000),
    maxPromptChars: Number(process.env.MAX_PROMPT_CHARS || 200000),
    keysFile: process.env.KEYS_FILE || path.join(__dirname, "api-keys.json"),
    apiKeysEnv: process.env.PROXY_API_KEYS || "",
    corsOrigin: process.env.CORS_ORIGIN || "*",
    logger: console,
  };
}

class HttpError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function loadApiKeys(cfg) {
  const keys = new Map();
  const envRaw = (cfg.apiKeysEnv || "").trim();
  if (envRaw) {
    envRaw
      .split(",")
      .map((entry) => entry.trim())
      .filter(Boolean)
      .forEach((entry, index) => {
        const sep = entry.indexOf(":");
        if (sep > 0) keys.set(entry.slice(sep + 1).trim(), entry.slice(0, sep).trim());
        else keys.set(entry, `client-${index + 1}`);
      });
    return keys;
  }

  let data = null;
  try {
    data = JSON.parse(fs.readFileSync(cfg.keysFile, "utf8"));
  } catch {}
  if (
    !data ||
    typeof data !== "object" ||
    Array.isArray(data) ||
    Object.keys(data).length === 0
  ) {
    data = { default: "kp-" + crypto.randomBytes(24).toString("hex") };
    try {
      fs.writeFileSync(cfg.keysFile, JSON.stringify(data, null, 2) + "\n", {
        mode: 0o600,
      });
      cfg.logger.log(`[init] generated API key -> ${cfg.keysFile}`);
    } catch (err) {
      cfg.logger.error(`[init] failed to write ${cfg.keysFile}: ${err.message}`);
    }
  }
  for (const [name, key] of Object.entries(data)) {
    if (typeof key === "string" && key.length > 0) keys.set(key, name);
  }
  return keys;
}

function findClient(keys, token) {
  if (!token) return null;
  const tokenBuf = Buffer.from(token);
  for (const [key, name] of keys) {
    const keyBuf = Buffer.from(key);
    if (
      keyBuf.length === tokenBuf.length &&
      crypto.timingSafeEqual(keyBuf, tokenBuf)
    ) {
      return name;
    }
  }
  return null;
}

function requestToken(req) {
  const auth = req.headers.authorization || "";
  if (auth.toLowerCase().startsWith("bearer ")) return auth.slice(7).trim();
  const apiKey = req.headers["x-api-key"];
  return typeof apiKey === "string" ? apiKey.trim() : "";
}

class Gate {
  constructor(limit, maxQueue) {
    this.limit = limit;
    this.maxQueue = maxQueue;
    this.active = 0;
    this.waiters = [];
  }

  acquire() {
    if (this.active < this.limit) {
      this.active += 1;
      return Promise.resolve();
    }
    if (this.waiters.length >= this.maxQueue) {
      return Promise.reject(
        new HttpError(503, "queue_full", "Server is busy, request queue is full"),
      );
    }
    return new Promise((resolve) => this.waiters.push(resolve));
  }

  release() {
    const next = this.waiters.shift();
    if (next) next();
    else this.active -= 1;
  }
}

function extractText(content) {
  if (typeof content === "string") return content;
  if (!content) return "";
  if (Array.isArray(content)) {
    return content.map(extractText).join("");
  }
  if (typeof content === "object") {
    if (content.type === "text" && typeof content.text === "string") {
      return content.text;
    }
    if (typeof content.text === "string") return content.text;
  }
  return "";
}

function runKiro(cfg, opts) {
  return new Promise((resolve, reject) => {
    const args = [
      "chat",
      "--no-interactive",
      "--output-format",
      "stream-json",
      `--trust-tools=${opts.trustTools ?? ""}`,
    ];
    if (opts.model) args.push("--model", opts.model);
    if (opts.agent) args.push("--agent", opts.agent);
    if (opts.effort) args.push("--effort", opts.effort);
    if (opts.resumeId) args.push("--resume-id", opts.resumeId);
    args.push(opts.prompt);

    let child;
    try {
      child = spawn(cfg.kiroBin, args, {
        cwd: cfg.workdir,
        env: { ...process.env, NO_COLOR: "1", FORCE_COLOR: "0" },
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (err) {
      reject(
        new HttpError(502, "kiro_spawn_failed", `Failed to start kiro-cli: ${err.message}`),
      );
      return;
    }

    const result = {
      sessionId: null,
      engine: null,
      text: "",
      reasoning: "",
      status: null,
      stopReason: null,
      usage: { credits: null, turn_duration_ms: null },
    };
    let stderr = "";
    let buffer = "";
    let settled = false;
    let timedOut = false;
    let aborted = false;
    let emittedText = false;

    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (opts.signal) opts.signal.removeEventListener("abort", onAbort);
      fn(value);
    };

    const onAbort = () => {
      aborted = true;
      try {
        child.kill("SIGTERM");
      } catch {}
    };

    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill("SIGTERM");
      } catch {}
      setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {}
      }, 5000).unref();
    }, opts.timeoutMs);

    if (opts.signal) {
      if (opts.signal.aborted) {
        onAbort();
      } else {
        opts.signal.addEventListener("abort", onAbort, { once: true });
      }
    }

    const handleEvent = (event) => {
      if (!event || typeof event !== "object") return;
      const type = event.type;
      const data = event.data || {};
      if (type === "runStarted") {
        result.engine = data.engine ?? result.engine;
        opts.onEvent?.({ type: "start", engine: result.engine });
      } else if (type === "metadata") {
        if (data.sessionId && !result.sessionId) {
          result.sessionId = data.sessionId;
          opts.onEvent?.({ type: "session", session_id: data.sessionId });
        }
        if (Array.isArray(data.meteringUsage)) {
          for (const entry of data.meteringUsage) {
            if (entry && entry.unit === "credit") {
              const value = Number(entry.value || 0);
              result.usage.credits = (result.usage.credits || 0) + value;
            }
          }
        }
        if (typeof data.turnDurationMs === "number") {
          result.usage.turn_duration_ms = data.turnDurationMs;
        }
      } else if (type === "sessionUpdate") {
        const update = data.update || {};
        const kind = update.sessionUpdate;
        if (kind === "agent_message_chunk") {
          const text = extractText(update.content);
          if (text) {
            result.text += text;
            emittedText = true;
            opts.onEvent?.({ type: "delta", text });
          }
        } else if (kind === "agent_thought_chunk") {
          const text = extractText(update.content);
          if (text) {
            result.reasoning += text;
            opts.onEvent?.({ type: "reasoning", text });
          }
        }
      } else if (type === "runFinished") {
        if (data.sessionId) result.sessionId = data.sessionId;
        result.status = data.status ?? result.status;
        result.stopReason = data.stopReason ?? result.stopReason;
        if (!emittedText && typeof data.finalText === "string" && data.finalText) {
          result.text = data.finalText;
          emittedText = true;
          opts.onEvent?.({ type: "delta", text: data.finalText });
        }
      }
    };

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      buffer += chunk;
      let index;
      while ((index = buffer.indexOf("\n")) !== -1) {
        const line = buffer.slice(0, index).trim();
        buffer = buffer.slice(index + 1);
        if (!line) continue;
        try {
          handleEvent(JSON.parse(line));
        } catch {}
      }
    });

    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => {
      stderr = (stderr + chunk).slice(-8000);
    });

    child.on("error", (err) => {
      if (err.code === "ENOENT") {
        finish(
          reject,
          new HttpError(
            500,
            "kiro_binary_not_found",
            `kiro-cli not found at ${cfg.kiroBin}`,
          ),
        );
      } else {
        finish(
          reject,
          new HttpError(502, "kiro_spawn_failed", `Failed to start kiro-cli: ${err.message}`),
        );
      }
    });

    child.on("close", (code, signal) => {
      if (buffer.trim()) {
        try {
          handleEvent(JSON.parse(buffer.trim()));
        } catch {}
      }
      if (aborted) {
        finish(reject, new HttpError(499, "client_closed", "Client disconnected"));
        return;
      }
      if (timedOut) {
        finish(
          reject,
          new HttpError(504, "kiro_timeout", `kiro-cli timed out after ${opts.timeoutMs}ms`),
        );
        return;
      }
      if (code !== 0) {
        const message =
          stderr.trim().slice(-2000) ||
          `kiro-cli exited with code ${code}${signal ? ` (signal ${signal})` : ""}`;
        finish(reject, new HttpError(502, "kiro_failed", message));
        return;
      }
      finish(resolve, result);
    });
  });
}

function runKiroListModels(cfg) {
  return new Promise((resolve, reject) => {
    const child = spawn(cfg.kiroBin, ["chat", "--list-models", "-f", "json"], {
      cwd: cfg.workdir,
      env: { ...process.env, NO_COLOR: "1", FORCE_COLOR: "0" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let settled = false;
    const done = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn(value);
    };
    const timer = setTimeout(() => {
      try {
        child.kill("SIGTERM");
      } catch {}
      done(reject, new HttpError(504, "kiro_timeout", "Listing models timed out"));
    }, 20000);
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (c) => (stdout += c));
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (c) => (stderr = (stderr + c).slice(-4000)));
    child.on("error", (err) => {
      done(
        reject,
        new HttpError(
          err.code === "ENOENT" ? 500 : 502,
          err.code === "ENOENT" ? "kiro_binary_not_found" : "kiro_spawn_failed",
          err.message,
        ),
      );
    });
    child.on("close", (code) => {
      if (code !== 0) {
        done(
          reject,
          new HttpError(502, "kiro_failed", stderr.trim() || `kiro-cli exited with code ${code}`),
        );
        return;
      }
      try {
        done(resolve, JSON.parse(stdout));
      } catch {
        done(reject, new HttpError(502, "kiro_bad_output", "Could not parse model list"));
      }
    });
  });
}

function mapFinishReason(stopReason) {
  if (!stopReason) return "stop";
  if (stopReason === "end_turn") return "stop";
  if (stopReason === "max_tokens" || stopReason === "max_turn_tokens") return "length";
  if (stopReason === "refusal") return "content_filter";
  if (stopReason === "tool_use" || stopReason === "tool_call") return "tool_calls";
  return "stop";
}

function promptFromMessages(messages) {
  if (!Array.isArray(messages) || messages.length === 0) {
    throw new HttpError(400, "invalid_request", "messages must be a non-empty array");
  }
  const parts = [];
  for (const message of messages) {
    if (!message || typeof message !== "object") continue;
    const text = extractText(message.content);
    if (!text) continue;
    if (messages.length === 1 && (message.role || "user") === "user") {
      return text;
    }
    const role = message.role || "user";
    const label =
      role === "system" ? "System" : role === "assistant" ? "Assistant" : "User";
    parts.push(`${label}:\n${text}`);
  }
  const prompt = parts.join("\n\n").trim();
  if (!prompt) {
    throw new HttpError(400, "invalid_request", "No text content found in messages");
  }
  return prompt;
}

function validatePrompt(prompt, cfg) {
  if (typeof prompt !== "string" || prompt.trim().length === 0) {
    throw new HttpError(400, "invalid_request", "prompt is required and must be a non-empty string");
  }
  if (prompt.length > cfg.maxPromptChars) {
    throw new HttpError(
      413,
      "prompt_too_long",
      `prompt exceeds ${cfg.maxPromptChars} characters`,
    );
  }
  return prompt;
}

function optionalString(value, field, maxLength = 200) {
  if (value === undefined || value === null) return "";
  if (typeof value !== "string") {
    throw new HttpError(400, "invalid_request", `${field} must be a string`);
  }
  const trimmed = value.trim();
  if (trimmed.length > maxLength) {
    throw new HttpError(400, "invalid_request", `${field} is too long`);
  }
  return trimmed;
}

function resolveRunOptions(cfg, body, prompt) {
  const model = optionalString(body.model, "model") || cfg.defaultModel;
  const agent = optionalString(body.agent, "agent") || cfg.defaultAgent;
  const trustTools =
    body.trust_tools === undefined
      ? cfg.defaultTrustTools
      : typeof body.trust_tools === "string"
        ? body.trust_tools
        : Array.isArray(body.trust_tools)
          ? body.trust_tools.join(",")
          : null;
  if (trustTools === null) {
    throw new HttpError(400, "invalid_request", "trust_tools must be a string or string array");
  }
  const effort = optionalString(body.effort, "effort", 20);
  const resumeId = optionalString(body.session_id ?? body.sessionId, "session_id", 128);
  const requestedTimeout = Number(body.timeout_ms ?? body.timeoutMs);
  const timeoutMs = Number.isFinite(requestedTimeout) && requestedTimeout > 0
    ? Math.min(Math.max(Math.floor(requestedTimeout), 1000), cfg.timeoutMs)
    : cfg.timeoutMs;
  return { prompt, model, agent, trustTools, effort, resumeId, timeoutMs };
}

function buildPromptResponse(startedAt, options, result) {
  return {
    id: "resp_" + crypto.randomBytes(12).toString("hex"),
    object: "kiro.proxy.response",
    created: Math.floor(Date.now() / 1000),
    model: options.model,
    session_id: result.sessionId,
    engine: result.engine,
    text: result.text,
    reasoning: result.reasoning,
    status: result.status || "success",
    finish_reason: result.stopReason || "end_turn",
    usage: {
      credits: result.usage.credits,
      turn_duration_ms: result.usage.turn_duration_ms,
    },
    duration_ms: Date.now() - startedAt,
  };
}

function sendJson(res, status, payload, extraHeaders = {}) {
  if (res.writableEnded || res.destroyed) return;
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    "Cache-Control": "no-store",
    ...extraHeaders,
  });
  res.end(body);
}

function sendError(res, status, code, message) {
  if (res.writableEnded || res.destroyed) return;
  if (res.headersSent) {
    sseSend(res, "error", { error: { type: code, code, message } });
    if (!res.writableEnded) res.end();
    return;
  }
  sendJson(res, status, { error: { type: code, code, message } });
}

function sseStart(res) {
  res.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache, no-transform",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no",
  });
}

function sseSend(res, event, data) {
  if (res.writableEnded || res.destroyed) return;
  if (event) res.write(`event: ${event}\n`);
  const payload = typeof data === "string" ? data : JSON.stringify(data);
  res.write(`data: ${payload}\n\n`);
}

async function readJsonBody(req, limit) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) {
      throw new HttpError(413, "body_too_large", `Request body exceeds ${limit} bytes`);
    }
    chunks.push(chunk);
  }
  if (size === 0) return {};
  try {
    const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("body must be a JSON object");
    }
    return parsed;
  } catch (err) {
    throw new HttpError(400, "invalid_json", `Invalid JSON body: ${err.message}`);
  }
}

export function createProxyServer(rawConfig = {}) {
  const cfg = {
    host: "0.0.0.0",
    port: 8788,
    kiroBin: path.join(os.homedir(), ".local", "bin", "kiro-cli"),
    workdir: path.join(os.tmpdir(), "kiro-proxy-workspace"),
    defaultModel: "auto",
    defaultAgent: "",
    defaultTrustTools: "",
    timeoutMs: 180000,
    maxConcurrency: 2,
    maxQueue: 50,
    maxBodyBytes: 1000000,
    maxPromptChars: 200000,
    keysFile: path.join(__dirname, "api-keys.json"),
    apiKeysEnv: "",
    corsOrigin: "*",
    logger: console,
    ...rawConfig,
  };

  fs.mkdirSync(cfg.workdir, { recursive: true });
  const keys = loadApiKeys(cfg);
  const gate = new Gate(cfg.maxConcurrency, cfg.maxQueue);
  let modelsCache = { at: 0, payload: null };

  const log = (message) => cfg.logger.log(message);
  const logError = (message) => cfg.logger.error(message);

  async function getModels() {
    const now = Date.now();
    if (modelsCache.payload && now - modelsCache.at < 5 * 60 * 1000) {
      return modelsCache.payload;
    }
    const raw = await runKiroListModels(cfg);
    const models = Array.isArray(raw.models) ? raw.models : [];
    const payload = {
      object: "list",
      data: models.map((model) => ({
        id: model.model_id,
        object: "model",
        created: 0,
        owned_by: "kiro",
        name: model.model_name,
        description: model.description,
        context_window: model.context_window_tokens,
        rate_multiplier: model.rate_multiplier,
        rate_unit: model.rate_unit,
      })),
      default_model: raw.default_model || cfg.defaultModel,
    };
    modelsCache = { at: now, payload };
    return payload;
  }

  async function handlePrompt(req, res, body, clientName) {
    const prompt = validatePrompt(body.prompt, cfg);
    const system = optionalString(body.system, "system", cfg.maxPromptChars);
    const fullPrompt = system ? `${system}\n\n${prompt}` : prompt;
    const options = resolveRunOptions(cfg, body, fullPrompt);
    const stream = body.stream === true;
    const requestId = "req_" + crypto.randomBytes(8).toString("hex");
    const startedAt = Date.now();

    await gate.acquire();
    let releaseDone = false;
    const release = () => {
      if (!releaseDone) {
        releaseDone = true;
        gate.release();
      }
    };

    const controller = new AbortController();
    res.on("close", () => {
      if (!res.writableEnded) controller.abort();
    });

    try {
      if (stream) {
        sseStart(res);
        const result = await runKiro(cfg, {
          ...options,
          signal: controller.signal,
          onEvent: (event) => {
            if (event.type === "start") {
              sseSend(res, "start", { model: options.model, engine: event.engine });
            } else if (event.type === "session") {
              sseSend(res, "session", { session_id: event.session_id });
            } else if (event.type === "delta") {
              sseSend(res, "delta", { text: event.text });
            } else if (event.type === "reasoning") {
              sseSend(res, "reasoning", { text: event.text });
            }
          },
        });
        const response = buildPromptResponse(startedAt, options, result);
        sseSend(res, "done", response);
        res.end();
        log(`[${requestId}] client=${clientName} model=${options.model} stream=true status=ok duration=${response.duration_ms}ms`);
      } else {
        const result = await runKiro(cfg, {
          ...options,
          signal: controller.signal,
        });
        const response = buildPromptResponse(startedAt, options, result);
        sendJson(res, 200, response);
        log(`[${requestId}] client=${clientName} model=${options.model} stream=false status=ok duration=${response.duration_ms}ms`);
      }
    } catch (err) {
      if (err instanceof HttpError) {
        if (err.code !== "client_closed") {
          logError(`[${requestId}] client=${clientName} status=${err.status} code=${err.code} message=${err.message}`);
        }
        sendError(res, err.status, err.code, err.message);
      } else {
        logError(`[${requestId}] internal error: ${err.stack || err.message}`);
        sendError(res, 500, "internal_error", "Internal server error");
      }
    } finally {
      release();
    }
  }

  async function handleChatCompletions(req, res, body, clientName) {
    const prompt = promptFromMessages(body.messages);
    const options = resolveRunOptions(cfg, { ...body, prompt }, prompt);
    const stream = body.stream === true;
    const requestId = "chatcmpl-" + crypto.randomBytes(12).toString("hex");
    const startedAt = Date.now();
    const created = Math.floor(startedAt / 1000);

    await gate.acquire();
    let releaseDone = false;
    const release = () => {
      if (!releaseDone) {
        releaseDone = true;
        gate.release();
      }
    };

    const controller = new AbortController();
    res.on("close", () => {
      if (!res.writableEnded) controller.abort();
    });

    try {
      if (stream) {
        sseStart(res);
        let sentRole = false;
        const result = await runKiro(cfg, {
          ...options,
          signal: controller.signal,
          onEvent: (event) => {
            if (event.type === "delta") {
              const delta = sentRole
                ? { content: event.text }
                : { role: "assistant", content: event.text };
              sentRole = true;
              sseSend(res, null, {
                id: requestId,
                object: "chat.completion.chunk",
                created,
                model: options.model,
                choices: [{ index: 0, delta, finish_reason: null }],
              });
            }
          },
        });
        if (!sentRole) {
          sseSend(res, null, {
            id: requestId,
            object: "chat.completion.chunk",
            created,
            model: options.model,
            choices: [{ index: 0, delta: { role: "assistant", content: result.text }, finish_reason: null }],
          });
        }
        sseSend(res, null, {
          id: requestId,
          object: "chat.completion.chunk",
          created,
          model: options.model,
          choices: [
            {
              index: 0,
              delta: {},
              finish_reason: mapFinishReason(result.stopReason),
            },
          ],
          usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
          kiro: {
            session_id: result.sessionId,
            credits: result.usage.credits,
            turn_duration_ms: result.usage.turn_duration_ms,
            stop_reason: result.stopReason,
          },
        });
        sseSend(res, null, "[DONE]");
        res.end();
        log(`[${requestId}] client=${clientName} model=${options.model} stream=true status=ok duration=${Date.now() - startedAt}ms`);
      } else {
        const result = await runKiro(cfg, {
          ...options,
          signal: controller.signal,
        });
        const response = {
          id: requestId,
          object: "chat.completion",
          created,
          model: options.model,
          choices: [
            {
              index: 0,
              message: { role: "assistant", content: result.text },
              finish_reason: mapFinishReason(result.stopReason),
            },
          ],
          usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
          kiro: {
            session_id: result.sessionId,
            engine: result.engine,
            credits: result.usage.credits,
            turn_duration_ms: result.usage.turn_duration_ms,
            stop_reason: result.stopReason,
            reasoning: result.reasoning,
            duration_ms: Date.now() - startedAt,
          },
        };
        sendJson(res, 200, response);
        log(`[${requestId}] client=${clientName} model=${options.model} stream=false status=ok duration=${Date.now() - startedAt}ms`);
      }
    } catch (err) {
      if (err instanceof HttpError) {
        if (err.code !== "client_closed") {
          logError(`[${requestId}] client=${clientName} status=${err.status} code=${err.code} message=${err.message}`);
        }
        sendError(res, err.status, err.code, err.message);
      } else {
        logError(`[${requestId}] internal error: ${err.stack || err.message}`);
        sendError(res, 500, "internal_error", "Internal server error");
      }
    } finally {
      release();
    }
  }

  const server = http.createServer(async (req, res) => {
    const corsHeaders = {
      "Access-Control-Allow-Origin": cfg.corsOrigin,
      "Access-Control-Allow-Headers": "Authorization, Content-Type, x-api-key",
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    };
    for (const [name, value] of Object.entries(corsHeaders)) {
      res.setHeader(name, value);
    }

    if (req.method === "OPTIONS") {
      res.writeHead(204);
      res.end();
      return;
    }

    let url;
    try {
      url = new URL(req.url, "http://localhost");
    } catch {
      sendError(res, 400, "invalid_request", "Invalid request URL");
      return;
    }
    const pathname = url.pathname.replace(/\/+$/, "") || "/";

    if (req.method === "GET" && (pathname === "/health" || pathname === "/healthz")) {
      sendJson(res, 200, {
        status: "ok",
        service: "kiro-proxy",
        version: VERSION,
        kiro_binary: fs.existsSync(cfg.kiroBin),
        models_cached: Boolean(modelsCache.payload),
        time: new Date().toISOString(),
      });
      return;
    }

    const clientName = findClient(keys, requestToken(req));
    if (!clientName) {
      sendJson(
        res,
        401,
        {
          error: {
            type: "unauthorized",
            code: "unauthorized",
            message: "Missing or invalid API key",
          },
        },
        { "WWW-Authenticate": 'Bearer realm="kiro-proxy"' },
      );
      return;
    }

    try {
      if (req.method === "GET" && pathname === "/v1/models") {
        const payload = await getModels();
        sendJson(res, 200, payload);
        return;
      }

      if (req.method === "POST" && (pathname === "/v1/prompt" || pathname === "/prompt")) {
        const body = await readJsonBody(req, cfg.maxBodyBytes);
        await handlePrompt(req, res, body, clientName);
        return;
      }

      if (req.method === "POST" && pathname === "/v1/chat/completions") {
        const body = await readJsonBody(req, cfg.maxBodyBytes);
        await handleChatCompletions(req, res, body, clientName);
        return;
      }

      const known = ["/v1/models", "/v1/prompt", "/prompt", "/v1/chat/completions"];
      if (known.includes(pathname)) {
        sendError(res, 405, "method_not_allowed", `Method ${req.method} not allowed`);
        return;
      }
      sendError(res, 404, "not_found", `No route for ${req.method} ${pathname}`);
    } catch (err) {
      if (err instanceof HttpError) {
        sendError(res, err.status, err.code, err.message);
      } else {
        logError(`[server] internal error: ${err.stack || err.message}`);
        sendError(res, 500, "internal_error", "Internal server error");
      }
    }
  });

  server.kiroConfig = cfg;
  return server;
}

const isMain =
  process.argv[1] &&
  fs.realpathSync(path.resolve(process.argv[1])) ===
    fs.realpathSync(fileURLToPath(import.meta.url));
if (isMain) {
  const cfg = envConfig();
  const server = createProxyServer(cfg);
  server.listen(cfg.port, cfg.host, () => {
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : cfg.port;
    console.log(`[kiro-proxy] listening on http://${cfg.host}:${port}`);
    console.log(`[kiro-proxy] kiro binary: ${cfg.kiroBin}`);
    console.log(`[kiro-proxy] workdir: ${cfg.workdir}`);
    console.log(`[kiro-proxy] default model: ${cfg.defaultModel}`);
    console.log(`[kiro-proxy] concurrency: ${cfg.maxConcurrency}, queue: ${cfg.maxQueue}`);
  });
  const shutdown = () => {
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 3000).unref();
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

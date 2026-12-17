# kiro-proxy

A small HTTP proxy that accepts instructions/prompts over an authenticated API and forwards them to a **Kiro account** through the `kiro-cli` binary. It exposes both a native prompt API (with SSE streaming) and an OpenAI-compatible `/v1/chat/completions` endpoint.

```
client  ──(API key)──▶  kiro-proxy  ──(logged-in kiro-cli session)──▶  Kiro account
```

- Zero npm dependencies (Node.js >= 20 built-ins only)
- API-key authentication for clients
- Non-streaming JSON and streaming SSE responses
- Native `/v1/prompt` endpoint + OpenAI-compatible `/v1/chat/completions`
- Concurrency limit + request queue
- Per-request timeouts and clean cancellation
- Model listing via `kiro-cli chat --list-models`

## Requirements

- Node.js 20 or newer
- [`kiro-cli`](https://kiro.dev) installed and logged in as the OS user that runs the proxy
- A Kiro account with available credits

## Quick start

```bash
git clone https://github.com/emkaxacdotid/kiro-proxy.git
cd kiro-proxy
cp .env.example .env
# Edit .env and set PROXY_API_KEYS=client:<long-random-key>
npm start
```

Server starts on `http://0.0.0.0:8788`, so another PC can reach it over the network.

If `PROXY_API_KEYS` is empty, the server generates `api-keys.json` on first start (mode `0600`, gitignored):

```bash
cat api-keys.json
# { "default": "kp-..." }
```

Run the test suite with a fake Kiro binary (no credits consumed):

```bash
npm test
```

## Connecting from another PC

Another PC sends instructions to this machine over HTTP; this machine runs Kiro and returns the answer in the same HTTP response to the sending PC.

1. On this machine, find its reachable IP:
   ```bash
   hostname -I
   curl -s https://api.ipify.org   # public IP (if the machine is behind NAT/cloud)
   ```
2. Make sure TCP port `8788` is reachable from the other PC (cloud security group / firewall / NAT port forwarding). Test from the other PC:
   ```bash
   curl http://<SERVER_IP>:8788/health
   ```
3. From the other PC, send a prompt with the API key:
   ```bash
   curl -X POST http://<SERVER_IP>:8788/v1/prompt \
     -H "Authorization: Bearer YOUR_KEY" \
     -H "Content-Type: application/json" \
     -d '{"prompt": "Reply with exactly: REMOTE_OK"}'
   ```
   Or use the included client:
   ```bash
   KIRO_PROXY_URL=http://<SERVER_IP>:8788 \
   KIRO_PROXY_KEY=YOUR_KEY \
   node examples/client.mjs "Summarize the release notes"
   ```
   Add `--stream` to print deltas as they arrive, or `--model claude-haiku-5.5` to choose a model.

The sending PC only needs the base URL (`http://<SERVER_IP>:8788`), the API key, and the request format. Kiro credentials stay on this machine. If the machine is only reachable privately, use a VPN or an SSH tunnel from the sending PC:

```bash
ssh -L 8788:127.0.0.1:8788 ubuntu@<SERVER_IP>
# then use http://127.0.0.1:8788 on the sending PC
```

The proxy speaks plain HTTP; if it is exposed to the public internet, put it behind a TLS reverse proxy (Caddy/Nginx) or restrict access with a firewall/VPN.

## Credentials needed

### 1. Client → proxy (API key)

Clients authenticate with an API key in either header:

```
Authorization: Bearer <key>
x-api-key: <key>
```

Configure keys in one of two ways:

- `PROXY_API_KEYS` in `.env` or the environment, format `name:key,name2:key2` (comma-separated). Example:
  ```bash
  PROXY_API_KEYS=client:$(openssl rand -hex 24)
  ```
- Or leave `PROXY_API_KEYS` empty and let the server create/read `api-keys.json` (`{ "name": "key" }`).

Only `/health` is public. Every `/v1/*` route requires a valid key. Never commit `api-keys.json` or `.env`.

### 2. Proxy → Kiro account (Kiro CLI login session)

The proxy forwards requests by invoking `kiro-cli`, so it uses whatever Kiro account is logged in for the OS user running the server:

- Binary: `KIRO_BIN` (default `~/.local/bin/kiro-cli`)
- Login session: stored by Kiro CLI in `~/.local/share/kiro-cli/data.sqlite3` (table `auth_kv`, key `kirocli:social:token`). The token is not read by the proxy and must **not** be put in `.env` or committed.
- Verify the account:
  ```bash
  kiro-cli whoami
  ```
- On this host the logged-in account is GitHub user `michael.kristianto001@binus.ac.id`.

To connect a different account or a fresh server, log in as the same OS user that will run the proxy:

```bash
# GitHub or Google social login (device flow works headlessly)
kiro-cli login --social github --use-device-flow
# or: kiro-cli login --social google --use-device-flow

# AWS IAM Identity Center / Kiro Pro
kiro-cli login --license pro \
  --identity-provider https://my-org.awsapps.com/start \
  --region us-east-1 --use-device-flow
```

Notes:

- No AWS access keys are needed for social login; authentication is the Kiro CLI session.
- If the server runs under systemd or another user, make sure `HOME` points to the directory containing `.local/share/kiro-cli`, or run the service as that user.
- Verify the login works non-interactively:
  ```bash
  kiro-cli chat --no-interactive --trust-tools= --output-format stream-json \
    --model claude-haiku-5.5 "Reply with exactly: PONG"
  ```

### 3. Optional configuration

| Variable | Default | Description |
|----------|---------|-------------|
| `HOST` | `0.0.0.0` | Bind address (all interfaces so remote PCs can connect) |
| `PORT` | `8788` | Listen port |
| `PROXY_API_KEYS` | _(empty)_ | Comma-separated `name:key` client keys; empty uses `api-keys.json` |
| `KEYS_FILE` | `./api-keys.json` | Auto-generated keys file path |
| `KIRO_BIN` | `~/.local/bin/kiro-cli` | Path to `kiro-cli` |
| `KIRO_WORKDIR` | `/tmp/kiro-proxy-workspace` | Working directory for `kiro-cli` |
| `KIRO_MODEL` | `auto` | Default Kiro model |
| `KIRO_AGENT` | _(empty)_ | Default Kiro agent (`--agent`) |
| `KIRO_TRUST_TOOLS` | _(empty)_ | Default trusted tools (`--trust-tools=...`); empty disables tool use |
| `KIRO_TIMEOUT_MS` | `180000` | Max time per Kiro run (also upper bound for `timeout_ms`) |
| `KIRO_MAX_CONCURRENCY` | `2` | Concurrent `kiro-cli` processes |
| `KIRO_MAX_QUEUE` | `50` | Max waiting requests before returning `503 queue_full` |
| `MAX_BODY_BYTES` | `1000000` | Max request body size |
| `MAX_PROMPT_CHARS` | `200000` | Max prompt length |
| `CORS_ORIGIN` | `*` | `Access-Control-Allow-Origin` value |

## API reference

### `GET /health`

Public, no auth.

```bash
curl http://127.0.0.1:8788/health
```

```json
{
  "status": "ok",
  "service": "kiro-proxy",
  "version": "1.0.0",
  "kiro_binary": true,
  "models_cached": false,
  "time": "2026-12-17T11:04:18.364Z"
}
```

### `GET /v1/models`

Lists models available to the Kiro account (cached 5 minutes).

```bash
curl http://127.0.0.1:8788/v1/models \
  -H "Authorization: Bearer YOUR_KEY"
```

```json
{
  "object": "list",
  "data": [
    {
      "id": "auto",
      "object": "model",
      "created": 0,
      "owned_by": "kiro",
      "name": "auto",
      "description": "Models chosen by task for optimal usage and consistent quality",
      "context_window": 1000000,
      "rate_multiplier": 1,
      "rate_unit": "Credit"
    }
  ],
  "default_model": "auto"
}
```

### `POST /v1/prompt` (native)

Send a prompt/instruction and get Kiro's answer. Alias: `POST /prompt`.

Request fields:

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `prompt` | string | yes | Prompt/instruction text (max `MAX_PROMPT_CHARS`) |
| `system` | string | no | Prepended to `prompt` as `<system>\n\n<prompt>` |
| `model` | string | no | Kiro model id (default `KIRO_MODEL`, e.g. `auto`, `claude-haiku-5.5`) |
| `agent` | string | no | Kiro agent name (`--agent`) |
| `trust_tools` | string or string[] | no | Tools trusted during the run; default `KIRO_TRUST_TOOLS` (empty = no tools) |
| `effort` | string | no | Kiro effort level: `low`, `medium`, `high`, `xhigh`, `max` |
| `session_id` | string | no | Resume an existing Kiro session (`--resume-id`) |
| `timeout_ms` | number | no | Per-request timeout, clamped to `[1000, KIRO_TIMEOUT_MS]` |
| `stream` | boolean | no | `true` returns SSE events instead of one JSON object |

#### Non-streaming example

```bash
curl -X POST http://127.0.0.1:8788/v1/prompt \
  -H "Authorization: Bearer YOUR_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "prompt": "Reply with exactly: PROXY_OK",
    "model": "claude-haiku-5.5"
  }'
```

Expected response (`200 OK`, `application/json`):

```json
{
  "id": "resp_69e3e362f555caef708b7544",
  "object": "kiro.proxy.response",
  "created": 1797505461,
  "model": "claude-haiku-5.5",
  "session_id": "0ea738b9-b5fd-47f8-844d-c610c16fe586",
  "engine": "v2",
  "text": "PROXY_OK",
  "reasoning": "",
  "status": "success",
  "finish_reason": "end_turn",
  "usage": {
    "credits": 0.0017041034825870638,
    "turn_duration_ms": 857
  },
  "duration_ms": 2464
}
```

Response fields:

| Field | Description |
|-------|-------------|
| `id` | Proxy response id (`resp_...`) |
| `object` | Always `kiro.proxy.response` |
| `created` | Unix timestamp (seconds) |
| `model` | Model used |
| `session_id` | Kiro session id; pass it back as `session_id` for multi-turn |
| `engine` | Kiro agent engine reported by `runStarted` (e.g. `v2`) |
| `text` | Final assistant text (all `agent_message_chunk` deltas concatenated) |
| `reasoning` | Concatenated thought chunks if Kiro emits them, else `""` |
| `status` | Kiro run status (`success` on success) |
| `finish_reason` | Kiro `stopReason`, e.g. `end_turn` |
| `usage.credits` | Credits consumed in this run (may be `null`) |
| `usage.turn_duration_ms` | Kiro-reported turn duration (may be `null`) |
| `duration_ms` | Wall-clock duration of the proxy request |

#### Streaming example

Set `"stream": true`. The response is `text/event-stream`:

```bash
curl -N -X POST http://127.0.0.1:8788/v1/prompt \
  -H "Authorization: Bearer YOUR_KEY" \
  -H "Content-Type: application/json" \
  -d '{"prompt": "Count to three", "stream": true}'
```

Expected SSE stream:

```
event: start
data: {"model":"auto","engine":"v2"}

event: session
data: {"session_id":"0ea738b9-b5fd-47f8-844d-c610c16fe586"}

event: delta
data: {"text":"One, "}

event: delta
data: {"text":"two, three."}

event: done
data: {"id":"resp_...","object":"kiro.proxy.response","created":1797505461,"model":"auto","session_id":"0ea738b9-b5fd-47f8-844d-c610c16fe586","engine":"v2","text":"One, two, three.","reasoning":"","status":"success","finish_reason":"end_turn","usage":{"credits":0.01,"turn_duration_ms":42},"duration_ms":1200}
```

| Event | Data | Meaning |
|-------|------|---------|
| `start` | `{ model, engine }` | Kiro run started |
| `session` | `{ session_id }` | Kiro session id (send back as `session_id` to continue) |
| `delta` | `{ text }` | Assistant text chunk |
| `reasoning` | `{ text }` | Reasoning/thought chunk (if emitted) |
| `done` | Full response object (same shape as non-stream) | Run finished successfully |
| `error` | `{ error: { type, code, message } }` | Failure after the stream started |

If an error happens before SSE headers are sent, a normal JSON error response is returned.

### `POST /v1/chat/completions` (OpenAI-compatible)

Accepts standard OpenAI chat completion requests. `messages` are flattened into a single prompt: a single `user` message is sent as-is; multiple messages become labeled `System:` / `User:` / `Assistant:` blocks.

```bash
curl -X POST http://127.0.0.1:8788/v1/chat/completions \
  -H "Authorization: Bearer YOUR_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "claude-haiku-5.5",
    "messages": [
      {"role": "system", "content": "Be brief."},
      {"role": "user", "content": "Say hello"}
    ]
  }'
```

Expected response (`200 OK`):

```json
{
  "id": "chatcmpl-1f2a3b4c5d6e7f8a9b0c1d2e",
  "object": "chat.completion",
  "created": 1797505461,
  "model": "claude-haiku-5.5",
  "choices": [
    {
      "index": 0,
      "message": {
        "role": "assistant",
        "content": "Hello!"
      },
      "finish_reason": "stop"
    }
  ],
  "usage": {
    "prompt_tokens": 0,
    "completion_tokens": 0,
    "total_tokens": 0
  },
  "kiro": {
    "session_id": "0ea738b9-b5fd-47f8-844d-c610c16fe586",
    "engine": "v2",
    "credits": 0.0017,
    "turn_duration_ms": 857,
    "stop_reason": "end_turn",
    "reasoning": "",
    "duration_ms": 2464
  }
}
```

With `"stream": true`, returns OpenAI-style SSE chunks (`object: "chat.completion.chunk"`), ending with a final chunk containing `finish_reason` and a `kiro` summary, followed by `data: [DONE]`.

Note: Kiro reports credits, not token counts, so `usage.*_tokens` are always `0`; real usage is in `kiro.credits`.

Other fields accepted by `/v1/chat/completions`: `session_id`, `agent`, `trust_tools`, `effort`, `timeout_ms`. `model` defaults to `KIRO_MODEL`.

### Errors

All errors use this shape:

```json
{
  "error": {
    "type": "invalid_request",
    "code": "invalid_request",
    "message": "prompt is required and must be a non-empty string"
  }
}
```

| HTTP status | `code` | When |
|-------------|--------|------|
| `400` | `invalid_request` / `invalid_json` | Missing/invalid fields or malformed JSON |
| `401` | `unauthorized` | Missing or invalid API key |
| `404` | `not_found` | Unknown route |
| `405` | `method_not_allowed` | Wrong HTTP method on a known route |
| `413` | `body_too_large` / `prompt_too_long` | Body or prompt exceeds limits |
| `500` | `kiro_binary_not_found` | `KIRO_BIN` does not exist |
| `502` | `kiro_failed` / `kiro_spawn_failed` / `kiro_bad_output` | Kiro CLI failed or returned invalid output |
| `503` | `queue_full` | Too many queued requests |
| `504` | `kiro_timeout` | Kiro run exceeded timeout |

## How it works

For each request the proxy runs:

```bash
kiro-cli chat --no-interactive --output-format stream-json --trust-tools=<tools> \
  --model <model> [--agent <agent>] [--effort <effort>] [--resume-id <session>] \
  "<prompt>"
```

and maps Kiro's JSON Lines events:

| Kiro event | Proxy behavior |
|------------|----------------|
| `runStarted` | Records `engine`, emits SSE `start` |
| `metadata` (`sessionId`) | Records `session_id`, emits SSE `session` |
| `sessionUpdate` / `agent_message_chunk` | Appends text, emits SSE `delta` |
| `sessionUpdate` / `agent_thought_chunk` | Appends reasoning, emits SSE `reasoning` |
| `metadata` (`meteringUsage`, `turnDurationMs`) | Fills `usage.credits` and `usage.turn_duration_ms` |
| `runFinished` | Records `status`, `stopReason`, fallback `finalText` |

Behavior notes:

- Tool use is disabled by default (`--trust-tools=`); Kiro runs in `KIRO_WORKDIR`. Enabling tools lets the model act on the server filesystem, so only enable for trusted clients.
- Each request consumes Kiro credits from the logged-in account.
- `KIRO_MAX_CONCURRENCY` bounds parallel `kiro-cli` processes; excess requests wait in a queue up to `KIRO_MAX_QUEUE`.
- Client disconnects terminate the running `kiro-cli` process.

## Deployment (systemd)

```ini
# /etc/systemd/system/kiro-proxy.service
[Unit]
Description=Kiro Proxy
After=network.target

[Service]
Type=simple
User=ubuntu
WorkingDirectory=/opt/kiro-proxy
EnvironmentFile=/opt/kiro-proxy/.env
ExecStart=/usr/bin/env node /opt/kiro-proxy/server.mjs
Restart=always
RestartSec=5

[Install]
WantedBy=multi-user.target
```

```bash
sudo cp deploy/kiro-proxy.service /etc/systemd/system/kiro-proxy.service
sudo systemctl daemon-reload
sudo systemctl enable --now kiro-proxy
```

The service must run as the user whose Kiro CLI login is active (or with `HOME` set to that user's home). To access a localhost-bound server remotely, use a reverse proxy with TLS or an SSH tunnel:

```bash
ssh -L 8788:127.0.0.1:8788 user@your-server
```

## Limitations

- This is an unofficial wrapper around `kiro-cli`, not Kiro's private API. Kiro CLI updates may change event formats.
- One `kiro-cli` process is spawned per request, so latency includes CLI startup (~1-3s).
- OpenAI-compatible endpoint ignores sampling parameters (`temperature`, `max_tokens`, `tools`, etc.) because Kiro CLI does not expose them.
- Token usage is not reported by Kiro; credits are reported instead.

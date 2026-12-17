#!/usr/bin/env node
const baseUrl = (process.env.KIRO_PROXY_URL || "http://127.0.0.1:8788").replace(/\/+$/, "");
const apiKey = process.env.KIRO_PROXY_KEY || "";
const args = process.argv.slice(2);
const stream = args.includes("--stream");
const modelIndex = args.indexOf("--model");
const model = modelIndex !== -1 ? args[modelIndex + 1] : undefined;
const skip = new Set();
if (modelIndex !== -1) {
  skip.add(modelIndex);
  skip.add(modelIndex + 1);
}
if (args.includes("--stream")) skip.add(args.indexOf("--stream"));
const prompt = args.filter((_, index) => !skip.has(index)).join(" ").trim();

if (!apiKey) {
  console.error("Set KIRO_PROXY_KEY to the API key from the proxy server.");
  process.exit(1);
}
if (!prompt) {
  console.error("Usage: KIRO_PROXY_URL=http://SERVER_IP:8788 KIRO_PROXY_KEY=KEY node examples/client.mjs [--stream] [--model MODEL] \"prompt\"");
  process.exit(1);
}

const response = await fetch(`${baseUrl}/v1/prompt`, {
  method: "POST",
  headers: {
    Authorization: `Bearer ${apiKey}`,
    "Content-Type": "application/json",
  },
  body: JSON.stringify({ prompt, stream, ...(model ? { model } : {}) }),
});

if (!response.ok) {
  console.error(`HTTP ${response.status}: ${await response.text()}`);
  process.exit(1);
}

if (!stream) {
  const result = await response.json();
  console.log(result.text);
  console.error(`session_id=${result.session_id} credits=${result.usage?.credits ?? "?"} duration_ms=${result.duration_ms}`);
} else {
  const decoder = new TextDecoder();
  let buffer = "";
  let event = "";
  for await (const chunk of response.body) {
    buffer += decoder.decode(chunk, { stream: true });
    let newline;
    while ((newline = buffer.indexOf("\n")) !== -1) {
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      if (line.startsWith("event:")) {
        event = line.slice(6).trim();
      } else if (line.startsWith("data:")) {
        const data = JSON.parse(line.slice(5).trim());
        if (event === "delta") process.stdout.write(data.text);
        else if (event === "done") {
          process.stdout.write("\n");
          console.error(`session_id=${data.session_id} credits=${data.usage?.credits ?? "?"} duration_ms=${data.duration_ms}`);
        } else if (event === "error") {
          console.error(`error: ${data.error?.message || JSON.stringify(data)}`);
          process.exitCode = 1;
        }
      }
    }
  }
}

#!/usr/bin/env node
const args = process.argv.slice(2);

if (args.includes("--list-models")) {
  process.stdout.write(
    JSON.stringify({
      models: [
        {
          model_name: "auto",
          description: "Models chosen by task for optimal usage",
          model_id: "auto",
          context_window_tokens: 1000000,
          rate_multiplier: 1.0,
          rate_unit: "Credit",
        },
        {
          model_name: "claude-haiku-5.5",
          description: "Claude Haiku 5.5 model",
          model_id: "claude-haiku-5.5",
          context_window_tokens: 1000000,
          rate_multiplier: 0.06,
          rate_unit: "Credit",
        },
      ],
      default_model: "auto",
    }),
  );
  process.exit(0);
}

const prompt = args[args.length - 1] || "";

if (prompt.includes("FAIL_KIRO")) {
  process.stderr.write("simulated kiro failure\n");
  process.exit(1);
}

const resumeIndex = args.indexOf("--resume-id");
const sessionId = resumeIndex !== -1 ? args[resumeIndex + 1] : "sess_fake_123";
const text = `Hello from fake: ${prompt}`;
const chunks = ["Hello from ", `fake: ${prompt}`];

const emit = (event) => {
  process.stdout.write(JSON.stringify(event) + "\n");
};

emit({ type: "runStarted", data: { payloadSchema: "acp", engine: "v2" } });
emit({
  type: "metadata",
  data: {
    sessionId,
    contextUsagePercentage: 0.5,
    reasoning: { support: "toggleable", effortLevels: ["low", "high"] },
  },
});
for (const chunk of chunks) {
  emit({
    type: "sessionUpdate",
    data: {
      sessionId,
      update: {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: chunk },
      },
    },
  });
}
emit({
  type: "metadata",
  data: {
    sessionId,
    meteringUsage: [{ value: 0.01, unit: "credit" }],
    turnDurationMs: 42,
  },
});
emit({
  type: "runFinished",
  data: {
    sessionId,
    status: "success",
    stopReason: "end_turn",
    finalText: text,
    finalTextTruncated: false,
  },
});

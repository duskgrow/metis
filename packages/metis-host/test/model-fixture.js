import { existsSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const model = { id: "metis-shared", name: "Metis Shared", inputModalities: ["text"] };
const routes = new Map([
  ["metis-model-reasoning", {
    name: "Metis Reasoning",
    reasoning: {
      efforts: [
        { id: "low", name: "Low" },
        { id: "high", name: "High" },
      ],
      defaultEffort: "low",
    },
  }],
  ["metis-model-plain", { name: "Metis Plain" }],
]);
const holdMarker = "METIS_MODEL_HOLD";
const releaseMarker = "metis-test-model.release";

// Implement the public adapter defaults locally, as in restart-fixture.js.
class ModelAdapter {
  constructor(waitForRelease) {
    this.waitForRelease = waitForRelease;
  }

  providerInfo(id) {
    return { id, name: routes.get(id).name };
  }

  providerRetryPolicy() {
    return undefined;
  }

  imageRequestPricing() {
    return undefined;
  }

  imageRequestTarget(_provider, _model, image) {
    return { width: image.width, height: image.height, maxBytes: image.bytes };
  }

  async listModels(provider) {
    return [{ provider, ...model }];
  }

  async resolveModel(provider, modelId, signal) {
    signal?.throwIfAborted();
    if (modelId !== model.id) throw new Error(`Unknown fixture model: ${modelId}`);
    const { reasoning } = routes.get(provider);
    return {
      provider,
      ...model,
      // dsh checks the target's capacity when switching routes in an existing Session.
      context: { contextWindow: 128_000 },
      ...(reasoning === undefined ? {} : { reasoning }),
    };
  }

  async prepareCall(provider, modelId, signal) {
    return {
      model: await this.resolveModel(provider, modelId, signal),
      stream: (options) => this.stream(options),
    };
  }

  async *stream(options) {
    const { signal } = options;
    signal?.throwIfAborted();
    if (options.purpose !== undefined) {
      yield { type: "finish", reason: { kind: "stop" } };
      return;
    }

    // dsh also sends runtime reminders as user-role messages.
    const user = options.messages.findLast(
      (message) => message.role === "user" && message.source?.kind === "user",
    );
    const prompt = user?.content
      .filter((part) => part.type === "text")
      .map((part) => part.text)
      .join("\n") ?? "";
    const route = `${options.provider}/${options.model}`;
    const effort = options.reasoningEffort ?? "none";
    const text = `**Metis model fixture**\n\nRoute: \`${route}\`\n\nEffort: \`${effort}\`\n\nPrompt: ${prompt}`;

    yield { type: "block-start", index: 0, blockType: "text" };
    yield { type: "text-delta", index: 0, text };
    if (prompt.includes(holdMarker)) {
      await this.waitForRelease(options.sessionId, signal);
    }
    signal?.throwIfAborted();
    yield { type: "block-end", index: 0, block: { type: "text", text } };
    yield { type: "usage", usage: { inputTokens: 12, outputTokens: 8, totalTokens: 20 } };
    yield { type: "finish", reason: { kind: "stop" } };
  }
}

export const inject = ["llm", "sessions"];

export function apply(ctx) {
  ctx.llm.registerAdapter(
    [...routes.keys()],
    new ModelAdapter(async (sessionId, signal) => {
      const cwd = ctx.sessions.get(sessionId)?.header.cwd;
      if (cwd === undefined) throw new Error("Model fixture gate requires a live Session cwd");
      // The test owns this marker. Remove it before starting another held turn in this project.
      const releasePath = join(cwd, releaseMarker);
      while (!existsSync(releasePath)) {
        await delay(25, undefined, { signal });
      }
    }),
  );
}

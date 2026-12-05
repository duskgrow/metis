const provider = "metis-job-fixture";
const model = "controlled";
const startMarker = "METIS_TEST_JOB_START";
const quickMarker = "METIS_TEST_JOB_QUICK";

class JobFixtureAdapter {
  providerInfo(id) {
    return { id, name: id };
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

  listModels() {
    return Promise.resolve([]);
  }

  resolveModel(providerId, modelId) {
    return Promise.resolve({ provider: providerId, id: modelId, name: modelId });
  }

  async prepareCall(providerId, modelId, signal) {
    return {
      model: await this.resolveModel(providerId, modelId, signal),
      stream: (options) => this.stream(options),
    };
  }

  async *stream(options) {
    if (options.purpose !== undefined) {
      yield { type: "finish", reason: { kind: "stop" } };
      return;
    }
    yield { type: "block-start", index: 0, blockType: "text" };
    yield { type: "text-delta", index: 0, text: "Job fixture turn acknowledged." };
    yield { type: "block-end", index: 0, block: { type: "text", text: "Job fixture turn acknowledged." } };
    yield { type: "finish", reason: { kind: "stop" } };
  }
}

export const inject = ["llm", "jobs"];

export function apply(ctx) {
  console.log("[metis-test] job fixture loaded");
  ctx.llm.registerAdapter([provider], new JobFixtureAdapter());
  ctx.on(
    "agent/created",
    ({ agent }) => {
      agent.model.select({ provider, model });
      agent.ctx.on("session/event", (_session, event) => {
        if (event.type !== "user/message" || !Array.isArray(event.data.content)) {
          return;
        }
        const text = event.data.content
          .filter((part) => part.type === "text")
          .map((part) => part.text)
          .join("\n");

        if (text.includes(startMarker)) {
          Promise.resolve()
            .then(() => {
              const rootCallId = "call-job-root";
              const callId = "call-job-sub";
              agent.session.append("tool/call", {
                turn: 1,
                step: 1,
                callId: rootCallId,
                name: "bash",
                arguments: JSON.stringify({
                  command: "sleep 30",
                  run_in_background: true,
                }),
              });
              let resolveDone;
              let jobHandle;
              let cancelled = false;
              const done = new Promise((resolve) => {
                resolveDone = resolve;
              });
              const id = ctx.jobs.start({
                kind: "bash",
                label: "fixture background job",
                owner: agent.id,
                toolCall: { callId, rootCallId },
                run(handle) {
                  jobHandle = handle;
                  handle.updateProgress("step 1/2");
                  handle.append("stdout-line-1\n", { channel: "stdout" });
                  handle.append("stderr-line-1\n", { channel: "stderr" });
                  handle.append("phase-log-1\n", { channel: "log" });
                  return {
                    done,
                    cancel(reason) {
                      if (cancelled) return;
                      cancelled = true;
                      jobHandle?.append("closing-line\n", { channel: "stdout" });
                      resolveDone({
                        status: "killed",
                        detail: reason ?? "cancelled",
                      });
                    },
                  };
                },
              });
              console.log(`[metis-test] job started ${id}`);
            })
            .catch((error) => {
              console.log(`[metis-test] job fixture error: ${String(error)}`);
            });
        }

        if (text.includes(quickMarker)) {
          Promise.resolve()
            .then(() => {
              const id = ctx.jobs.start({
                kind: "bash",
                label: "fixture quick job",
                owner: agent.id,
                run(handle) {
                  handle.append("quick-done\n", { channel: "stdout" });
                  return {
                    done: Promise.resolve({
                      status: "completed",
                      detail: "exit code: 0",
                    }),
                    cancel() {},
                  };
                },
              });
              console.log(`[metis-test] job quick ${id}`);
            })
            .catch((error) => {
              console.log(`[metis-test] job fixture error: ${String(error)}`);
            });
        }
      });
    },
    { global: true },
  );
}

import type { Context } from "@deepseek-ai/cordis";
import type { SessionPromptRequest, SessionPromptValue } from "@deepseek-ai/dsh-api-session-controller";
import { Remote, RemoteError, TypertRemoteService } from "@deepseek-ai/dsh-typert-protocol";

declare module "@deepseek-ai/dsh-typert-protocol" {
  interface RemoteErrorDetailsMap {
    "workbench/owner-required": Record<string, never>;
  }
}

type Agent = NonNullable<ReturnType<Context["agents"]["get"]>>;
type Message = Agent["inbox"]["nextTurn"][number];
type Selection = Pick<Parameters<Context["llm"]["resolveCallConfig"]>[0], "provider" | "model" | "reasoningEffort">;

interface PromptRequest {
  readonly sessionId: SessionPromptRequest["sessionId"];
  readonly requestId: SessionPromptRequest["requestId"];
  readonly text: string;
  readonly provider: string;
  readonly model: string;
  readonly reasoningEffort?: NonNullable<Selection["reasoningEffort"]>;
}

interface Binding {
  readonly requestId: SessionPromptRequest["requestId"];
  readonly selection: Selection;
  turn?: number;
}

interface PromptValue extends SessionPromptValue {
  /** Last journal sequence while the newly accepted message is still held in the inbox. */
  readonly admittedThrough?: number;
}

const REQUEST_PREFIX = "metis-workbench:";

function requestIdOf(message: Message): string | undefined {
  const source = message.source;
  return source.kind === "user" && "rpcId" in source ? source.rpcId : undefined;
}

function sameSelection(left: Selection, right: Selection): boolean {
  return left.provider === right.provider && left.model === right.model
    && left.reasoningEffort === right.reasoningEffort;
}

function busy(): RemoteError {
  return new RemoteError("session/agent-busy", "The Session is busy. Wait for it to become idle.", {
    reason: "WORKBENCH_PROMPT_REQUIRES_IDLE",
  });
}

/** Bind a route to a text prompt through the public dsh inbox and step hooks. */
export class WorkbenchPromptService extends TypertRemoteService {
  static inject = ["typertGateway", "agents", "llm", "sessionController"];

  // One binding per live Agent, including when a claimed message has not entered a step yet.
  private readonly pending = new WeakMap<Agent, Binding>();

  constructor(ctx: Context) {
    super(ctx, "metisWorkbenchPrompt", { namespace: "workbench" });
    ctx.on("agent/inbox/claimed", ({ agent, message, turn }) => {
      const binding = this.pending.get(agent);
      if (binding === undefined || binding.requestId !== requestIdOf(message)) return;
      // dsh captures the step's model immediately after this synchronous event.
      binding.turn = turn;
      agent.model.select(binding.selection);
    }, { global: true });
    ctx.on("agent/pre-step", ({ agent, turn, messages, modelSelection }, next) => {
      const binding = this.pending.get(agent);
      // A restored inbox entry has no live binding. A failed claim listener
      // also must never let the text fall through to the Session's other model.
      for (const message of messages) {
        const requestId = requestIdOf(message);
        if (requestId?.startsWith(REQUEST_PREFIX) && (binding?.turn !== turn || binding.requestId !== requestId)) {
          throw new Error("The Workbench prompt no longer has a live model selection.");
        }
      }
      if (binding?.turn === turn && !sameSelection(binding.selection, modelSelection)) {
        throw new Error("The Workbench prompt's selected model changed before the step started.");
      }
      return next();
    }, { global: true });
    ctx.on("agent/inbox/discarded", ({ agent, message }) => {
      const binding = this.pending.get(agent);
      if (binding !== undefined && requestIdOf(message) === binding.requestId) this.pending.delete(agent);
    }, { global: true });
    ctx.on("session/event", (session, event) => {
      if (event.type !== "turn/end") return;
      const agent = ctx.agents.get(session.id);
      if (
        agent !== undefined && agent.session === session
        && this.pending.get(agent)?.turn === event.data.turn
      ) this.pending.delete(agent);
    }, { global: true });
  }

  @Remote
  async prompt(request: PromptRequest, signal: AbortSignal): Promise<PromptValue> {
    if (this.ctx.invocation?.peer.principal.kind !== "owner") {
      throw new RemoteError("workbench/owner-required", "Only the Host owner may send a Workbench prompt.", {});
    }
    if (
      ![request?.sessionId, request?.requestId, request?.text, request?.provider, request?.model]
        .every(value => typeof value === "string" && value.trim() !== "")
      || (request.reasoningEffort !== undefined
        && (typeof request.reasoningEffort !== "string" || request.reasoningEffort.trim() === ""))
    ) {
      throw new RemoteError(
        "gateway/bad-request",
        "Workbench prompting requires text, a Session, and a model selection.",
        {},
      );
    }
    signal.throwIfAborted();
    const sessionController = this.ctx.sessionController;
    const resolved = await sessionController.resolveAgent(request.sessionId);
    if ("error" in resolved) throw resolved.error;
    const { agent } = resolved;
    const { provider, model, reasoningEffort } = request;
    const requestId = `${REQUEST_PREFIX}${request.requestId}` as SessionPromptRequest["requestId"];
    const selection: Selection = { provider, model, ...(reasoningEffort === undefined ? {} : { reasoningEffort }) };
    try {
      const models = await this.ctx.llm.listModels(provider);
      if (!models.some(candidate => candidate.id === model)) throw new Error("Model is not listed.");
      await this.ctx.llm.resolveCallConfig(selection, signal);
    } catch (error: unknown) {
      signal.throwIfAborted();
      throw new RemoteError("session/model-unavailable", "The Host cannot use the requested model or effort.", {
        provider,
        model,
      }, { cause: error });
    }
    signal.throwIfAborted();
    if (this.ctx.agents.get(agent.id) !== agent) {
      throw new RemoteError("session/not-found", "The Session changed during model validation.", {
        sessionId: request.sessionId,
      });
    }
    try {
      return agent.runMaintenance(async maintenance => {
        const admission = AbortSignal.any([signal, maintenance]);
        admission.throwIfAborted();
        if (this.pending.has(agent) || agent.inbox.nextTurn.length !== 0 || agent.inbox.nextStep.length !== 0) {
          throw busy();
        }
        this.pending.set(agent, { requestId, selection });
        let admitted = false;
        try {
          const receipt = await sessionController.prompt({
            sessionId: request.sessionId,
            requestId,
            mode: "queue",
            content: [{ type: "text", text: request.text }],
          }, admission);
          admitted = agent.inbox.nextTurn.some(message => requestIdOf(message) === requestId);
          return admitted ? { ...receipt, admittedThrough: agent.session.seq - 1 } : receipt;
        } finally {
          // With the driver held, an acknowledgment without an inbox entry
          // is already settled and must not leave a binding behind.
          if (!admitted) this.pending.delete(agent);
        }
      });
    } catch {
      // runMaintenance rejects synchronously when another operation owns the Agent.
      throw busy();
    }
  }
}

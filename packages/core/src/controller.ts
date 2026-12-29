import { getAgent } from "./agent.js";
import { recordToolCall, recordModelTurn, recordDelegation, recordError, flushObservability, setTraceId } from "./observability.js";

export type AgentMode = "chat" | "plan" | "build";

// Only these calls can run without granting additional capabilities.
const READ_TOOLS = new Set([
  "mastra_workspace_read_file", "mastra_workspace_grep", "mastra_workspace_list_files",
  "mastra_workspace_file_stat", "mastra_workspace_search", "skill", "skill_read", "skill_search",
  "recall",
]);

const MODE_INSTRUCTIONS: Record<AgentMode, string> = {
  chat:
    "You are in chat mode. Discuss the codebase, answer questions, and explore ideas. Do not make changes unless explicitly asked.",
  plan: "You are in plan mode. Analyze the codebase, design solutions, and write detailed plans. Do NOT modify any files. Write your plan as a structured document.",
  build:
    "You are in build mode. Execute the plan — make changes to files, run commands, and implement the solution. Report progress and verify results.",
};

/** Events emitted during agent streaming */
export interface StreamCallbacks {
  onTextChunk?: (chunk: string) => void;
  /** User must approve or deny a dangerous tool call before it executes */
  onApprovalRequired?: (
    tool: { name: string; args: unknown },
  ) => Promise<boolean>;
  /** Supervisor is about to delegate to a subagent */
  onDelegationStart?: (agent: string, prompt: string) => void;
  /** Subagent finished and returned results */
  onDelegationComplete?: (agent: string, resultPreview: string) => void;
  onStepFinish?: (reason: string) => void;
  onFinish?: () => void;
  onError?: (error: Error) => void;
}

export class SailController {
  constructor(private readonly options: {
    textOnly?: boolean;
    allowedTools?: string[];
    excludedTools?: string[];
    systemPrompt?: string;
  } = {}) {}

  private currentMode: AgentMode = "chat";
  private autoApprove = false;
  private autoDeny = false;

  get mode(): AgentMode {
    return this.currentMode;
  }

  switchMode(mode: AgentMode): void {
    if (!MODE_INSTRUCTIONS[mode]) {
      throw new Error(`Unknown mode: ${mode}. Valid modes: chat, plan, build`);
    }
    this.currentMode = mode;
  }

  /** Auto-approve all dangerous tools (--approve flag) */
  setAutoApprove(enabled: boolean): void {
    this.autoApprove = enabled;
  }

  /** Auto-deny all dangerous tools (--no-approve flag) */
  setAutoDeny(enabled: boolean): void {
    this.autoDeny = enabled;
  }

  private toolHooks(ask?: StreamCallbacks["onApprovalRequired"]) {
    return {
      beforeToolCall: async ({ toolName, input }: { toolName: string; input: unknown }) => {
        const { allowedTools, excludedTools } = this.options;
        // Only direct tools can honor a per-tool CLI filter.
        const directTool = READ_TOOLS.has(toolName) || toolName.startsWith("mastra_workspace_") ||
          toolName === "web_fetch" || toolName === "retain";
        const filtered = (allowedTools && !allowedTools.includes(toolName)) ||
          excludedTools?.includes(toolName) || ((allowedTools || excludedTools) && !directTool);
        if (filtered) {
          return { proceed: false as const, output: { error: `Tool filtered: ${toolName}` } };
        }
        if (READ_TOOLS.has(toolName)) return;
        const allowed = this.currentMode !== "plan" && !this.autoDeny &&
          (this.autoApprove || Boolean(await ask?.({ name: toolName, args: input })));
        recordToolCall(toolName, input ?? {}, allowed ? "approved" : "denied", 0, allowed);
        if (!allowed) return { proceed: false as const, output: { error: `Tool denied: ${toolName}` } };
      },
    };
  }

  private defaultMaxSteps(): number {
    return this.currentMode === "chat" ? 10 : this.currentMode === "plan" ? 15 : 25;
  }

  private buildPrompt(userPrompt: string): string {
    const modeInstructions = MODE_INSTRUCTIONS[this.currentMode];
    return `${modeInstructions}\n\n${userPrompt}`;
  }

  private systemContext() {
    const { systemPrompt } = this.options;
    return systemPrompt ? [{ role: "system" as const, content: systemPrompt }] : undefined;
  }

  async stream(
    prompt: string,
    options: {
      abortSignal?: AbortSignal;
      resource?: string;
      thread?: string | false;
      maxSteps?: number;
    } & StreamCallbacks = {}
  ) {
    const {
      resource = "default-user",
      thread,
      maxSteps = this.defaultMaxSteps(),
      onTextChunk,
      onApprovalRequired,
      onDelegationStart,
      onDelegationComplete,
      onStepFinish,
      onFinish,
      onError,
    } = options;

    const fullPrompt = this.buildPrompt(prompt);
    const threadId = thread || `thread-${Date.now()}`;
    setTraceId(threadId);
    const t0 = Date.now();
    let textLen = 0;

    try {
      const agent = await getAgent(this.options);   // get supervisor
      const mastraStream = await agent.stream(fullPrompt, {
        untilIdle: true,
        abortSignal: options.abortSignal,
        context: this.systemContext(),
        memory: thread === false ? undefined : { resource, thread: threadId },
        maxSteps,
        toolCallConcurrency: 5,
        hooks: this.toolHooks(onApprovalRequired),
        delegation: onDelegationStart || onDelegationComplete ? {
          onDelegationStart: async (ctx: any) => {
            onDelegationStart?.(ctx.primitiveId ?? "unknown", ctx.prompt ?? "");
            recordDelegation(ctx.primitiveId ?? "?", "start", ctx.prompt ?? "");
            return { proceed: true };
          },
          onDelegationComplete: async (ctx: any) => {
            const preview = typeof ctx.result === "string"
              ? ctx.result
              : JSON.stringify(ctx.result);
            onDelegationComplete?.(ctx.primitiveId ?? "unknown", preview);
            recordDelegation(ctx.primitiveId ?? "?", "complete", preview);
            if (ctx.error) {
              return { feedback: `${ctx.primitiveId} failed: ${ctx.error}` };
            }
          },
        } : undefined,
        onStepFinish: (step: any) => {
          const reason = step?.finishReason ?? step?.stepResult?.reason ?? "?";
          onStepFinish?.(reason);
          recordModelTurn(reason, textLen, step?.usage ? {
            input: step.usage.inputTokens,
            output: step.usage.outputTokens,
          } : undefined, Date.now() - t0, fullPrompt);

          // Record tool results (has both tool name and output)
          for (const tr of step?.toolResults ?? []) {
            const p = tr.payload ?? tr;
            recordToolCall(p.toolName ?? "?", p.args ?? {}, p.result ?? "ok", 0);
          }
        },
      });

      let fullResponse = "";
      for await (const chunk of mastraStream.textStream) {
        fullResponse += chunk;
        textLen += chunk.length;
        onTextChunk?.(chunk);
      }
      // Mastra's text-only stream filters out model error events.
      if (mastraStream.error) throw mastraStream.error;

      // Emit a content-rich span with full prompt and response
      recordModelTurn("content", fullResponse.length, undefined, undefined, fullPrompt, fullResponse);

      onFinish?.();
      await flushObservability();
      return await mastraStream;
    } catch (error) {
      recordError((error as Error).message);
      onError?.(error as Error);
      throw error;
    }
  }

  async generate(
    prompt: string,
    options: {
      resource?: string;
      thread?: string | false;
      maxSteps?: number;
    } = {}
  ) {
    const {
      resource = "default-user",
      thread,
      maxSteps = this.defaultMaxSteps(),
    } = options;

    const fullPrompt = this.buildPrompt(prompt);
    const threadId = thread || `thread-${Date.now()}`;
    setTraceId(threadId);
    const t0 = Date.now();

    const agent = await getAgent(this.options);
    const result = await agent.generate(fullPrompt, {
      hooks: this.toolHooks(),
      context: this.systemContext(),
      memory: thread === false ? undefined : { resource, thread: threadId },
      maxSteps,
    });

    const usage = (result as any).usage;
    recordModelTurn(
      result.finishReason ?? "stop",
      result.text?.length ?? 0,
      usage ? { input: usage.promptTokens ?? usage.inputTokens ?? 0, output: usage.completionTokens ?? usage.outputTokens ?? 0 } : undefined,
      Date.now() - t0,
      fullPrompt,
      result.text ?? "",
    );
    await flushObservability();

    return result;
  }
}

import { expect, it, vi } from "vitest";
import { Agent } from "@mastra/core/agent";
import { createTool } from "@mastra/core/tools";
import { LibSQLStore } from "@mastra/libsql";
import { Memory } from "@mastra/memory";
import { z } from "zod";
import { SailController } from "../src/controller.js";

const { stream, generate } = vi.hoisted(() => ({
  stream: vi.fn().mockResolvedValue({ textStream: [] }),
  generate: vi.fn().mockResolvedValue({ text: "" }),
}));
vi.mock("../src/agent.js", () => ({ getAgent: async () => ({ stream, generate }) }));

it("keeps ephemeral streamed and generated turns out of LibSQL", async () => {
  const storage = new LibSQLStore({ id: "test-memory", url: ":memory:" });
  const memory = new Memory({ storage });
  const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };
  const agent = new Agent({
    id: "test-ephemeral", name: "test-ephemeral", instructions: "test", memory,
    model: {
      specificationVersion: "v2", provider: "test", modelId: "test", supportedUrls: {},
      doGenerate: async () => ({
        content: [{ type: "text", text: "reply" }],
        finishReason: "stop", usage, warnings: [],
      }),
      doStream: async () => ({
        stream: new ReadableStream({
          start(controller) {
            controller.enqueue({ type: "stream-start", warnings: [] });
            controller.enqueue({ type: "text-start", id: "one" });
            controller.enqueue({ type: "text-delta", id: "one", delta: "reply" });
            controller.enqueue({ type: "text-end", id: "one" });
            controller.enqueue({ type: "finish", finishReason: "stop", usage });
            controller.close();
          },
        }),
      }),
    },
  });
  try {
    stream.mockImplementationOnce((prompt, options) => agent.stream(prompt, options));
    generate.mockImplementationOnce((prompt, options) => agent.generate(prompt, options));
    const controller = new SailController();
    const onTextChunk = vi.fn();
    await controller.stream("private streamed prompt", { thread: false, onTextChunk });
    expect(onTextChunk).toHaveBeenCalledWith("reply");
    const response = await controller.generate("private generated prompt", { thread: false });
    expect(response.text).toBe("reply");
    expect((await memory.listThreads({ filter: { resourceId: "default-user" } })).threads).toEqual([]);
  } finally {
    await storage.close();
  }
});

it("reports a model stream error after partial output instead of finishing successfully", async () => {
  const failure = new Error("Model stream interrupted");
  const agent = new Agent({
    id: "test-stream", name: "test-stream", instructions: "test",
    model: {
      specificationVersion: "v2", provider: "test", modelId: "test", supportedUrls: {},
      doGenerate: async () => { throw new Error("Unexpected non-streaming request"); },
      doStream: async () => ({
        stream: new ReadableStream({
          start(controller) {
            controller.enqueue({ type: "stream-start", warnings: [] });
            controller.enqueue({ type: "text-start", id: "one" });
            controller.enqueue({ type: "text-delta", id: "one", delta: "Partial response" });
            controller.enqueue({ type: "text-end", id: "one" });
            controller.enqueue({ type: "error", error: failure });
            controller.close();
          },
        }),
      }),
    },
  });
  stream.mockImplementationOnce((prompt, options) => agent.stream(prompt, options));
  const onTextChunk = vi.fn();
  const onFinish = vi.fn();
  const onError = vi.fn();

  await expect(new SailController().stream("hi", { onTextChunk, onFinish, onError }))
    .rejects.toThrow(failure.message);
  expect(onTextChunk).toHaveBeenCalledWith("Partial response");
  expect(onFinish).not.toHaveBeenCalled();
  expect(onError).toHaveBeenCalledWith(failure);
});

it("returns a denied tool result and allows the turn to continue", async () => {
  const controller = new SailController();
  await controller.stream("hi", { onApprovalRequired: async () => false });
  const execute = vi.fn().mockResolvedValue("executed");
  const agent = new Agent({
    id: "test", name: "test", instructions: "test",
    model: {
      specificationVersion: "v2", provider: "test", modelId: "test", supportedUrls: {},
      doGenerate: async () => ({
        content: [{ type: "tool-call", toolCallId: "one", toolName: "test_action", input: "{}" }],
        finishReason: "tool-calls", usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 }, warnings: [],
      }),
      doStream: async () => { throw new Error("Unexpected streaming request"); },
    },
    tools: { test_action: createTool({ id: "test_action", description: "test", inputSchema: z.object({}), execute }) },
  });
  const hooks = stream.mock.lastCall![1].hooks;
  const response = await agent.generate("call test_action", { hooks, maxSteps: 1 });
  expect(JSON.stringify(response.toolResults)).toContain("Tool denied: test_action");
  expect(execute).not.toHaveBeenCalled();
  expect(await hooks.beforeToolCall({ toolName: "mastra_workspace_read_file" })).toBeUndefined();
});

it("blocks writes and delegation in plan mode even with auto-approval", async () => {
  const controller = new SailController();
  controller.switchMode("plan");
  controller.setAutoApprove(true);
  await controller.generate("plan");
  const hook = generate.mock.lastCall![1].hooks.beforeToolCall;
  for (const toolName of ["mastra_workspace_mkdir", "agent-code-fixer", "mastra_workspace_execute_command"]) {
    expect(await hook({ toolName })).toMatchObject({ proceed: false });
  }
});

it("filters tools and delegated calls on the noninteractive path", async () => {
  const controller = new SailController({ excludedTools: ["mastra_workspace_read_file"] });
  controller.setAutoApprove(true);
  await controller.generate("hi");
  const hook = generate.mock.lastCall![1].hooks.beforeToolCall;
  expect(await hook({ toolName: "mastra_workspace_read_file" })).toMatchObject({ proceed: false });
  expect(await hook({ toolName: "agent-code-fixer" })).toMatchObject({ proceed: false });
});

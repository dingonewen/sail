import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { getAgent, resetAgent } from "../src/agent.js";

it("refreshes model-dependent memory settings while preserving the conversation", async () => {
  const directory = await mkdtemp(join(tmpdir(), "sail-model-switch-"));
  const threadId = "switch-thread";
  const resourceId = "switch-user";
  vi.stubEnv("SAIL_DB_PATH", join(directory, "memory.db"));
  vi.stubEnv("SAIL_MODEL", "openai/gpt-4o-mini");
  vi.stubEnv("SAIL_SEMANTIC_RECALL", "true");
  vi.stubEnv("OPENAI_API_KEY", "local-test-placeholder");
  vi.stubEnv("ANTHROPIC_API_KEY", "local-test-placeholder");

  try {
    const before = await getAgent();
    const originalMemory = (await before.getMemory())!;
    expect(originalMemory.getMergedThreadConfig().semanticRecall).toBeTruthy();
    await originalMemory.createThread({ threadId, resourceId });
    await originalMemory.saveMessages({
      messages: [{
        id: "previous-message", role: "user", threadId, resourceId,
        createdAt: new Date(),
        content: { format: 2, parts: [{ type: "text", text: "Keep this conversation" }] },
      }],
      memoryConfig: { semanticRecall: false },
    });

    vi.stubEnv("SAIL_MODEL", "anthropic/claude-sonnet-4-6");
    resetAgent();
    const after = await getAgent();
    const currentMemory = (await after.getMemory())!;
    const config = currentMemory.getMergedThreadConfig();
    expect((await after.getModel()).modelId).toBe("claude-sonnet-4-6");
    expect(config.observationalMemory).toMatchObject({ model: "anthropic/claude-sonnet-4-6" });
    expect(Boolean(config.semanticRecall)).toBe(false);
    const history = await currentMemory.recall({ threadId, resourceId });
    expect(history.messages[0].content.parts).toContainEqual({
      type: "text", text: "Keep this conversation",
    });

    vi.stubEnv("SAIL_MODEL", "openai/gpt-4o-mini");
    resetAgent();
    const restoredMemory = (await (await getAgent()).getMemory())!;
    expect(restoredMemory.getMergedThreadConfig().semanticRecall).toBeTruthy();
  } finally {
    resetAgent();
    vi.unstubAllEnvs();
    await rm(directory, { recursive: true, force: true });
  }
});

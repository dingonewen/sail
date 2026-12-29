import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { getAgent } from "../src/agent.js";
import { createMemory } from "../src/memory.js";

it("recalls the first page and renders text from a stored message", async () => {
  const directory = await mkdtemp(join(tmpdir(), "sail-recall-"));
  vi.stubEnv("SAIL_DB_PATH", join(directory, "memory.db"));
  vi.stubEnv("SAIL_MODEL", "");
  vi.stubEnv("SAIL_SEMANTIC_RECALL", "false");

  try {
    const memory = createMemory();
    const threadId = "recall-thread";
    const resourceId = "recall-user";
    await memory.createThread({ threadId, resourceId });
    await memory.saveMessages({
      messages: [{
        id: "message-one",
        role: "user",
        type: "text",
        createdAt: new Date(),
        threadId,
        resourceId,
        content: {
          format: 2,
          parts: [
            { type: "text", text: "Use spaces." },
            { type: "text", text: "Indent with two." },
          ],
        },
      }],
    });

    const agent = await getAgent();
    const { recall } = await agent.listTools();
    const result = await recall.execute!({ query: "indentation", limit: 1 }, {
      agent: { threadId, resourceId },
    });
    expect(result).toEqual({ results: "[user] Use spaces.\nIndent with two." });
  } finally {
    vi.unstubAllEnvs();
    await rm(directory, { recursive: true, force: true });
  }
});

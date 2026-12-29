import { afterEach, expect, it, vi } from "vitest";
import { buildServer } from "../src/server.js";
import { JobQueue } from "../src/queue.js";

afterEach(() => vi.unstubAllEnvs());

it("requires credentials at startup", async () => {
  vi.stubEnv("SAIL_API_TOKEN", "");
  await expect(buildServer()).rejects.toThrow("SAIL_API_TOKEN");
});

it("checks credentials before queue access and accepts an authenticated submission", async () => {
  vi.stubEnv("SAIL_API_TOKEN", "test-secret");
  const queue = new JobQueue();
  const enqueue = vi.spyOn(queue, "enqueue").mockResolvedValue({
    taskId: "one", conversationId: "generated-thread", status: "queued",
  });
  const app = await buildServer(queue);
  const request = { method: "POST" as const, url: "/chat", payload: { message: "hello" } };
  try {
    expect((await app.inject(request)).statusCode).toBe(401);
    expect((await app.inject({ url: "/chat/one", headers: { authorization: "Basic wrong" } })).statusCode).toBe(401);
    expect((await app.inject({ url: "/chat" })).statusCode).toBe(401);
    expect(enqueue).not.toHaveBeenCalled();
    const headers = { authorization: "Basic " + Buffer.from("sail:test-secret").toString("base64") };
    expect((await app.inject({ ...request, headers, payload: { message: " \t\n " } })).statusCode).toBe(400);
    expect(enqueue).not.toHaveBeenCalled();
    const accepted = await app.inject({ ...request, headers, payload: { message: "  hello  " } });
    expect(accepted.statusCode).toBe(201);
    expect(accepted.json()).toEqual({ taskId: "one", conversationId: "generated-thread", status: "queued" });
    expect(enqueue).toHaveBeenCalledWith(expect.objectContaining({ prompt: "hello" }));
    expect((await app.inject({ ...request, headers, payload: { message: "hello", mode: "build" } })).statusCode).toBe(400);
    expect(enqueue).toHaveBeenCalledTimes(1);
  } finally {
    await app.close();
  }
});

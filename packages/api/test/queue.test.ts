import { expect, it, vi } from "vitest";
import { JobQueue } from "../src/queue.js";

const data = { userId: "u", conversationId: "c", mode: "chat", prompt: "hello" };
const active = { id: "1", data, getState: async () => "active" };
const failed = { id: "2", data, finishedOn: 20, failedReason: "failed", getState: async () => "failed" };
const add = vi.fn();

vi.mock("bullmq", () => ({
  Queue: class {
    add = add;
    getJob() { return active; }
    getJobs() { return [active, failed]; }
  },
}));

it("returns the conversation ID used to enqueue the initial message and its follow-up", async () => {
  const queue = new JobQueue();
  const initial = await queue.enqueue({ prompt: "hello" });
  expect(initial.conversationId).toEqual(expect.any(String));
  const followUp = await queue.enqueue({ prompt: "follow-up", conversationId: initial.conversationId });
  expect(followUp.conversationId).toBe(initial.conversationId);
  for (const prompt of ["hello", "follow-up"]) {
    expect(add).toHaveBeenCalledWith(
      "chat",
      expect.objectContaining({ prompt, conversationId: initial.conversationId }),
      expect.any(Object),
    );
  }
});

it("uses queue state for polling and listing, including failures with a finish timestamp", async () => {
  const queue = new JobQueue();
  expect((await queue.getJob("1"))?.status).toBe("running");
  expect((await queue.listJobs()).map(job => job.status)).toEqual(["running", "failed"]);
});

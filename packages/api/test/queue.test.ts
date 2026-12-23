import { expect, it, vi } from "vitest";
import { JobQueue } from "../src/queue.js";

const data = { userId: "u", conversationId: "c", mode: "chat", prompt: "hello" };
const active = { id: "1", data, getState: async () => "active" };
const failed = { id: "2", data, finishedOn: 20, failedReason: "failed", getState: async () => "failed" };

vi.mock("bullmq", () => ({
  Queue: class {
    getJob() { return active; }
    getJobs() { return [active, failed]; }
  },
}));

it("uses queue state for polling and listing, including failures with a finish timestamp", async () => {
  const queue = new JobQueue();
  expect((await queue.getJob("1"))?.status).toBe("running");
  expect((await queue.listJobs()).map(job => job.status)).toEqual(["running", "failed"]);
});

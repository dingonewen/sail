import { afterEach, expect, it, vi } from "vitest";
import type { Redis } from "ioredis";
import { acquireLease } from "../src/lease.js";

afterEach(() => vi.useRealTimers());

it("renews with the acquisition token and aborts when ownership changes", async () => {
  vi.useFakeTimers();
  const redis = { set: vi.fn().mockResolvedValue("OK"), eval: vi.fn().mockResolvedValueOnce(1).mockResolvedValue(0) };
  const lease = await acquireLease(redis as unknown as Redis, "session");
  const owner = redis.set.mock.calls[0][1];
  await vi.advanceTimersByTimeAsync(100_000);
  expect(redis.eval).toHaveBeenCalledWith(expect.stringContaining("pexpire"), 1, "session", owner, 300_000);
  expect(lease?.signal.aborted).toBe(false);
  await vi.advanceTimersByTimeAsync(100_000);
  expect(lease?.signal.aborted).toBe(true);
  await lease?.close();
  expect(redis.eval).toHaveBeenLastCalledWith(expect.stringContaining("del"), 1, "session", owner);
});

it("leaves an existing lease alone on contention", async () => {
  const redis = { set: vi.fn().mockResolvedValue(null), eval: vi.fn() };
  expect(await acquireLease(redis as unknown as Redis, "session")).toBeUndefined();
  expect(redis.eval).not.toHaveBeenCalled();
});

import { randomUUID } from "node:crypto";
import type { Redis } from "ioredis";

const TTL = 300_000;
const renew = "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('pexpire', KEYS[1], ARGV[2]) else return 0 end";
const release = "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end";

export async function acquireLease(redis: Redis, key: string) {
  const owner = randomUUID();
  const started = performance.now();
  if (!await redis.set(key, owner, "PX", TTL, "NX")) return;
  const controller = new AbortController();
  let deadline = started + TTL;
  let timer: NodeJS.Timeout;
  let closed = false;
  const lost = () => controller.abort(new Error("Conversation lease lost"));
  let expiry = setTimeout(lost, Math.max(0, deadline - performance.now()));

  async function refresh() {
    const sent = performance.now();
    try {
      if (sent >= deadline || !await redis.eval(renew, 1, key, owner, TTL)) return lost();
      if (closed || controller.signal.aborted) return;
      if (performance.now() >= deadline) return lost();
      deadline = sent + TTL;
      clearTimeout(expiry);
      expiry = setTimeout(lost, Math.max(0, deadline - performance.now()));
      timer = setTimeout(refresh, TTL / 3);
    } catch {
      lost();
    }
  }

  if (performance.now() >= deadline) lost();
  timer = setTimeout(refresh, TTL / 3);
  return {
    signal: controller.signal,
    async close() {
      closed = true;
      clearTimeout(timer);
      clearTimeout(expiry);
      await redis.eval(release, 1, key, owner);
    },
  };
}

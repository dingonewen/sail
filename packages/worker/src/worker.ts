import { acquireLease } from "./lease.js";
import { DelayedError, Worker } from "bullmq";
import { Redis } from "ioredis";
import { SailController, autoApplyProvider, applyOtlp } from "@sail/core";

const REDIS_HOST = process.env.REDIS_HOST || "localhost";
const REDIS_PORT = parseInt(process.env.REDIS_PORT || "6379", 10);

// Shared Redis client for distributed locks
const redis = new Redis({ host: REDIS_HOST, port: REDIS_PORT });

interface JobData {
  prompt: string;
  userId: string;
  conversationId: string;
  mode: "chat" | "plan" | "build";
}

// ── Provider — auto-load from ~/.sail/config.json ──
const provider = autoApplyProvider();
if (provider) {
  console.log(`Worker provider: ${provider.name} (${process.env.SAIL_MODEL})`);
} else if (!process.env.SAIL_MODEL) {
  console.warn("Worker: no provider configured. Set SAIL_MODEL and API key env vars.");
}

// ── OTLP — enable Logfire if SAIL_OBSERVABILITY is set ──
if (process.env.SAIL_OBSERVABILITY && process.env.SAIL_OBSERVABILITY !== "off") {
  applyOtlp();
  console.log("Worker: Logfire enabled");
}

// ── BullMQ Worker ──
const worker = new Worker<JobData>(
  "sail-chat",
  async (job, token) => {
    const { prompt, userId, conversationId, mode } = job.data;
    if (mode === "build") throw new Error("Build mode requires the local Sail CLI");
    const lockKey = `sail:lock:${conversationId}`;

    const lease = await acquireLease(redis, lockKey);
    if (!lease) {
      await job.moveToDelayed(Date.now() + 3000, token);
      throw new DelayedError();
    }

    try {
      console.log(`[worker] Processing ${job.id} (mode: ${mode})`);

      const controller = new SailController({ textOnly: true });
      controller.switchMode(mode || "chat");

      let accumulated = "";
      lease.signal.throwIfAborted();
      await controller.stream(prompt, {
        abortSignal: lease.signal,
        resource: userId,
        thread: conversationId,
        onTextChunk: (chunk: string) => {
          accumulated += chunk;
        },
      });

      lease.signal.throwIfAborted();
      console.log(`[worker] Completed ${job.id}`);
      return { result: accumulated || "(no output)" };
    } finally {
      await lease.close();
    }
  },
  {
    connection: { host: REDIS_HOST, port: REDIS_PORT },
    concurrency: 1,
  }
);

console.log(`Worker listening on Redis ${REDIS_HOST}:${REDIS_PORT}`);

// ── Graceful shutdown ──
async function shutdown() {
  console.log("Worker shutting down...");
  await worker.close();
  redis.disconnect();
  process.exit(0);
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

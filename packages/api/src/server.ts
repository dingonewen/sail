import Fastify from "fastify";
import { timingSafeEqual } from "node:crypto";
import fastifyStatic from "@fastify/static";
import fastifySwagger from "@fastify/swagger";
import fastifySwaggerUi from "@fastify/swagger-ui";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import pkg from "../package.json" with { type: "json" };
import { JobQueue } from "./queue.js";
import { chatRoutes } from "./routes/chat.js";

const __dirname = dirname(fileURLToPath(import.meta.url));

const PORT = parseInt(process.env.SAIL_API_PORT || "3000", 10);
const HOST = process.env.SAIL_API_HOST || "127.0.0.1";

export async function buildServer(queue = new JobQueue()) {
  const token = process.env.SAIL_API_TOKEN?.trim();
  if (!token) throw new Error("Set SAIL_API_TOKEN before starting the API");
  const expected = Buffer.from("Basic " + Buffer.from(`sail:${token}`).toString("base64"));
  const app = Fastify({ logger: true });
  app.addHook("onRequest", async (req, reply) => {
    const supplied = Buffer.from(req.headers.authorization ?? "");
    if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
      return reply.header("WWW-Authenticate", 'Basic realm="Sail"')
        .code(401).send({ error: "Authentication required" });
    }
  });
  app.addHook("onClose", () => queue.close());

  // ── Swagger / OpenAPI — http://localhost:3000/docs ──
  await app.register(fastifySwagger, {
    openapi: {
      info: {
        title: "Sail API",
        description: "Async job queue wrapping the Sail coding agent",
        version: pkg.version,
      },
    },
  });
  await app.register(fastifySwaggerUi, {
    routePrefix: "/docs",
  });

  await app.register(chatRoutes(queue));

  // ── Static test pages — open http://localhost:3000/test/vanilla ──
  // Serves packages/api/test/ so you don't need to find the files on disk.
  await app.register(fastifyStatic, {
    root: resolve(__dirname, "..", "test"),
    prefix: "/test/",
  });

  // ── Root — links to test pages ──
  app.get("/", async (_req, reply) => {
    reply.type("text/html").send(`<!DOCTYPE html>
<html lang="en">
<head><meta charset="UTF-8"><title>Sail API</title>
<style>
  body { font-family: system-ui; max-width: 600px; margin: 60px auto; padding: 20px; background: #1e1e2e; color: #cdd6f4; }
  h1 { color: #cba6f7; } code { background: #313244; padding: 2px 6px; border-radius: 3px; }
  a { color: #89b4fa; }
</style></head>
<body>
  <h1>Sail API</h1>
  <p>Endpoints:</p>
  <ul>
    <li><code>POST /chat</code> — submit a message</li>
    <li><code>GET /chat/:taskId</code> — poll for result</li>
    <li><code>GET /health</code> — health check</li>
  </ul>
  <p><a href="/docs">→ Swagger UI</a></p>
  <p><a href="/test/test-vanilla.html">→ Vanilla JS test page</a></p>
  <p><a href="/test/test-react.html">→ React test page</a></p>
</body></html>`);
  });

  // ── Health check ──
  app.get("/health", async () => ({
    status: "ok",
    pendingJobs: await queue.pendingCount(),
  }));

  return app;
}

// ── Start ──
// Only start listening when this file is run directly (not imported for testing).
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const app = await buildServer();
  await app.listen({ port: PORT, host: HOST });
}

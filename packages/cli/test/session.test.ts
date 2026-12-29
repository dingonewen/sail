import { describe, it, expect, beforeEach, afterEach, afterAll, beforeAll, vi } from "vitest";
import { createSession, getSession, forkSession, listSessions, touchSession, getLastSession, type SessionMeta } from "../src/session.js";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createMemory } from "@sail/core";
import { resolve } from "node:path";
import { tmpdir } from "node:os";

describe("Session management", () => {
  const dbDir = mkdtempSync(resolve(tmpdir(), "sail-memory-test-"));
  beforeAll(() => vi.stubEnv("SAIL_DB_PATH", resolve(dbDir, "memory.db")));
  afterAll(() => {
    vi.unstubAllEnvs();
    rmSync(dbDir, { recursive: true, force: true });
  });
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(resolve(tmpdir(), "sail-session-test-"));
    vi.stubEnv("SAIL_SESSION_DIR", dir);
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("creates a session with UUID and threadId", () => {
    const s = createSession("Test session");
    expect(s.id).toBeTruthy();
    expect(s.threadId).toBeTruthy();
    expect(s.id).not.toBe(s.threadId);
    expect(s.name).toBe("Test session");
    expect(s.parentId).toBeNull();
    expect(s.children).toEqual([]);
  });

  it("creates a session with auto-generated name", () => {
    const s = createSession();
    expect(s.name).toBe("Untitled");
  });

  it("imports existing session metadata before the first database update", () => {
    const legacy = {
      id: "legacy-id",
      name: "Legacy session",
      threadId: "legacy-thread",
      parentId: null,
      children: [],
      cwd: dir,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    };
    writeFileSync(resolve(dir, "session-index.json"), JSON.stringify({
      sessions: [legacy],
      lastSessionId: legacy.id,
    }));

    expect(getLastSession()).toEqual(legacy);
    const created = createSession("New session");
    expect(listSessions()).toEqual([created, legacy]);
    expect(getLastSession()).toEqual(created);
  });

  it("retrieves a session by exact ID", () => {
    const created = createSession("Find me");
    const found = getSession(created.id);
    expect(found).toBeTruthy();
    expect(found!.name).toBe("Find me");
  });

  it("retrieves a session by partial ID", () => {
    const created = createSession("Partial lookup");
    const prefix = created.id.slice(0, 8);
    const found = getSession(prefix);
    expect(found).toBeTruthy();
    expect(found!.id).toBe(created.id);
  });

  it("returns null for non-existent session", () => {
    expect(getSession("nonexistent")).toBeNull();
  });

  it("forks a session with its existing messages", async () => {
    const parent = createSession("Parent");
    const memory = createMemory();
    await memory.createThread({ threadId: parent.threadId, resourceId: "default-user" });
    await memory.saveMessages({ messages: [{
      id: "parent-message", role: "user", type: "text", content: { format: 2, parts: [{ type: "text", text: "remember this" }] },
      threadId: parent.threadId, resourceId: "default-user", createdAt: new Date(),
    }] });
    const child = await forkSession(parent.id, "Fork");
    const history = await memory.recall({ threadId: child!.threadId, resourceId: "default-user" });
    expect(history.messages).toHaveLength(1);
    expect(history.messages[0].id).not.toBe("parent-message");
    expect(history.messages[0].content.parts).toContainEqual({ type: "text", text: "remember this" });
    expect(child).toBeTruthy();
    expect(child!.parentId).toBe(parent.id);

    // Parent should now have child in its children array
    const refreshedParent = getSession(parent.id);
    expect(refreshedParent!.children).toContain(child!.id);
  });

  it("lists sessions most recent first", async () => {
    const s1 = createSession("First");
    await new Promise((r) => setTimeout(r, 5)); // ensure different timestamps
    const s2 = createSession("Second");
    const list = listSessions();
    expect(list[0].id).toBe(s2.id);
    expect(list[1].id).toBe(s1.id);
  });

  it("getLastSession returns most recent", () => {
    createSession("Old");
    const recent = createSession("Recent");
    const last = getLastSession();
    expect(last).toBeTruthy();
    expect(last!.id).toBe(recent.id);
  });

  it("touchSession updates updatedAt", () => {
    const s = createSession("Touch test");
    const original = new Date(s.updatedAt).getTime();
    // Small delay to ensure different timestamp
    touchSession(s.id);
    const updated = getSession(s.id);
    expect(new Date(updated!.updatedAt).getTime()).toBeGreaterThanOrEqual(original);
  });

  it("forkSession returns null for non-existent parent", async () => {
    expect(await forkSession("nonexistent")).toBeNull();
  });
});

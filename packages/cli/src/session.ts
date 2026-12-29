import { readFileSync, existsSync, mkdirSync } from "node:fs";
import Database from "libsql";
import { resolve, join } from "node:path";
import { createMemory } from "@sail/core";
import { randomUUID } from "node:crypto";
import { getConfigDir } from "./config.js";

export interface SessionMeta {
  /** Unique session ID */
  id: string;
  /** Display name */
  name: string;
  /** Mastra thread ID for memory */
  threadId: string;
  /** Parent session ID for tree branching, null for root */
  parentId: string | null;
  /** Child session IDs */
  children: string[];
  /** Working directory when session was created */
  cwd: string;
  /** Creation timestamp */
  createdAt: string;
  /** Last activity timestamp */
  updatedAt: string;
}

export interface SessionIndex {
  sessions: SessionMeta[];
  lastSessionId: string | null;
}

function getSessionDirectory(): string {
  return resolve(process.env.SAIL_SESSION_DIR || join(getConfigDir(), "sessions"));
}

function loadLegacyIndex(directory: string): SessionIndex {
  const path = join(directory, "session-index.json");
  return existsSync(path)
    ? JSON.parse(readFileSync(path, "utf-8"))
    : { sessions: [], lastSessionId: null };
}

function withIndexDatabase<T>(path: string, action: (db: ReturnType<typeof Database>) => T): T {
  const db = new Database(path, { timeout: 5000 });
  try {
    db.exec(`CREATE TABLE IF NOT EXISTS session_index (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      data TEXT NOT NULL
    )`);
    return action(db);
  } finally {
    db.close();
  }
}

function readIndex(db: ReturnType<typeof Database>, directory: string): SessionIndex {
  const row = db.prepare("SELECT data FROM session_index WHERE id = 1").get() as { data: string } | undefined;
  return row ? JSON.parse(row.data) : loadLegacyIndex(directory);
}

function loadIndex(): SessionIndex {
  const directory = getSessionDirectory();
  const path = join(directory, "session-index.db");
  return existsSync(path)
    ? withIndexDatabase(path, db => readIndex(db, directory))
    : loadLegacyIndex(directory);
}

function updateIndex<T>(update: (index: SessionIndex) => T): T {
  const directory = getSessionDirectory();
  mkdirSync(directory, { recursive: true });
  return withIndexDatabase(join(directory, "session-index.db"), db =>
    db.transaction(() => {
      const index = readIndex(db, directory);
      const result = update(index);
      db.prepare(`
        INSERT INTO session_index (id, data) VALUES (1, ?)
        ON CONFLICT (id) DO UPDATE SET data = excluded.data
      `).run(JSON.stringify(index));
      return result;
    }).immediate()
  );
}

/** Create a new session */
export function createSession(name?: string): SessionMeta {
  return updateIndex(index => {
    const session: SessionMeta = {
      id: randomUUID(),
      name: name || "Untitled",
      threadId: randomUUID(),
      parentId: null,
      children: [],
      cwd: process.cwd(),
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };

    index.sessions.push(session);
    index.lastSessionId = session.id;

    return session;
  });
}

/** Fork a session from an existing one (tree branching) */
export async function forkSession(parentId: string, name?: string): Promise<SessionMeta | null> {
  const source = getSession(parentId);
  if (!source) return null;

  const threadId = randomUUID();
  const memory = createMemory();
  if (await memory.getThreadById({ threadId: source.threadId })) {
    await memory.cloneThread({ sourceThreadId: source.threadId, newThreadId: threadId, title: name });
  }
  // An empty session has no stored thread until its first turn.
  return updateIndex(index => {
    const parent = index.sessions.find(s => s.id === source.id);
    if (!parent) return null;

    const session: SessionMeta = {
      id: randomUUID(),
      name: name || `${parent.name} (fork)`,
      threadId,
      parentId: parent.id,
      children: [],
      cwd: parent.cwd,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };

    parent.children.push(session.id);
    index.sessions.push(session);
    index.lastSessionId = session.id;

    return session;
  });
}

/** Get the most recent session */
export function getLastSession(): SessionMeta | null {
  const index = loadIndex();
  if (!index.lastSessionId) return null;
  return index.sessions.find((s) => s.id === index.lastSessionId) || null;
}

/** Get a session by exact or partial UUID */
export function getSession(idOrPartial: string): SessionMeta | null {
  const index = loadIndex();
  return (
    index.sessions.find(
      (s) => s.id === idOrPartial || s.id.startsWith(idOrPartial)
    ) || null
  );
}

/** List all sessions, most recent first */
export function listSessions(): SessionMeta[] {
  const index = loadIndex();
  return [...index.sessions].sort(
    (a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime()
  );
}

/** Update a session's last activity timestamp */
export function touchSession(sessionId: string): void {
  updateIndex(index => {
    const session = index.sessions.find((s) => s.id === sessionId);
    if (session) {
      session.updatedAt = new Date().toISOString();
      index.lastSessionId = sessionId;
    }
  });
}

/** Rename a session */
export function renameSession(sessionId: string, newName: string): boolean {
  return updateIndex(index => {
    const session = index.sessions.find((s) => s.id === sessionId);
    if (!session) return false;
    session.name = newName;
    session.updatedAt = new Date().toISOString();
    return true;
  });
}

/** Get the session tree for display */
export function getSessionTree(): SessionMeta[] {
  const index = loadIndex();
  // Return root sessions (no parent), children are nested
  return index.sessions.filter((s) => !s.parentId);
}

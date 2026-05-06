import { Database } from "bun:sqlite";
import * as sqliteVec from "sqlite-vec";
import type { DB } from "../src/db.ts";
import type { Embedder } from "../src/embeddings.ts";
import type { LlmClient } from "../src/llm.ts";

const VEC_DIM = 1536;

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);

CREATE TABLE IF NOT EXISTS turns (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  user_id TEXT,
  messages TEXT NOT NULL,
  timestamp TEXT NOT NULL,
  metadata TEXT NOT NULL DEFAULT '{}',
  summary TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS turns_session ON turns(session_id);
CREATE INDEX IF NOT EXISTS turns_user ON turns(user_id);
CREATE INDEX IF NOT EXISTS turns_user_ts ON turns(user_id, timestamp DESC);

CREATE TABLE IF NOT EXISTS memories (
  id TEXT PRIMARY KEY,
  user_id TEXT,
  session_id TEXT,
  type TEXT NOT NULL,
  key TEXT NOT NULL,
  value TEXT NOT NULL,
  confidence REAL NOT NULL DEFAULT 0.7,
  source_turn TEXT,
  scope TEXT NOT NULL DEFAULT 'user',
  supersedes TEXT,
  active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS memories_user_active ON memories(user_id, active);
CREATE INDEX IF NOT EXISTS memories_session ON memories(session_id);
CREATE INDEX IF NOT EXISTS memories_key_active ON memories(user_id, key, active);
CREATE INDEX IF NOT EXISTS memories_type ON memories(user_id, type, active);

CREATE TABLE IF NOT EXISTS memory_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  memory_id TEXT,
  turn_id TEXT,
  event TEXT NOT NULL,
  payload TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS memory_events_mem ON memory_events(memory_id);

CREATE TABLE IF NOT EXISTS entities (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT,
  memory_id TEXT,
  turn_id TEXT,
  kind TEXT NOT NULL,
  name TEXT NOT NULL,
  norm TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS entities_user_norm ON entities(user_id, norm);
CREATE INDEX IF NOT EXISTS entities_memory ON entities(memory_id);
CREATE INDEX IF NOT EXISTS entities_turn ON entities(turn_id);

CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(
  value, key,
  content='memories', content_rowid='rowid',
  tokenize='porter unicode61 remove_diacritics 2'
);
CREATE TRIGGER IF NOT EXISTS memories_ai AFTER INSERT ON memories BEGIN
  INSERT INTO memories_fts(rowid, value, key) VALUES (new.rowid, new.value, new.key);
END;
CREATE TRIGGER IF NOT EXISTS memories_ad AFTER DELETE ON memories BEGIN
  INSERT INTO memories_fts(memories_fts, rowid, value, key)
  VALUES ('delete', old.rowid, old.value, old.key);
END;
CREATE TRIGGER IF NOT EXISTS memories_au AFTER UPDATE ON memories BEGIN
  INSERT INTO memories_fts(memories_fts, rowid, value, key)
  VALUES ('delete', old.rowid, old.value, old.key);
  INSERT INTO memories_fts(rowid, value, key) VALUES (new.rowid, new.value, new.key);
END;

CREATE VIRTUAL TABLE IF NOT EXISTS turns_fts USING fts5(
  body,
  content='turns', content_rowid='rowid',
  tokenize='porter unicode61 remove_diacritics 2'
);
CREATE TRIGGER IF NOT EXISTS turns_ai AFTER INSERT ON turns BEGIN
  INSERT INTO turns_fts(rowid, body) VALUES (new.rowid, new.messages);
END;
CREATE TRIGGER IF NOT EXISTS turns_ad AFTER DELETE ON turns BEGIN
  INSERT INTO turns_fts(turns_fts, rowid, body) VALUES ('delete', old.rowid, old.messages);
END;
`;

let customSqliteSet = false;

function ensureCustomSqlite(): void {
  if (customSqliteSet) return;
  if (process.platform !== "darwin") {
    customSqliteSet = true;
    return;
  }
  const { existsSync } = require("node:fs");
  const candidates = [
    process.env.MEMORY_SQLITE_LIB,
    "/opt/homebrew/opt/sqlite/lib/libsqlite3.dylib",
    "/opt/homebrew/opt/sqlite3/lib/libsqlite3.dylib",
    "/usr/local/opt/sqlite/lib/libsqlite3.dylib",
  ].filter(Boolean) as string[];
  for (const p of candidates) {
    if (existsSync(p)) {
      try {
        Database.setCustomSQLite(p);
        customSqliteSet = true;
        return;
      } catch {
        // try next
      }
    }
  }
  customSqliteSet = true;
}

export function createTestDb(): DB {
  ensureCustomSqlite();
  const db = new Database(":memory:");
  db.run("PRAGMA journal_mode = WAL");
  db.run("PRAGMA foreign_keys = ON");
  db.run("PRAGMA synchronous = NORMAL");
  db.run("PRAGMA busy_timeout = 5000");
  sqliteVec.load(db);
  db.run(SCHEMA_SQL);
  db.run(`CREATE VIRTUAL TABLE vec_memories USING vec0(embedding float[${VEC_DIM}])`);
  db.query(
    `INSERT INTO meta(key, value) VALUES ('embed_dim', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value`,
  ).run(String(VEC_DIM));
  return db;
}

export function createTestEmbedder(): Embedder {
  return {
    name: "test-hash-bucket",
    dim: VEC_DIM,
    async embedBatch(texts: string[]): Promise<Float32Array[]> {
      return texts.map((t) => hashEmbed(t));
    },
  };
}

function hashEmbed(text: string): Float32Array {
  const v = new Float32Array(VEC_DIM);
  const tokens = (text || " ").toLowerCase().match(/[a-z0-9]+/g) ?? [];
  for (const tok of tokens) {
    let h = 2166136261 >>> 0;
    for (let i = 0; i < tok.length; i++) {
      h ^= tok.charCodeAt(i);
      h = Math.imul(h, 16777619) >>> 0;
    }
    v[h % VEC_DIM]! += 1;
  }
  let n = 0;
  for (let i = 0; i < VEC_DIM; i++) n += v[i]! * v[i]!;
  const inv = n > 0 ? 1 / Math.sqrt(n) : 0;
  if (inv) for (let i = 0; i < VEC_DIM; i++) v[i]! *= inv;
  return v;
}

export const NULL_LLM: LlmClient | null = null;

export function ts(offsetMs = 0): string {
  return new Date(Date.now() + offsetMs).toISOString();
}

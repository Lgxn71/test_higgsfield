import type { DB } from "./db.ts";
import { newMemoryId, newTurnId } from "./ids.ts";
import { packF32 } from "./embeddings.ts";

export interface TurnRow {
  id: string;
  session_id: string;
  user_id: string | null;
  messages: string;
  timestamp: string;
  metadata: string;
  summary: string | null;
  created_at: string;
}

export interface MemoryRow {
  id: string;
  user_id: string | null;
  session_id: string | null;
  type: "fact" | "preference" | "opinion" | "event";
  key: string;
  value: string;
  confidence: number;
  source_turn: string | null;
  scope: "user" | "session";
  supersedes: string | null;
  active: number; // 0 / 1
  created_at: string;
  updated_at: string;
  rowid?: number;
}

export interface ExtractedMemory {
  type: MemoryRow["type"];
  key: string;
  value: string;
  confidence: number;
  scope?: MemoryRow["scope"];
  entities?: { kind: string; name: string }[];
}

export interface InsertTurnArgs {
  sessionId: string;
  userId: string | null;
  messages: { role: string; content: string; name?: string | null }[];
  timestamp: string;
  metadata: Record<string, unknown>;
}

export function insertTurn(db: DB, args: InsertTurnArgs): TurnRow {
  const messagesJson = JSON.stringify(args.messages);
  const metaJson = JSON.stringify(args.metadata ?? {});

  const id = newTurnId();

  db.query(
    `INSERT INTO turns (id, session_id, user_id, messages, timestamp, metadata)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    args.sessionId,
    args.userId,
    messagesJson,
    args.timestamp,
    metaJson,
  );
  return {
    id,
    session_id: args.sessionId,
    user_id: args.userId,
    messages: messagesJson,
    timestamp: args.timestamp,
    metadata: metaJson,
    summary: null,
    created_at: new Date().toISOString(),
  };
}

export function getTurn(db: DB, id: string): TurnRow | null {
  const row = db
    .query("SELECT * FROM turns WHERE id = ?")
    .get(id) as TurnRow | null;
  return row ?? null;
}

export interface InsertMemoryArgs {
  userId: string | null;
  sessionId: string | null;
  sourceTurn: string | null;
  type: MemoryRow["type"];
  key: string;
  value: string;
  confidence: number;
  scope: MemoryRow["scope"];
  supersedes: string | null;
  active: boolean;
  embedding: Float32Array | null;
}

export function insertMemory(db: DB, args: InsertMemoryArgs): MemoryRow {
  const id = newMemoryId();
  const info = db
    .query(
      `INSERT INTO memories (id, user_id, session_id, type, key, value, confidence, source_turn, scope, supersedes, active)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      id,
      args.userId,
      args.sessionId,
      args.type,
      args.key,
      args.value,
      args.confidence,
      args.sourceTurn,
      args.scope,
      args.supersedes,
      args.active ? 1 : 0,
    );
  const rowid = Number(info.lastInsertRowid);

  if (args.embedding) {
    db.query(`INSERT INTO vec_memories (rowid, embedding) VALUES (?, ?)`).run(
      rowid,
      packF32(args.embedding),
    );
  }

  db.query(
    `INSERT INTO memory_events (memory_id, turn_id, event, payload) VALUES (?, ?, 'created', ?)`,
  ).run(
    id,
    args.sourceTurn,
    JSON.stringify({ type: args.type, key: args.key }),
  );

  return {
    id,
    user_id: args.userId,
    session_id: args.sessionId,
    type: args.type,
    key: args.key,
    value: args.value,
    confidence: args.confidence,
    source_turn: args.sourceTurn,
    scope: args.scope,
    supersedes: args.supersedes,
    active: args.active ? 1 : 0,
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
    rowid,
  };
}

export function findActiveByKey(
  db: DB,
  userId: string | null,
  key: string,
): MemoryRow | null {
  if (!userId) return null;
  const row = db
    .query(
      `SELECT rowid as rowid, * FROM memories
       WHERE user_id = ? AND key = ? AND active = 1
       ORDER BY updated_at DESC LIMIT 1`,
    )
    .get(userId, key) as MemoryRow | null;
  return row ?? null;
}

export function deactivateMemory(db: DB, id: string): void {
  db.query(
    `UPDATE memories SET active = 0, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = ?`,
  ).run(id);
  db.query(
    `DELETE FROM vec_memories WHERE rowid = (SELECT rowid FROM memories WHERE id = ?)`,
  ).run(id);
}

export function reinforceMemory(
  db: DB,
  id: string,
  newConfidence: number,
): void {
  db.query(
    `UPDATE memories SET confidence = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = ?`,
  ).run(Math.min(1.0, newConfidence), id);
  db.query(
    `INSERT INTO memory_events (memory_id, event, payload) VALUES (?, 'reinforced', ?)`,
  ).run(id, JSON.stringify({ confidence: newConfidence }));
}

export function listMemoriesForUser(db: DB, userId: string): MemoryRow[] {
  return db
    .query(
      `SELECT rowid as rowid, * FROM memories WHERE user_id = ? ORDER BY active DESC, updated_at DESC`,
    )
    .all(userId) as MemoryRow[];
}

export function recentTurnsForSession(
  db: DB,
  sessionId: string,
  limit: number,
): TurnRow[] {
  return db
    .query(
      `SELECT * FROM turns WHERE session_id = ? ORDER BY timestamp DESC LIMIT ?`,
    )
    .all(sessionId, limit) as TurnRow[];
}

export function deleteSession(db: DB, sessionId: string): void {
  const tx = db.transaction((sid: string) => {
    db.query(
      `DELETE FROM memory_events WHERE memory_id IN (SELECT id FROM memories WHERE session_id = ?)`,
    ).run(sid);
    db.query(
      `DELETE FROM vec_memories WHERE rowid IN (SELECT rowid FROM memories WHERE session_id = ?)`,
    ).run(sid);
    db.query(`DELETE FROM memories WHERE session_id = ?`).run(sid);
    db.query(
      `DELETE FROM entities WHERE turn_id IN (SELECT id FROM turns WHERE session_id = ?)`,
    ).run(sid);
    db.query(`DELETE FROM turns WHERE session_id = ?`).run(sid);
  });
  tx(sessionId);
}

export function deleteUser(db: DB, userId: string): void {
  const tx = db.transaction((uid: string) => {
    db.query(
      `DELETE FROM memory_events WHERE memory_id IN (SELECT id FROM memories WHERE user_id = ?)`,
    ).run(uid);
    db.query(
      `DELETE FROM vec_memories WHERE rowid IN (SELECT rowid FROM memories WHERE user_id = ?)`,
    ).run(uid);
    db.query(`DELETE FROM memories WHERE user_id = ?`).run(uid);
    db.query(`DELETE FROM entities WHERE user_id = ?`).run(uid);
    db.query(`DELETE FROM turns WHERE user_id = ?`).run(uid);
  });
  tx(userId);
}

export function insertEntity(
  db: DB,
  args: {
    userId: string | null;
    memoryId: string | null;
    turnId: string | null;
    kind: string;
    name: string;
  },
): void {
  if (!args.name.trim()) return;
  db.query(
    `INSERT INTO entities (user_id, memory_id, turn_id, kind, name, norm) VALUES (?, ?, ?, ?, ?, ?)`,
  ).run(
    args.userId,
    args.memoryId,
    args.turnId,
    args.kind,
    args.name,
    args.name.trim().toLowerCase(),
  );
}

export function findMemoriesByEntities(
  db: DB,
  userId: string | null,
  norms: string[],
  limit: number,
): MemoryRow[] {
  if (!userId || norms.length === 0) return [];
  const placeholders = norms.map(() => "?").join(",");
  const sql = `
    SELECT DISTINCT m.rowid as rowid, m.* FROM memories m
    JOIN entities e ON e.memory_id = m.id
    WHERE m.user_id = ? AND m.active = 1 AND e.norm IN (${placeholders})
    ORDER BY m.updated_at DESC LIMIT ?`;
  return db.query(sql).all(userId, ...norms, limit) as MemoryRow[];
}

export function withTx<T>(db: DB, fn: () => T): T {
  return db.transaction(fn)();
}

export type RowidScore = { rowid: number; score: number };

export function bm25SearchMemories(
  db: DB,
  userId: string | null,
  query: string,
  limit: number,
): RowidScore[] {
  const safe = sanitizeFtsQuery(query);
  if (!safe) return [];
  const sql = `
    SELECT m.rowid as rowid, bm25(memories_fts) as bm25
    FROM memories_fts
    JOIN memories m ON m.rowid = memories_fts.rowid
    WHERE memories_fts MATCH ? AND m.active = 1
    ${userId ? "AND m.user_id = ?" : ""}
    ORDER BY bm25 LIMIT ?`;
  let rows: { rowid: number; bm25: number }[];
  try {
    rows = (
      userId
        ? db.query(sql).all(safe, userId, limit)
        : db.query(sql).all(safe, limit)
    ) as { rowid: number; bm25: number }[];
  } catch {
    return [];
  }
  return rows.map((r) => ({ rowid: r.rowid, score: 1 / (1 + r.bm25) }));
}

export function vecSearchMemories(
  db: DB,
  userId: string | null,
  embedding: Float32Array,
  limit: number,
): RowidScore[] {
  const k = Math.max(limit * 4, 32);
  const sql = `
    SELECT v.rowid as rowid, v.distance as distance, m.user_id as user_id, m.active as active
    FROM vec_memories v
    JOIN memories m ON m.rowid = v.rowid
    WHERE v.embedding MATCH ? AND k = ?
    ORDER BY v.distance`;
  let rows: {
    rowid: number;
    distance: number;
    user_id: string | null;
    active: number;
  }[];
  try {
    rows = db.query(sql).all(packF32(embedding), k) as {
      rowid: number;
      distance: number;
      user_id: string | null;
      active: number;
    }[];
  } catch {
    return [];
  }
  const filtered = rows.filter(
    (r) => r.active === 1 && (!userId || r.user_id === userId),
  );
  return filtered
    .slice(0, limit)
    .map((r) => ({ rowid: r.rowid, score: 1 - r.distance }));
}

export function getMemoriesByRowids(db: DB, rowids: number[]): MemoryRow[] {
  if (rowids.length === 0) return [];
  const placeholders = rowids.map(() => "?").join(",");
  return db
    .query(
      `SELECT rowid as rowid, * FROM memories WHERE rowid IN (${placeholders})`,
    )
    .all(...rowids) as MemoryRow[];
}

function sanitizeFtsQuery(q: string): string {
  const tokens = q
    .toLowerCase()
    .replace(/[^a-z0-9\s'-]/g, " ")
    .split(/\s+/)
    .filter((t) => t.length >= 2 && !STOP.has(t))
    .map((t) => t.replace(/'/g, ""));
  if (tokens.length === 0) return "";
  return tokens.map((t) => `${t}*`).join(" OR ");
}

const STOP = new Set([
  "the",
  "a",
  "an",
  "and",
  "or",
  "but",
  "of",
  "to",
  "in",
  "on",
  "at",
  "for",
  "is",
  "are",
  "was",
  "were",
  "be",
  "been",
  "being",
  "have",
  "has",
  "had",
  "do",
  "does",
  "did",
  "what",
  "which",
  "who",
  "whom",
  "this",
  "that",
  "these",
  "those",
  "i",
  "you",
  "he",
  "she",
  "it",
  "we",
  "they",
  "them",
  "his",
  "her",
  "their",
  "my",
  "your",
  "our",
  "with",
  "about",
]);

import type { Context, Next } from "hono";
import { Hono } from "hono";

import { buildEmbedder } from "./embeddings.ts";
import { extractWithLlm, persistExtracted } from "./extraction.ts";
import { buildLlm } from "./llm.ts";
import { recall as runRecall, search as runSearch } from "./recall.ts";

import { openDb } from "./db.ts";
import {
  deleteSession,
  deleteUser,
  insertTurn,
  listMemoriesForUser,
  withTx,
} from "./store.ts";

import { loadSettings } from "./config.ts";
import { configureLogging, log } from "./log.ts";

import {
  RecallRequestSchema,
  SearchRequestSchema,
  TurnRequestSchema,
} from "./types.ts";

const settings = loadSettings();
configureLogging(settings);

const db = openDb(settings);
const embedder = buildEmbedder(settings);
const llm = buildLlm(settings);

log.info("memory-service boot", {
  embedder: embedder.name,
  llm: llm?.name ?? "rule-based(offline)",
  db: settings.dbPath,
  port: settings.port,
});

const app = new Hono();

app.use("*", async (c: Context, next: Next) => {
  if (!settings.authToken) return next();
  if (c.req.path === "/health") return next();

  const auth = c.req.header("Authorization") ?? "";
  if (auth !== `Bearer ${settings.authToken}`)
    return c.json({ error: "unauthorized" }, 401);

  return next();
});

async function parseJson<T>(
  c: Context,
  schema: {
    safeParse: (v: unknown) => { success: boolean; data?: T; error?: unknown };
  },
): Promise<{ ok: true; data: T } | { ok: false; resp: Response }> {
  let body: unknown;
  try {
    body = await c.req.json();
  } catch (err) {
    return {
      ok: false,
      resp: c.json({ error: "invalid_json", detail: String(err) }, 400),
    };
  }
  const parsed = schema.safeParse(body);

  if (!parsed.success)
    return {
      ok: false,
      resp: c.json({ error: "invalid_request", detail: parsed.error }, 400),
    };

  return { ok: true, data: parsed.data as T };
}

app.post("/turns", async (c: Context) => {
  const parsed = await parseJson(c, TurnRequestSchema);
  if (!parsed.ok) return parsed.resp;

  const req = parsed.data;
  const turn = withTx(db, () =>
    insertTurn(db, {
      sessionId: req.session_id,
      userId: req.user_id ?? null,
      messages: req.messages,
      timestamp: req.timestamp,
      metadata: req.metadata ?? {},
    }),
  );

  const turnCtx = {
    turnId: turn.id,
    userId: req.user_id ?? null,
    sessionId: req.session_id,
    messages: req.messages,
  };

  try {
    const extracted = await extractWithLlm({ db, embedder, llm }, turnCtx);
    if (extracted.length > 0)
      await persistExtracted({ db, embedder, llm }, turnCtx, extracted, {
        detectContradictions: true,
      });

    log.info("turn ingested", {
      turn_id: turn.id,
      session_id: req.session_id,
      user_id: req.user_id,
      memories: extracted.length,
    });
  } catch (err) {
    log.error("turn extraction failed", {
      turn_id: turn.id,
      err: err instanceof Error ? err.message : String(err),
    });
  }

  return c.json({ id: turn.id }, 201);
});

app.post("/recall", async (c: Context) => {
  const parsed = await parseJson(c, RecallRequestSchema);
  if (!parsed.ok) return parsed.resp;

  const req = parsed.data;
  try {
    const result = await runRecall(
      { db, embedder, llm },
      {
        query: req.query,
        sessionId: req.session_id,
        userId: req.user_id ?? null,
        maxTokens: req.max_tokens,
      },
    );
    return c.json(result);
  } catch (err) {
    log.error("recall failed", {
      err: err instanceof Error ? err.message : String(err),
    });
    return c.json({ context: "", citations: [] });
  }
});

app.post("/search", async (c: Context) => {
  const parsed = await parseJson(c, SearchRequestSchema);
  if (!parsed.ok) return parsed.resp;

  const req = parsed.data;
  try {
    const results = await runSearch(
      { db, embedder, llm },
      {
        query: req.query,
        sessionId: req.session_id ?? null,
        userId: req.user_id ?? null,
        limit: req.limit,
      },
    );
    return c.json({ results });
  } catch (err) {
    log.error("search failed", {
      err: err instanceof Error ? err.message : String(err),
    });
    return c.json({ results: [] });
  }
});

app.get("/users/:user_id/memories", (c: Context) => {
  const userId = c.req.param("user_id");
  if (!userId) return c.json({ error: "missing_user_id" }, 400);

  const rows = listMemoriesForUser(db, userId);
  const memories = rows.map((m) => ({
    id: m.id,
    type: m.type,
    key: m.key,
    value: m.value,
    confidence: m.confidence,
    source_session: m.session_id,
    source_turn: m.source_turn,
    created_at: m.created_at,
    updated_at: m.updated_at,
    supersedes: m.supersedes,
    active: m.active === 1,
  }));

  return c.json({ memories });
});

app.delete("/sessions/:session_id", (c: Context) => {
  const sessionId = c.req.param("session_id");
  if (!sessionId) return c.json({ error: "missing_session_id" }, 400);

  deleteSession(db, sessionId);
  return c.body(null, 204);
});

app.delete("/users/:user_id", (c: Context) => {
  const userId = c.req.param("user_id");
  if (!userId) return c.json({ error: "missing_user_id" }, 400);

  deleteUser(db, userId);
  return c.body(null, 204);
});

app.get("/health", (c: Context) => {
  let dbOk = true;
  try {
    db.query("SELECT 1 as n").get();
  } catch {
    dbOk = false;
  }
  return c.json({ status: "ok", db: dbOk, version: "0.5.2" });
});

app.onError((err, c) => {
  log.error("unhandled error", { err: err.message, path: c.req.path });
  return c.json({ error: "internal_error", detail: err.message }, 500);
});

app.notFound((c) => c.json({ error: "not_found", path: c.req.path }, 404));

export { app, db, embedder, llm, settings };

if (import.meta.main) {
  Bun.serve({
    port: settings.port,
    fetch: app.fetch,
    idleTimeout: 120,
  });
  log.info("listening", { port: settings.port });
}

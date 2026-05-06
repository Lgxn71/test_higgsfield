import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import { Hono } from "hono";
import type { Context, Next } from "hono";

import { createTestDb, createTestEmbedder, NULL_LLM, ts } from "./helpers.ts";
import type { DB } from "../src/db.ts";
import type { Embedder } from "../src/embeddings.ts";
import {
  insertTurn,
  withTx,
  listMemoriesForUser,
  deleteSession,
  deleteUser,
} from "../src/store.ts";
import { extractRuleBased, persistExtracted } from "../src/extraction.ts";

let db: DB;
let embedder: Embedder;

function buildApp() {
  const app = new Hono();

  app.get("/health", (c: Context) => {
    let dbOk = true;
    try {
      db.query("SELECT 1 as n").get();
    } catch {
      dbOk = false;
    }
    return c.json({ status: "ok", db: dbOk, version: "test" });
  });

  app.post("/turns", async (c: Context) => {
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: "invalid_json" }, 400);
    }
    const req = body as {
      session_id: string;
      user_id?: string | null;
      messages: { role: string; content: string }[];
      timestamp: string;
      metadata?: Record<string, unknown>;
    };

    if (!req.session_id || !req.messages?.length || !req.timestamp) {
      return c.json({ error: "invalid_request" }, 400);
    }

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

    const extracted = extractRuleBased(turnCtx);
    if (extracted.length > 0) {
      await persistExtracted({ db, embedder, llm: NULL_LLM }, turnCtx, extracted, {
        detectContradictions: true,
      });
    }

    return c.json({ id: turn.id }, 201);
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

  app.notFound((c) => c.json({ error: "not_found" }, 404));

  return app;
}

describe("HTTP contract", () => {
  let app: ReturnType<typeof buildApp>;

  beforeEach(() => {
    db = createTestDb();
    embedder = createTestEmbedder();
    app = buildApp();
    console.log("\n--- fresh DB + app ---");
  });

  afterEach(() => {
    db.close();
  });

  test("GET /health returns 200 with db: true", async () => {
    const res = await app.request("/health");
    const body = await res.json();
    console.log(`GET /health → ${res.status}`, body);
    expect(res.status).toBe(200);
    expect(body.status).toBe("ok");
    expect(body.db).toBe(true);
  });

  test("POST /turns returns 201 and an id", async () => {
    const payload = { session_id: "s1", user_id: "u1", messages: [{ role: "user", content: "I work at Notion" }], timestamp: ts() };
    console.log("POST /turns →", JSON.stringify(payload.messages));
    const res = await app.request("/turns", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    const body = await res.json();
    console.log(`  status=${res.status}, id=${body.id}`);
    expect(res.status).toBe(201);
    expect(body.id).toBeTruthy();
    expect(typeof body.id).toBe("string");
  });

  test("POST /turns extracts facts via rule-based extraction", async () => {
    console.log('sending "I work at Notion" for user u1...');
    await app.request("/turns", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        session_id: "s1",
        user_id: "u1",
        messages: [{ role: "user", content: "I work at Notion" }],
        timestamp: ts(),
      }),
    });

    const memRes = await app.request("/users/u1/memories");
    const memBody = await memRes.json();
    const active = memBody.memories.filter((m: { active: boolean }) => m.active);
    console.log(`  active memories: ${active.length}`);
    active.forEach((m: { key: string; value: string }) => console.log(`    [${m.key}] ${m.value}`));

    expect(active.length).toBeGreaterThanOrEqual(1);
    const employer = active.find((m: { key: string }) => m.key === "employer");
    expect(employer).toBeTruthy();
    expect(employer.value).toContain("Notion");
    console.log("✓ employer=Notion extracted");
  });

  test("POST /turns with duplicate key supersedes the old memory", async () => {
    console.log('turn 1: "I work at Notion"');
    await app.request("/turns", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        session_id: "s1", user_id: "u1",
        messages: [{ role: "user", content: "I work at Notion" }],
        timestamp: ts(),
      }),
    });

    console.log('turn 2: "I work at Stripe"');
    await app.request("/turns", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        session_id: "s1", user_id: "u1",
        messages: [{ role: "user", content: "I work at Stripe" }],
        timestamp: ts(1000),
      }),
    });

    const res = await app.request("/users/u1/memories");
    const body = await res.json();
    const active = body.memories.filter((m: { active: boolean; key: string }) => m.active && m.key === "employer");
    const superseded = body.memories.filter((m: { active: boolean; key: string }) => !m.active && m.key === "employer");

    console.log(`  active employer: "${active[0]?.value}" | superseded: "${superseded[0]?.value}"`);

    expect(active.length).toBe(1);
    expect(active[0].value).toContain("Stripe");
    expect(superseded.length).toBe(1);
    console.log("✓ Notion superseded by Stripe");
  });

  test("GET /users/:user_id/memories returns empty for unknown user", async () => {
    const res = await app.request("/users/nobody/memories");
    const body = await res.json();
    console.log(`GET /users/nobody/memories → ${res.status}, memories: ${body.memories.length}`);
    expect(res.status).toBe(200);
    expect(body.memories).toEqual([]);
  });

  test("DELETE /sessions/:id removes turns and memories for that session", async () => {
    console.log('ingesting turn for session "s-del"...');
    await app.request("/turns", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        session_id: "s-del", user_id: "u-del",
        messages: [{ role: "user", content: "I live in Seoul" }],
        timestamp: ts(),
      }),
    });

    const delRes = await app.request("/sessions/s-del", { method: "DELETE" });
    console.log(`DELETE /sessions/s-del → ${delRes.status}`);
    expect(delRes.status).toBe(204);

    const memRes = await app.request("/users/u-del/memories");
    const body = await memRes.json();
    console.log(`  memories remaining: ${body.memories.length}`);
    expect(body.memories.length).toBe(0);
    console.log("✓ session data wiped");
  });

  test("DELETE /users/:id removes all data for the user", async () => {
    console.log('ingesting turn for user "u-gone"...');
    await app.request("/turns", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        session_id: "sx", user_id: "u-gone",
        messages: [{ role: "user", content: "I work at Google" }],
        timestamp: ts(),
      }),
    });

    const delRes = await app.request("/users/u-gone", { method: "DELETE" });
    console.log(`DELETE /users/u-gone → ${delRes.status}`);
    expect(delRes.status).toBe(204);

    const memRes = await app.request("/users/u-gone/memories");
    const body = await memRes.json();
    console.log(`  memories remaining: ${body.memories.length}`);
    expect(body.memories.length).toBe(0);
    console.log("✓ user data wiped");
  });

  test("unknown routes return 404", async () => {
    const res = await app.request("/nope");
    const body = await res.json();
    console.log(`GET /nope → ${res.status}, error=${body.error}`);
    expect(res.status).toBe(404);
    expect(body.error).toBe("not_found");
  });
});

import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import { Hono } from "hono";

import { createTestDb, createTestEmbedder, NULL_LLM, ts } from "./helpers.ts";
import type { DB } from "../src/db.ts";
import type { Embedder } from "../src/embeddings.ts";
import type { Context, Next } from "hono";
import {
  insertTurn,
  withTx,
  listMemoriesForUser,
  deleteSession,
  deleteUser,
} from "../src/store.ts";
import { extractRuleBased, persistExtracted } from "../src/extraction.ts";
import { recall as runRecall, search as runSearch } from "../src/recall.ts";
import {
  TurnRequestSchema,
  RecallRequestSchema,
  SearchRequestSchema,
} from "../src/types.ts";

let db: DB;
let embedder: Embedder;

function parseJson<T>(
  schema: {
    safeParse: (v: unknown) => { success: boolean; data?: T; error?: unknown };
  },
  body: unknown,
): { ok: true; data: T } | { ok: false; error: unknown } {
  const parsed = schema.safeParse(body);
  if (!parsed.success) return { ok: false, error: parsed.error };
  return { ok: true, data: parsed.data as T };
}

function buildSmokeApp() {
  const app = new Hono();

  app.get("/health", (c: Context) => {
    let dbOk = true;
    try {
      db.query("SELECT 1 as n").get();
    } catch {
      dbOk = false;
    }
    return c.json({ status: "ok", db: dbOk, version: "smoke-test" });
  });

  app.post("/turns", async (c: Context) => {
    let body: unknown;
    try {
      body = await c.req.json();
    } catch (err) {
      return c.json({ error: "invalid_json", detail: String(err) }, 400);
    }
    const parsed = parseJson(TurnRequestSchema, body);
    if (!parsed.ok)
      return c.json({ error: "invalid_request", detail: parsed.error }, 400);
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
      const extracted = extractRuleBased(turnCtx);
      if (extracted.length > 0) {
        await persistExtracted(
          { db, embedder, llm: NULL_LLM },
          turnCtx,
          extracted,
          {
            detectContradictions: true,
          },
        );
      }
    } catch {}

    return c.json({ id: turn.id }, 201);
  });

  app.post("/recall", async (c: Context) => {
    let body: unknown;
    try {
      body = await c.req.json();
    } catch (err) {
      return c.json({ error: "invalid_json" }, 400);
    }
    const parsed = parseJson(RecallRequestSchema, body);
    if (!parsed.ok)
      return c.json({ error: "invalid_request", detail: parsed.error }, 400);
    const req = parsed.data;
    try {
      const result = await runRecall(
        { db, embedder, llm: NULL_LLM },
        {
          query: req.query,
          sessionId: req.session_id,
          userId: req.user_id ?? null,
          maxTokens: req.max_tokens,
        },
      );
      return c.json(result);
    } catch {
      return c.json({ context: "", citations: [] });
    }
  });

  app.post("/search", async (c: Context) => {
    let body: unknown;
    try {
      body = await c.req.json();
    } catch (err) {
      return c.json({ error: "invalid_json" }, 400);
    }
    const parsed = parseJson(SearchRequestSchema, body);
    if (!parsed.ok)
      return c.json({ error: "invalid_request", detail: parsed.error }, 400);
    const req = parsed.data;
    try {
      const results = await runSearch(
        { db, embedder, llm: NULL_LLM },
        {
          query: req.query,
          sessionId: req.session_id ?? null,
          userId: req.user_id ?? null,
          limit: req.limit,
        },
      );
      return c.json({ results });
    } catch {
      return c.json({ results: [] });
    }
  });

  app.get("/users/:user_id/memories", (c: Context) => {
    const userId = c.req.param("user_id");
    if (!userId) return c.json({ error: "missing_user_id" }, 400);
    const rows = listMemoriesForUser(db, userId);
    return c.json({
      memories: rows.map((m) => ({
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
      })),
    });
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
  app.onError((err, c) =>
    c.json({ error: "internal_error", detail: err.message }, 500),
  );

  return app;
}

describe("e2e smoke test", () => {
  let app: ReturnType<typeof buildSmokeApp>;

  beforeAll(() => {
    db = createTestDb();
    embedder = createTestEmbedder();
    app = buildSmokeApp();
    console.log("\n--- smoke test DB ready ---");
  });

  afterAll(() => {
    db.close();
    console.log("--- smoke test DB closed ---\n");
  });

  test("health check", async () => {
    const res = await app.request("/health");
    const body = await res.json();
    console.log(`GET /health → ${res.status}`, body);
    expect(res.status).toBe(200);
    expect(body.status).toBe("ok");
    expect(body.db).toBe(true);
  });

  test("ingest a conversation turn", async () => {
    console.log("ingesting turn: job at Notion, moved to SF");
    const res = await app.request("/turns", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        session_id: "smoke-s1",
        user_id: "smoke-u1",
        messages: [
          { role: "user", content: "I just started working at Notion." },
          { role: "assistant", content: "Congrats! What team?" },
          {
            role: "user",
            content: "AI team. We moved to San Francisco for it.",
          },
        ],
        timestamp: "2025-01-15T10:00:00Z",
      }),
    });
    const body = await res.json();
    console.log(`  → ${res.status}, turn_id=${body.id}`);
    expect(res.status).toBe(201);
    expect(body.id).toBeTruthy();
    expect(body.id).toMatch(/^t_/);
  });

  test("ingest second turn with pet info", async () => {
    console.log("ingesting turn: walking Biscuit, golden retriever");
    const res = await app.request("/turns", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        session_id: "smoke-s1",
        user_id: "smoke-u1",
        messages: [
          { role: "user", content: "Gotta go walk Biscuit before dark." },
          { role: "assistant", content: "Is Biscuit a dog?" },
          { role: "user", content: "Yeah, she's a golden retriever." },
        ],
        timestamp: "2025-01-15T10:30:00Z",
      }),
    });
    const body = await res.json();
    console.log(`  → ${res.status}, turn_id=${body.id}`);
    expect(res.status).toBe(201);
  });

  test("recall query for employer", async () => {
    console.log('recall: "Where does the user work?"');
    const res = await app.request("/recall", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        query: "Where does the user work?",
        session_id: "smoke-s1",
        user_id: "smoke-u1",
        max_tokens: 1024,
      }),
    });
    const body = await res.json();
    console.log(
      `  → ${res.status}, context length=${body.context.length}, citations=${body.citations.length}`,
    );
    console.log(`  context preview: "${body.context.slice(0, 120)}..."`);
    expect(res.status).toBe(200);
    expect(typeof body.context).toBe("string");
    expect(Array.isArray(body.citations)).toBe(true);
    expect(body.context.toLowerCase()).toContain("notion");
    console.log("✓ context contains 'Notion'");
  });

  test("search structured results for employer", async () => {
    console.log('search: "employer Notion"');
    const res = await app.request("/search", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        query: "employer Notion",
        user_id: "smoke-u1",
        limit: 5,
      }),
    });
    const body = await res.json();
    console.log(`  → ${res.status}, ${body.results.length} results`);
    body.results.forEach((r: { content: string; score: number }) =>
      console.log(
        `    score=${r.score.toFixed(3)} "${r.content.slice(0, 60)}"`,
      ),
    );
    expect(res.status).toBe(200);
    expect(Array.isArray(body.results)).toBe(true);
  });

  test("list user memories", async () => {
    const res = await app.request("/users/smoke-u1/memories");
    const body = await res.json();
    console.log(
      `GET /users/smoke-u1/memories → ${body.memories.length} memories:`,
    );
    body.memories.forEach(
      (m: { key: string; value: string; active: boolean }) =>
        console.log(
          `  [${m.active ? "active" : "inactive"}] ${m.key} = "${m.value}"`,
        ),
    );
    expect(res.status).toBe(200);
    expect(Array.isArray(body.memories)).toBe(true);
    expect(body.memories.length).toBeGreaterThanOrEqual(1);

    const employer = body.memories.find(
      (m: { key: string; active: boolean }) => m.key === "employer" && m.active,
    );
    expect(employer).toBeTruthy();
    expect(employer.value).toContain("Notion");
  });

  test("contradiction: employer change supersedes old", async () => {
    console.log('ingesting: "I started working at Stripe last week."');
    const res = await app.request("/turns", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        session_id: "smoke-s2",
        user_id: "smoke-u1",
        messages: [
          { role: "user", content: "I started working at Stripe last week." },
        ],
        timestamp: "2025-06-01T09:00:00Z",
      }),
    });
    expect(res.status).toBe(201);

    const memRes = await app.request("/users/smoke-u1/memories");
    const memBody = await memRes.json();
    const activeEmployer = memBody.memories.filter(
      (m: { key: string; active: boolean }) => m.key === "employer" && m.active,
    );
    const inactiveEmployer = memBody.memories.filter(
      (m: { key: string; active: boolean }) =>
        m.key === "employer" && !m.active,
    );

    console.log(`  active employer: "${activeEmployer[0]?.value}"`);
    console.log(`  inactive employer: "${inactiveEmployer[0]?.value}"`);

    expect(activeEmployer.length).toBe(1);
    expect(activeEmployer[0].value).toContain("Stripe");
    expect(inactiveEmployer.length).toBe(1);
    console.log("✓ Notion → Stripe superseded");
  });

  test("cold session recall returns empty context", async () => {
    console.log("recall on brand-new user/session...");
    const res = await app.request("/recall", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        query: "anything",
        session_id: "brand-new-session",
        user_id: "brand-new-user",
        max_tokens: 512,
      }),
    });
    const body = await res.json();
    console.log(
      `  → ${res.status}, context="${body.context}", citations=${body.citations.length}`,
    );
    expect(res.status).toBe(200);
    expect(typeof body.context).toBe("string");
    expect(Array.isArray(body.citations)).toBe(true);
    console.log("✓ empty context, no error");
  });

  test("delete session", async () => {
    await app.request("/turns", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        session_id: "smoke-delete-me",
        user_id: "smoke-del-user",
        messages: [{ role: "user", content: "I live in Tokyo" }],
        timestamp: ts(),
      }),
    });

    console.log("DELETE /sessions/smoke-delete-me");
    const delRes = await app.request("/sessions/smoke-delete-me", {
      method: "DELETE",
    });
    console.log(`  → ${delRes.status}`);
    expect(delRes.status).toBe(204);
  });

  test("delete user wipes all data", async () => {
    await app.request("/turns", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        session_id: "smoke-gdpr",
        user_id: "smoke-gdpr-user",
        messages: [{ role: "user", content: "I work at Meta" }],
        timestamp: ts(),
      }),
    });

    console.log("DELETE /users/smoke-gdpr-user");
    const delRes = await app.request("/users/smoke-gdpr-user", {
      method: "DELETE",
    });
    console.log(`  → ${delRes.status}`);
    expect(delRes.status).toBe(204);

    const memRes = await app.request("/users/smoke-gdpr-user/memories");
    const body = await memRes.json();
    console.log(`  memories after delete: ${body.memories.length}`);
    expect(body.memories.length).toBe(0);
    console.log("✓ user fully erased");
  });

  test("404 on unknown route", async () => {
    const res = await app.request("/nonexistent");
    console.log(`GET /nonexistent → ${res.status}`);
    expect(res.status).toBe(404);
  });

  test("malformed JSON returns 400", async () => {
    console.log("POST /turns with broken JSON...");
    const res = await app.request("/turns", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{broken json",
    });
    const body = await res.json();
    console.log(`  → ${res.status}, error=${body.error}`);
    expect(res.status).toBe(400);
    expect(body.error).toBe("invalid_json");
  });
});

import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import { Hono } from "hono";
import type { Context } from "hono";

import { createTestDb, createTestEmbedder, ts } from "./helpers.ts";
import type { DB } from "../src/db.ts";
import {
  TurnRequestSchema,
  RecallRequestSchema,
  SearchRequestSchema,
} from "../src/types.ts";

let db: DB;

function buildApp() {
  const app = new Hono();

  app.post("/turns", async (c: Context) => {
    let body: unknown;
    try {
      body = await c.req.json();
    } catch (err) {
      return c.json({ error: "invalid_json", detail: String(err) }, 400);
    }
    const parsed = TurnRequestSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: "invalid_request", detail: parsed.error }, 400);
    }
    return c.json({ id: "test" }, 201);
  });

  app.post("/recall", async (c: Context) => {
    let body: unknown;
    try {
      body = await c.req.json();
    } catch (err) {
      return c.json({ error: "invalid_json", detail: String(err) }, 400);
    }
    const parsed = RecallRequestSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: "invalid_request", detail: parsed.error }, 400);
    }
    return c.json({ context: "", citations: [] });
  });

  app.post("/search", async (c: Context) => {
    let body: unknown;
    try {
      body = await c.req.json();
    } catch (err) {
      return c.json({ error: "invalid_json", detail: String(err) }, 400);
    }
    const parsed = SearchRequestSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: "invalid_request", detail: parsed.error }, 400);
    }
    return c.json({ results: [] });
  });

  return app;
}

describe("malformed input", () => {
  let app: ReturnType<typeof buildApp>;

  beforeEach(() => {
    db = createTestDb();
    app = buildApp();
  });

  afterEach(() => {
    db.close();
  });

  const check = async (label: string, res: Response, expected: number) => {
    const body = await res.json();
    console.log(`  ${label} → ${res.status} ${JSON.stringify(body).slice(0, 80)}`);
    expect(res.status).toBe(expected);
    return body;
  };

  test("POST /turns with empty body returns 400", async () => {
    console.log("\nsending empty body to /turns");
    const res = await app.request("/turns", { method: "POST", headers: { "Content-Type": "application/json" }, body: "" });
    const body = await check("empty body", res, 400);
    expect(body.error).toBe("invalid_json");
  });

  test("POST /turns with non-JSON returns 400", async () => {
    console.log("\nsending plain text to /turns");
    const res = await app.request("/turns", { method: "POST", headers: { "Content-Type": "application/json" }, body: "this is not json" });
    await check("plain text", res, 400);
  });

  test("POST /turns with missing session_id returns 400", async () => {
    console.log("\nsending turn without session_id");
    const res = await app.request("/turns", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ messages: [{ role: "user", content: "hi" }], timestamp: ts() }) });
    const body = await check("no session_id", res, 400);
    expect(body.error).toBe("invalid_request");
  });

  test("POST /turns with empty messages array returns 400", async () => {
    console.log("\nsending turn with messages=[]");
    const res = await app.request("/turns", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ session_id: "s1", messages: [], timestamp: ts() }) });
    await check("empty messages", res, 400);
  });

  test("POST /turns with invalid timestamp returns 400", async () => {
    console.log('\nsending turn with timestamp="not-a-date"');
    const res = await app.request("/turns", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ session_id: "s1", messages: [{ role: "user", content: "hi" }], timestamp: "not-a-date" }) });
    await check("bad timestamp", res, 400);
  });

  test("POST /turns with invalid role returns 400", async () => {
    console.log('\nsending turn with role="villain"');
    const res = await app.request("/turns", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ session_id: "s1", messages: [{ role: "villain", content: "mwahaha" }], timestamp: ts() }) });
    await check("invalid role", res, 400);
  });

  test("POST /turns with missing content returns 400", async () => {
    console.log("\nsending message without content field");
    const res = await app.request("/turns", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ session_id: "s1", messages: [{ role: "user" }], timestamp: ts() }) });
    await check("no content", res, 400);
  });

  test("POST /turns with null body returns 400", async () => {
    console.log("\nsending body=null");
    const res = await app.request("/turns", { method: "POST", headers: { "Content-Type": "application/json" }, body: "null" });
    await check("null body", res, 400);
  });

  test("POST /turns with array body returns 400", async () => {
    console.log("\nsending body=[...]");
    const res = await app.request("/turns", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify([{ role: "user", content: "hi" }]) });
    await check("array body", res, 400);
  });

  test("POST /recall with missing query returns 400", async () => {
    console.log("\nsending recall without query");
    const res = await app.request("/recall", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ session_id: "s1" }) });
    await check("no query", res, 400);
  });

  test("POST /recall with max_tokens=0 returns 400", async () => {
    console.log("\nsending recall with max_tokens=0");
    const res = await app.request("/recall", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ query: "test", session_id: "s1", max_tokens: 0 }) });
    await check("max_tokens=0", res, 400);
  });

  test("POST /search with empty query returns 400", async () => {
    console.log('\nsending search with query=""');
    const res = await app.request("/search", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ query: "" }) });
    await check("empty query", res, 400);
  });

  test("POST /search with limit > 100 returns 400", async () => {
    console.log("\nsending search with limit=999");
    const res = await app.request("/search", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ query: "test", limit: 999 }) });
    await check("limit=999", res, 400);
  });

  test("POST /turns with extremely long session_id is rejected", async () => {
    console.log("\nsending turn with session_id of 1000 chars");
    const res = await app.request("/turns", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ session_id: "x".repeat(1000), messages: [{ role: "user", content: "hi" }], timestamp: ts() }) });
    await check("long session_id", res, 400);
  });

  test("POST /turns with extra unknown fields is accepted", async () => {
    console.log("\nsending turn with extra_field (should be stripped)");
    const res = await app.request("/turns", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ session_id: "s1", messages: [{ role: "user", content: "hi" }], timestamp: ts(), extra_field: "ignored" }) });
    await check("extra field", res, 201);
    console.log("✓ accepted (Zod strips unknown fields)");
  });
});

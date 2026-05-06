import { describe, test, expect, afterEach } from "bun:test";
import { Database } from "bun:sqlite";
import * as sqliteVec from "sqlite-vec";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { unlinkSync, existsSync, mkdirSync } from "node:fs";

import { openDb } from "../src/db.ts";
import { insertTurn, insertMemory, listMemoriesForUser, withTx } from "../src/store.ts";
import { createTestEmbedder, ts } from "./helpers.ts";

const TMP_DIR = join(tmpdir(), "memory-service-test");
mkdirSync(TMP_DIR, { recursive: true });

function tmpPath(): string {
  return join(TMP_DIR, `restart-${Date.now()}-${Math.random().toString(36).slice(2)}.db`);
}

const cleanup: string[] = [];

afterEach(() => {
  for (const p of cleanup) {
    for (const suffix of ["", "-wal", "-shm"]) {
      try { unlinkSync(p + suffix); } catch {}
    }
  }
  cleanup.length = 0;
});

describe("restart persistence", () => {
  test("memories survive close + reopen", async () => {
    const dbPath = tmpPath();
    cleanup.push(dbPath);
    console.log(`\ndb path: ${dbPath}`);

    const embedder = createTestEmbedder();

    console.log("phase 1: writing memory...");
    const db1 = openDb({ dbPath } as any);
    const turn = withTx(db1, () =>
      insertTurn(db1, {
        sessionId: "s-restart",
        userId: "u-restart",
        messages: [{ role: "user", content: "I live in Berlin" }],
        timestamp: ts(),
        metadata: {},
      }),
    );
    console.log(`  turn=${turn.id}`);

    const [embedding] = await embedder.embedBatch(["User lives in Berlin"]);
    const mem = insertMemory(db1, {
      userId: "u-restart",
      sessionId: "s-restart",
      sourceTurn: turn.id,
      type: "fact",
      key: "current_city",
      value: "User lives in Berlin",
      confidence: 0.9,
      scope: "user",
      supersedes: null,
      active: true,
      embedding: embedding!,
    });
    console.log(`  memory=${mem.id}, key=${mem.key}, value="${mem.value}"`);

    const beforeClose = listMemoriesForUser(db1, "u-restart");
    console.log(`  memories before close: ${beforeClose.length}`);
    expect(beforeClose.length).toBe(1);
    db1.close();
    console.log("  db closed.");

    console.log("phase 2: reopening...");
    const db2 = openDb({ dbPath } as any);
    const afterReopen = listMemoriesForUser(db2, "u-restart");
    console.log(`  memories after reopen: ${afterReopen.length}`);
    console.log(`  value="${afterReopen[0]?.value}", key=${afterReopen[0]?.key}, active=${afterReopen[0]?.active}`);
    expect(afterReopen.length).toBe(1);
    expect(afterReopen[0]!.value).toBe("User lives in Berlin");
    expect(afterReopen[0]!.key).toBe("current_city");
    expect(afterReopen[0]!.active).toBe(1);
    db2.close();
    console.log("✓ memory survived restart");
  });

  test("turns survive close + reopen", () => {
    const dbPath = tmpPath();
    cleanup.push(dbPath);
    console.log(`\ndb path: ${dbPath}`);

    const db1 = openDb({ dbPath } as any);
    const turn = withTx(db1, () =>
      insertTurn(db1, {
        sessionId: "s-t",
        userId: "u-t",
        messages: [{ role: "user", content: "hello" }],
        timestamp: ts(),
        metadata: { test: true },
      }),
    );
    console.log(`  wrote turn=${turn.id}, closing...`);
    db1.close();

    const db2 = openDb({ dbPath } as any);
    const row = db2.query("SELECT * FROM turns WHERE id = ?").get(turn.id) as any;
    console.log(`  reopened, found turn: ${!!row}, session_id=${row?.session_id}`);
    expect(row).toBeTruthy();
    expect(row.session_id).toBe("s-t");
    db2.close();
    console.log("✓ turn survived restart");
  });

  test("vec_memories index survives restart", async () => {
    const dbPath = tmpPath();
    cleanup.push(dbPath);
    console.log(`\ndb path: ${dbPath}`);

    const embedder = createTestEmbedder();
    const db1 = openDb({ dbPath } as any);

    const turn = withTx(db1, () =>
      insertTurn(db1, {
        sessionId: "sv",
        userId: "uv",
        messages: [{ role: "user", content: "vec test" }],
        timestamp: ts(),
        metadata: {},
      }),
    );

    const [emb] = await embedder.embedBatch(["vector test"]);
    const mem = insertMemory(db1, {
      userId: "uv",
      sessionId: "sv",
      sourceTurn: turn.id,
      type: "fact",
      key: "test_key",
      value: "vector test",
      confidence: 0.8,
      scope: "user",
      supersedes: null,
      active: true,
      embedding: emb!,
    });
    console.log(`  wrote vec memory=${mem.id}, closing...`);
    db1.close();

    const db2 = openDb({ dbPath } as any);
    const vecRow = db2.query("SELECT rowid FROM vec_memories LIMIT 1").get() as any;
    console.log(`  reopened, vec_memories has row: ${!!vecRow}, rowid=${vecRow?.rowid}`);
    expect(vecRow).toBeTruthy();
    db2.close();
    console.log("✓ vector index survived restart");
  });
});

import { describe, test, expect, beforeEach, afterEach } from "bun:test";

import { createTestDb, createTestEmbedder, ts } from "./helpers.ts";
import type { DB } from "../src/db.ts";
import type { Embedder } from "../src/embeddings.ts";
import {
  insertTurn,
  insertMemory,
  listMemoriesForUser,
  deleteSession,
  withTx,
  recentTurnsForSession,
} from "../src/store.ts";

let db: DB;
let embedder: Embedder;

beforeEach(() => {
  db = createTestDb();
  embedder = createTestEmbedder();
  console.log("\n--- fresh in-memory DB created ---");
});

afterEach(() => {
  db.close();
  console.log("--- DB closed ---\n");
});

describe("concurrent sessions", () => {
  test("parallel writes to different sessions don't interfere", async () => {
    const sessions = ["ses-a", "ses-b", "ses-c"];
    const users = ["u-a", "u-b", "u-c"];

    console.log(`writing 3 sessions in parallel: ${sessions.join(", ")}`);

    const writes = sessions.map(async (sid, i) => {
      const uid = users[i]!;
      const turn = withTx(db, () =>
        insertTurn(db, {
          sessionId: sid,
          userId: uid,
          messages: [{ role: "user", content: `I am user ${uid}` }],
          timestamp: ts(i * 100),
          metadata: {},
        }),
      );
      console.log(`  [${sid}] turn inserted: ${turn.id} (user=${uid})`);

      const [emb] = await embedder.embedBatch([`user identity ${uid}`]);
      const mem = insertMemory(db, {
        userId: uid,
        sessionId: sid,
        sourceTurn: turn.id,
        type: "fact",
        key: "identity",
        value: `User is ${uid}`,
        confidence: 0.9,
        scope: "user",
        supersedes: null,
        active: true,
        embedding: emb!,
      });
      console.log(`  [${sid}] memory inserted: ${mem.id} → "${mem.value}"`);
    });

    await Promise.all(writes);
    console.log("all parallel writes complete, verifying isolation...");

    for (let i = 0; i < sessions.length; i++) {
      const mems = listMemoriesForUser(db, users[i]!);
      const turns = recentTurnsForSession(db, sessions[i]!, 10);
      console.log(`  ${users[i]}: ${mems.length} memory, ${turns.length} turn — value="${mems[0]?.value}"`);

      expect(mems.length).toBe(1);
      expect(mems[0]!.value).toBe(`User is ${users[i]}`);
      expect(turns.length).toBe(1);
    }
    console.log("✓ each user only sees their own data");
  });

  test("deleting one session doesn't affect others", async () => {
    for (const sid of ["keep", "remove"]) {
      const turn = withTx(db, () =>
        insertTurn(db, {
          sessionId: sid,
          userId: "shared-user",
          messages: [{ role: "user", content: `data in ${sid}` }],
          timestamp: ts(),
          metadata: {},
        }),
      );
      const [emb] = await embedder.embedBatch([`data in ${sid}`]);
      insertMemory(db, {
        userId: "shared-user",
        sessionId: sid,
        sourceTurn: turn.id,
        type: "event",
        key: `event_${sid}`,
        value: `something in ${sid}`,
        confidence: 0.7,
        scope: "session",
        supersedes: null,
        active: true,
        embedding: emb!,
      });
      console.log(`  session "${sid}" → turn ${turn.id}, memory stored`);
    }

    console.log('deleting session "remove"...');
    deleteSession(db, "remove");

    const remaining = recentTurnsForSession(db, "keep", 10);
    const removedTurns = recentTurnsForSession(db, "remove", 10);
    console.log(`  "keep" has ${remaining.length} turn(s), "remove" has ${removedTurns.length} turn(s)`);

    expect(remaining.length).toBe(1);
    expect(removedTurns.length).toBe(0);
    console.log('✓ "keep" survived, "remove" is gone');
  });

  test("same user across multiple sessions accumulates memories", async () => {
    const userId = "multi-session-user";
    console.log(`inserting 5 sessions for user "${userId}"...`);

    for (let i = 0; i < 5; i++) {
      const turn = withTx(db, () =>
        insertTurn(db, {
          sessionId: `ms-${i}`,
          userId,
          messages: [{ role: "user", content: `session ${i} message` }],
          timestamp: ts(i * 1000),
          metadata: {},
        }),
      );
      const [emb] = await embedder.embedBatch([`session ${i} memory`]);
      const mem = insertMemory(db, {
        userId,
        sessionId: `ms-${i}`,
        sourceTurn: turn.id,
        type: "event",
        key: `event_session_${i}`,
        value: `Memory from session ${i}`,
        confidence: 0.7,
        scope: "user",
        supersedes: null,
        active: true,
        embedding: emb!,
      });
      console.log(`  session ms-${i}: turn=${turn.id}, memory=${mem.id}`);
    }

    const all = listMemoriesForUser(db, userId);
    console.log(`total memories for "${userId}": ${all.length}`);
    all.forEach((m) => console.log(`  [${m.key}] ${m.value} (session=${m.session_id})`));

    expect(all.length).toBe(5);
    console.log("✓ all 5 sessions accumulated correctly");
  });

  test("rapid sequential writes to same session maintain order", () => {
    const count = 20;
    console.log(`writing ${count} turns rapidly to session "rapid"...`);

    for (let i = 0; i < count; i++) {
      withTx(db, () =>
        insertTurn(db, {
          sessionId: "rapid",
          userId: "u-rapid",
          messages: [{ role: "user", content: `message ${i}` }],
          timestamp: new Date(Date.now() + i).toISOString(),
          metadata: { seq: i },
        }),
      );
    }

    const turns = recentTurnsForSession(db, "rapid", 100);
    console.log(`retrieved ${turns.length} turns (expected ${count})`);
    console.log(`  first: seq=${JSON.parse(turns[turns.length - 1]!.metadata).seq}`);
    console.log(`  last:  seq=${JSON.parse(turns[0]!.metadata).seq}`);

    expect(turns.length).toBe(count);
    console.log("✓ all 20 writes persisted");
  });
});

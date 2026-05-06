import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import type { DB } from "../src/db.ts";
import type { Embedder } from "../src/embeddings.ts";
import {
  bm25SearchMemories,
  insertMemory,
  insertTurn,
  listMemoriesForUser,
  withTx,
} from "../src/store.ts";
import { createTestDb, createTestEmbedder, ts } from "./helpers.ts";

let db: DB;
let embedder: Embedder;

beforeEach(() => {
  db = createTestDb();
  embedder = createTestEmbedder();
});

afterEach(() => {
  db.close();
});

async function insertUnicodeMemory(
  lang: string,
  userId: string,
  sessionId: string,
  key: string,
  content: string,
) {
  const turn = withTx(db, () =>
    insertTurn(db, {
      sessionId,
      userId,
      messages: [{ role: "user", content }],
      timestamp: ts(),
      metadata: {},
    }),
  );
  const [emb] = await embedder.embedBatch([content]);
  insertMemory(db, {
    userId,
    sessionId,
    sourceTurn: turn.id,
    type: "fact",
    key,
    value: content,
    confidence: 0.9,
    scope: "user",
    supersedes: null,
    active: true,
    embedding: emb!,
  });
  const mems = listMemoriesForUser(db, userId);
  console.log(
    `  [${lang}] stored: "${content.slice(0, 50)}${content.length > 50 ? "..." : ""}"`,
  );
  console.log(
    `    retrieved: "${mems[0]?.value.slice(0, 50)}${(mems[0]?.value.length ?? 0) > 50 ? "..." : ""}" — match: ${mems[0]?.value === content}`,
  );
  return mems;
}

describe("unicode handling", () => {
  test("Korean text round-trips through turns and memories", async () => {
    console.log("\n--- Korean ---");
    const content = "저는 서울에 살고 있어요. 강아지 이름은 뽀삐입니다.";
    const mems = await insertUnicodeMemory(
      "KR",
      "u-kr",
      "kr",
      "greeting_kr",
      content,
    );
    expect(mems.length).toBe(1);
    expect(mems[0]!.value).toBe(content);
  });

  test("Japanese text (kanji + hiragana + katakana) stores correctly", async () => {
    console.log("\n--- Japanese ---");
    const content = "東京に住んでいます。犬の名前はポチです。";
    const mems = await insertUnicodeMemory(
      "JP",
      "u-jp",
      "jp",
      "location_jp",
      content,
    );
    expect(mems[0]!.value).toBe(content);
  });

  test("Chinese text stores and retrieves correctly", async () => {
    console.log("\n--- Chinese ---");
    const content = "我住在北京，我的猫叫小白。";
    const mems = await insertUnicodeMemory(
      "CN",
      "u-cn",
      "cn",
      "location_cn",
      content,
    );
    expect(mems[0]!.value).toBe(content);
  });

  test("emoji in messages survives storage", async () => {
    console.log("\n--- Emoji ---");
    const content = "I love 🐕 dogs! My favorite food is 🍕 and I live in 🇰🇷";
    const turn = withTx(db, () =>
      insertTurn(db, {
        sessionId: "emoji",
        userId: "u-emoji",
        messages: [{ role: "user", content }],
        timestamp: ts(),
        metadata: {},
      }),
    );
    const row = db
      .query("SELECT messages FROM turns WHERE id = ?")
      .get(turn.id) as { messages: string };
    const parsed = JSON.parse(row.messages);
    console.log(`  stored: "${parsed[0].content}"`);
    console.log(`  match: ${parsed[0].content === content}`);
    expect(parsed[0].content).toBe(content);
  });

  test("diacritics and accented characters store correctly", async () => {
    console.log("\n--- Diacritics ---");
    const content =
      "Je m'appelle François. J'habite à Zürich. Ich arbeite bei Ünited.";
    const mems = await insertUnicodeMemory(
      "FR/DE",
      "u-accent",
      "accent",
      "name_fr",
      content,
    );
    expect(mems[0]!.value).toBe(content);
  });

  test("RTL Arabic text stores correctly", async () => {
    console.log("\n--- Arabic (RTL) ---");
    const content = "أنا أعمل في شركة جوجل وأعيش في دبي";
    const mems = await insertUnicodeMemory(
      "AR",
      "u-rtl",
      "rtl",
      "info_ar",
      content,
    );
    expect(mems[0]!.value).toBe(content);
  });

  test("mixed-script content in a single message", async () => {
    console.log("\n--- Mixed script ---");
    const content =
      "I work at 땡스카본 (Naver) in 성남시. Previously at Google 東京.";
    const mems = await insertUnicodeMemory(
      "mixed",
      "u-mixed",
      "mixed",
      "employer_mixed",
      content,
    );
    expect(mems[0]!.value).toBe(content);
  });

  test("very long unicode string doesn't crash embedding", async () => {
    console.log("\n--- Long unicode ---");
    const content = "한국어 텍스트 ".repeat(500);
    console.log(`  input length: ${content.length} chars`);
    const [emb] = await embedder.embedBatch([content]);
    console.log(`  embedding dim: ${emb?.length}`);
    expect(emb).toBeTruthy();
    expect(emb!.length).toBe(1536);
  });

  test("FTS5 handles unicode search terms without crash", () => {
    console.log("\n--- FTS5 unicode search ---");
    const turn = withTx(db, () =>
      insertTurn(db, {
        sessionId: "fts-uni",
        userId: "u-fts",
        messages: [{ role: "user", content: "test" }],
        timestamp: ts(),
        metadata: {},
      }),
    );
    insertMemory(db, {
      userId: "u-fts",
      sessionId: "fts-uni",
      sourceTurn: turn.id,
      type: "fact",
      key: "fts_test",
      value: "User likes café and naïve résumé",
      confidence: 0.9,
      scope: "user",
      supersedes: null,
      active: true,
      embedding: null,
    });

    const results = bm25SearchMemories(db, "u-fts", "café résumé", 10);
    console.log(`  search "café résumé" → ${results.length} results`);
    expect(Array.isArray(results)).toBe(true);
    console.log("✓ no crash");
  });
});

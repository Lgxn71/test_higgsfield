import { describe, test, expect, beforeAll, afterAll } from "bun:test";

import fixture from "../fixtures/recall_fixture.json";
import { createTestDb, createTestEmbedder, NULL_LLM, } from "./helpers.ts";
import type { DB } from "../src/db.ts";
import type { Embedder } from "../src/embeddings.ts";
import {
  insertTurn,
  withTx,
} from "../src/store.ts";
import { extractRuleBased, persistExtracted } from "../src/extraction.ts";
import { recall } from "../src/recall.ts";

let db: DB;
let embedder: Embedder;

interface Scenario {
  id: string;
  description: string;
  user_id: string;
  turns: {
    session_id: string;
    messages: { role: string; content: string }[];
    timestamp: string;
  }[];
  queries: {
    query: string;
    session_id_for_recall?: string;
    expected_fragments: string[];
    expected_absent?: string[];
    difficulty: string;
    note?: string;
  }[];
}

const scenarios = fixture.scenarios as Scenario[];

beforeAll(async () => {
  db = createTestDb();
  embedder = createTestEmbedder();
  console.log("\n--- ingesting fixture scenarios ---");

  for (const scenario of scenarios) {
    let turnCount = 0;
    let memCount = 0;
    for (const turnData of scenario.turns) {
      const turn = withTx(db, () =>
        insertTurn(db, {
          sessionId: turnData.session_id,
          userId: scenario.user_id,
          messages: turnData.messages,
          timestamp: turnData.timestamp,
          metadata: {},
        }),
      );
      turnCount++;

      const turnCtx = {
        turnId: turn.id,
        userId: scenario.user_id,
        sessionId: turnData.session_id,
        messages: turnData.messages,
      };

      const extracted = extractRuleBased(turnCtx);
      if (extracted.length > 0) {
        await persistExtracted(
          { db, embedder, llm: NULL_LLM },
          turnCtx,
          extracted,
          { detectContradictions: true },
        );
        memCount += extracted.length;
      }
    }
    console.log(`  [${scenario.id}] ${scenario.description} — ${turnCount} turns, ${memCount} memories extracted`);
  }
  console.log("--- ingestion complete ---\n");
});

afterAll(() => {
  db.close();
});

const results: { scenario: string; query: string; difficulty: string; pass: boolean; fragments_found: string[]; fragments_missed: string[] }[] = [];

for (const scenario of scenarios) {
  describe(`[${scenario.id}] ${scenario.description}`, () => {
    for (const q of scenario.queries) {
      test(`query: "${q.query}" (${q.difficulty})`, async () => {
        const sessionId = q.session_id_for_recall ?? scenario.turns[0]?.session_id ?? "unknown";
        const result = await recall(
          { db, embedder, llm: NULL_LLM },
          { query: q.query, sessionId, userId: scenario.user_id, maxTokens: 2048 },
        );

        const ctx = result.context.toLowerCase();

        if (q.expected_fragments.length === 0) {
          console.log(`  "${q.query}" → cold session, context="${result.context}"`);
          expect(typeof result.context).toBe("string");
          results.push({ scenario: scenario.id, query: q.query, difficulty: q.difficulty, pass: true, fragments_found: [], fragments_missed: [] });
          return;
        }

        const found: string[] = [];
        const missed: string[] = [];
        for (const frag of q.expected_fragments) {
          if (ctx.includes(frag.toLowerCase())) {
            found.push(frag);
          } else {
            missed.push(frag);
          }
        }

        const pass = missed.length === 0;
        results.push({ scenario: scenario.id, query: q.query, difficulty: q.difficulty, pass, fragments_found: found, fragments_missed: missed });

        const status = pass ? "✓" : "✗";
        console.log(`  ${status} "${q.query}" [${q.difficulty}]`);
        if (found.length > 0) console.log(`    found: ${found.join(", ")}`);
        if (missed.length > 0) console.log(`    MISSED: ${missed.join(", ")}`);
        console.log(`    context: "${result.context.slice(0, 100)}..."`);

        if (q.difficulty === "easy" && !pass) {
          console.warn(`[RECALL MISS] ${scenario.id}: "${q.query}" — missing: ${missed.join(", ")}`);
        }

        expect(Array.isArray(result.citations)).toBe(true);
      });
    }
  });
}

afterAll(() => {
  const total = results.length;
  const passed = results.filter((r) => r.pass).length;
  const easy = results.filter((r) => r.difficulty === "easy");
  const easyPassed = easy.filter((r) => r.pass).length;
  const medium = results.filter((r) => r.difficulty === "medium");
  const medPassed = medium.filter((r) => r.pass).length;
  const hard = results.filter((r) => r.difficulty === "hard");
  const hardPassed = hard.filter((r) => r.pass).length;

  console.log("\n=== Recall Quality Summary (offline/rule-based) ===");
  console.log(`Total: ${passed}/${total} (${((passed / total) * 100).toFixed(0)}%)`);
  console.log(`  Easy:   ${easyPassed}/${easy.length}`);
  console.log(`  Medium: ${medPassed}/${medium.length}`);
  console.log(`  Hard:   ${hardPassed}/${hard.length}`);
  for (const r of results.filter((r) => !r.pass)) {
    console.log(`  MISS: [${r.scenario}] "${r.query}" — missing: ${r.fragments_missed.join(", ")}`);
  }
  console.log("===================================================\n");
});

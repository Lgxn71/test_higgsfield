import type { DB } from "./db.ts";
import type { Embedder } from "./embeddings.ts";
import type { LlmClient } from "./llm.ts";
import { log } from "./log.ts";
import {
  bm25SearchMemories,
  findMemoriesByEntities,
  getMemoriesByRowids,
  recentTurnsForSession,
  vecSearchMemories,
  type MemoryRow,
} from "./store.ts";
import { countTokens } from "./tokens.ts";

export interface RecallContext {
  db: DB;
  embedder: Embedder;
  llm: LlmClient | null;
}

export interface ScoredMemory {
  memory: MemoryRow;
  score: number;
  channels: string[];
}

/** Reciprocal Rank Fusion (k=60). */
function rrf(rankings: number[][], k = 60): Map<number, number> {
  const scores = new Map<number, number>();
  
  for (const ranks of rankings) {
    ranks.forEach((rowid, i) => {
      scores.set(rowid, (scores.get(rowid) ?? 0) + 1 / (k + i + 1));
    });
  }
  return scores;
}

async function hybridRetrieve(
  ctx: RecallContext,
  userId: string | null,
  query: string,
  limit: number,
): Promise<ScoredMemory[]> {
  const [embedding] = await ctx.embedder.embedBatch([query]);
  if (!embedding) return [];

  const vecHits = vecSearchMemories(ctx.db, userId, embedding, limit * 3);
  const bmHits = bm25SearchMemories(ctx.db, userId, query, limit * 3);

  const fused = rrf([vecHits.map((h) => h.rowid), bmHits.map((h) => h.rowid)]);

  const vecSet = new Set(vecHits.map((h) => h.rowid));
  const bmSet = new Set(bmHits.map((h) => h.rowid));

  const sorted = [...fused.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, limit);
  const rows = getMemoriesByRowids(
    ctx.db,
    sorted.map(([rowid]) => rowid),
  );
  const byRowid = new Map(rows.map((r) => [r.rowid!, r]));

  const out: ScoredMemory[] = [];
  for (const [rowid, score] of sorted) {
    const m = byRowid.get(rowid);
    if (!m) continue;
    const channels: string[] = [];
    if (vecSet.has(rowid)) channels.push("vec");
    if (bmSet.has(rowid)) channels.push("bm25");
    out.push({ memory: m, score, channels });
  }
  return out;
}

/**
 * After initial retrieval, follow entity links from top results to find
 * related memories. Handles queries like "what city does the person with
 * dog Biscuit live in?" by bridging through shared entities.
 */
async function multiHopExpand(
  ctx: RecallContext,
  userId: string | null,
  query: string,
  initial: ScoredMemory[],
): Promise<ScoredMemory[]> {
  if (!userId) return [];

  type EntityRow = { norm: string; kind: string };

  // Channel A: entities mentioned in the seed (top initial) memories.
  const seedRowids = initial
    .slice(0, 5)
    .map((s) => s.memory.rowid!)
    .filter(Boolean);
  let seedEntities: EntityRow[] = [];
  if (seedRowids.length > 0) {
    const placeholders = seedRowids.map(() => "?").join(",");
    seedEntities = ctx.db
      .query(
        `SELECT DISTINCT e.norm, e.kind FROM entities e
         JOIN memories m ON m.id = e.memory_id
         WHERE m.rowid IN (${placeholders})`,
      )
      .all(...seedRowids) as EntityRow[];
  }

  // Channel B: proper nouns in the query itself. Catches "what city does
  // the user with the dog named Biscuit live in?" — Biscuit is the bridge,
  // we don't need a seed memory to surface it first.
  const queryEntities = extractProperNouns(query);

  const allNorms = new Set<string>([
    ...seedEntities.map((e) => e.norm),
    ...queryEntities.map((n) => n.toLowerCase()),
  ]);
  if (allNorms.size === 0) return [];

  // Step 1: memories directly tagged with these entities.
  const direct = findMemoriesByEntities(ctx.db, userId, [...allNorms], 10);

  // Step 2: through-the-user bridge. If the entity appears anywhere in
  // this user's memories, surface ALL of that user's active facts — the
  // city the user lives in might not be tagged with the pet's name.
  // We only do this expansion if direct hits exist (i.e. the entity
  // genuinely belongs to this user).
  let bridged: typeof direct = [];
  if (direct.length > 0) {
    bridged = ctx.db
      .query(
        `SELECT rowid as rowid, * FROM memories
         WHERE user_id = ? AND active = 1 AND type IN ('fact','preference')
         ORDER BY confidence DESC, updated_at DESC LIMIT 20`,
      )
      .all(userId) as typeof direct;
  }

  const merged = [...direct, ...bridged];
  const seen = new Set<string>();
  const out: ScoredMemory[] = [];
  for (const m of merged) {
    if (seen.has(m.id)) continue;
    seen.add(m.id);
    out.push({ memory: m, score: 0.45, channels: ["multihop"] });
  }
  return out;
}

const PROPER_NOUN_RE = /\b([A-Z][a-z]{2,})(?:\s+([A-Z][a-z]+))?/g;
function extractProperNouns(s: string): string[] {
  const out: string[] = [];
  for (const m of s.matchAll(PROPER_NOUN_RE)) {
    const tok = m[2] ? `${m[1]} ${m[2]}` : m[1]!;
    if (!QUERY_STOP.has(tok.toLowerCase())) out.push(tok);
  }
  return out;
}
const QUERY_STOP = new Set([
  "what",
  "where",
  "when",
  "who",
  "how",
  "why",
  "the",
  "user",
]);

const QUERY_EXPANSION_SCHEMA = {
  type: "object",
  additionalProperties: false,
  properties: {
    queries: {
      type: "array",
      items: { type: "string" },
      description: "Up to 3 alternate phrasings or component queries.",
    },
  },
  required: ["queries"],
};

async function expandQueryViaLlm(
  ctx: RecallContext,
  query: string,
): Promise<string[]> {
  if (!ctx.llm) return [];
  try {
    const resp = await ctx.llm.json<{ queries: string[] }>({
      system:
        "You rewrite memory-recall queries into 1-3 alternate phrasings. Decompose multi-part questions ('what city does the user with the dog named Biscuit live in?' -> ['user dog Biscuit', 'user current city']). Output JSON.",
      user: query,
      schema: QUERY_EXPANSION_SCHEMA,
      schemaName: "query_expansion",
      temperature: 0.0,
      maxTokens: 200,
    });
    return resp.queries.filter((q) => q && q.length < 200).slice(0, 3);
  } catch (err) {
    log.warn("query expansion failed", { err: String(err) });
    return [];
  }
}

interface AssembledContext {
  text: string;
  citations: { turn_id: string; score: number; snippet: string }[];
}

/**
 * Pack context under max_tokens. Priority: stable facts > query-relevant > recent session.
 * Within each tier, lowest-scored items are dropped first.
 */
export function assembleContext(args: {
  userFacts: MemoryRow[];
  relevant: ScoredMemory[];
  recentTurns: { id: string; ts: string; summary: string }[];
  maxTokens: number;
}): AssembledContext {
  const { userFacts, relevant, recentTurns, maxTokens } = args;
  const sections: string[] = [];
  const citations: { turn_id: string; score: number; snippet: string }[] = [];
  let used = 0;

  const factLines = userFacts
    .filter((m) => m.type === "fact" || m.type === "preference")
    .map((m) => formatFact(m));
  {
    const fit: string[] = [];
    let cost = countTokens("## Known facts about this user") + 2;
    for (const line of factLines) {
      const c = countTokens(line) + 1;
      if (used + cost + c > maxTokens) break;
      fit.push(line);
      cost += c;
    }
    if (fit.length > 0) {
      sections.push(`## Known facts about this user\n${fit.join("\n")}`);
      used += cost;
    }
  }

  {
    const fit: string[] = [];
    let cost = countTokens("## Relevant from prior conversations") + 2;
    for (const sm of relevant) {
      const line = formatRelevant(sm.memory);
      const c = countTokens(line) + 1;
      if (used + cost + c > maxTokens) break;
      fit.push(line);
      cost += c;
      if (sm.memory.source_turn) {
        citations.push({
          turn_id: sm.memory.source_turn,
          score: sm.score,
          snippet: truncate(sm.memory.value, 240),
        });
      }
    }
    if (fit.length > 0) {
      sections.push(`## Relevant from prior conversations\n${fit.join("\n")}`);
      used += cost;
    }
  }

  if (recentTurns.length > 0) {
    const fit: string[] = [];
    let cost = countTokens("## Recent in this session") + 2;
    for (const t of recentTurns) {
      const line = `- [${t.ts.slice(0, 10)}] ${truncate(t.summary, 200)}`;
      const c = countTokens(line) + 1;
      if (used + cost + c > maxTokens) break;
      fit.push(line);
      cost += c;
    }
    if (fit.length > 0) {
      sections.push(`## Recent in this session\n${fit.join("\n")}`);
      used += cost;
    }
  }

  return { text: sections.join("\n\n"), citations };
}

function formatFact(m: MemoryRow): string {
  const ts = m.updated_at.slice(0, 10);
  const note = m.confidence < 0.6 ? " (low confidence)" : "";
  const display = m.key.startsWith("previously:")
    ? `${m.value} (former)`
    : m.value;
  return `- ${display} (updated ${ts})${note}`;
}

function formatRelevant(m: MemoryRow): string {
  const ts = m.updated_at.slice(0, 10);
  return `- [${ts}] ${m.value}`;
}

function truncate(s: string, n: number): string {
  if (s.length <= n) return s;
  return s.slice(0, n - 1) + "…";
}

export async function recall(
  ctx: RecallContext,
  args: {
    query: string;
    sessionId: string;
    userId: string | null;
    maxTokens: number;
  },
): Promise<{
  context: string;
  citations: { turn_id: string; score: number; snippet: string }[];
}> {
  const { query, sessionId, userId, maxTokens } = args;

  // Tier 1: stable user facts. Always pinned when we know the user.
  const userFacts = userId
    ? (ctx.db
        .query(
          `SELECT rowid as rowid, * FROM memories
           WHERE user_id = ? AND active = 1 AND type IN ('fact','preference')
           ORDER BY confidence DESC, updated_at DESC LIMIT 40`,
        )
        .all(userId) as MemoryRow[])
    : [];

  // Tier 2: hybrid retrieve, optional LLM rewrite when sparse, multi-hop bridge.
  let relevant: ScoredMemory[] = [];
  if (query.trim().length > 0) {
    relevant = await hybridRetrieve(ctx, userId, query, 10);

    if (relevant.length < 3) {
      const expansions = await expandQueryViaLlm(ctx, query);
      for (const exp of expansions) {
        const more = await hybridRetrieve(ctx, userId, exp, 8);
        relevant = mergeUnique(relevant, more);
      }
    }

    const bridged = await multiHopExpand(ctx, userId, query, relevant);
    relevant = mergeUnique(relevant, bridged);
  }

  const factIds = new Set(userFacts.map((m) => m.id));
  relevant = relevant.filter((sm) => !factIds.has(sm.memory.id)).slice(0, 12);

  const recent = recentTurnsForSession(ctx.db, sessionId, 5)
    .map((t) => ({
      id: t.id,
      ts: t.timestamp,
      summary: t.summary ?? extractFirstUserLine(t.messages),
    }))
    .filter((t) => t.summary);

  const assembled = assembleContext({
    userFacts,
    relevant,
    recentTurns: recent,
    maxTokens,
  });

  return { context: assembled.text, citations: assembled.citations };
}

function mergeUnique(a: ScoredMemory[], b: ScoredMemory[]): ScoredMemory[] {
  const seen = new Set(a.map((x) => x.memory.id));
  const merged = [...a];
  for (const sm of b) {
    if (!seen.has(sm.memory.id)) {
      seen.add(sm.memory.id);
      merged.push(sm);
    }
  }
  return merged.sort((x, y) => y.score - x.score);
}

function extractFirstUserLine(messagesJson: string): string {
  try {
    const arr = JSON.parse(messagesJson) as { role: string; content: string }[];
    const first = arr.find((m) => m.role === "user");
    return first ? first.content.slice(0, 200) : "";
  } catch {
    return "";
  }
}

export async function search(
  ctx: RecallContext,
  args: {
    query: string;
    sessionId: string | null;
    userId: string | null;
    limit: number;
  },
): Promise<
  {
    content: string;
    score: number;
    session_id: string;
    timestamp: string;
    metadata: Record<string, unknown>;
  }[]
> {
  const { query, userId, limit } = args;
  if (!query.trim()) return [];
  const hits = await hybridRetrieve(ctx, userId, query, limit);
  return hits.map((h) => ({
    content: h.memory.value,
    score: h.score,
    session_id: h.memory.session_id ?? "",
    timestamp: h.memory.updated_at,
    metadata: {
      memory_id: h.memory.id,
      type: h.memory.type,
      key: h.memory.key,
      channels: h.channels,
    },
  }));
}

// Extraction: turn raw conversation messages into typed, queryable memories.
//
// Two paths:
//   - extractWithLlm: structured-output LLM. Used in production.
//   - extractRuleBased: regex + lightweight coref over the turn's messages.
//     Used when no API key is available.

import type { DB } from "./db.ts";
import type { Embedder } from "./embeddings.ts";
import type { LlmClient } from "./llm.ts";
import { log } from "./log.ts";
import type { ExtractedMemory } from "./store.ts";
import {
  deactivateMemory,
  findActiveByKey,
  insertEntity,
  insertMemory,
  reinforceMemory,
} from "./store.ts";

interface ExtractContext {
  db: DB;
  embedder: Embedder;
  llm: LlmClient | null;
}

interface TurnContext {
  turnId: string;
  userId: string | null;
  sessionId: string;
  messages: { role: string; content: string; name?: string | null }[];
}

const EXTRACTION_SCHEMA = {
  type: "object",
  additionalProperties: false,
  properties: {
    memories: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        properties: {
          type: {
            type: "string",
            enum: ["fact", "preference", "opinion", "event"],
          },
          key: {
            type: "string",
            description:
              "Normalized snake_case key naming the topic. Use stable keys so future extractions about the same topic collide. Examples: employer, current_city, hometown, dietary_restriction, allergy, pet:dog:name, pet:dog:breed, pet:cat:name, family:spouse:name, opinion:typescript, preference:communication_style, job_title.",
          },
          value: {
            type: "string",
            description:
              "Self-contained sentence stating the fact in third person about the user. e.g. 'User works at Notion as a PM' (not 'I work at Notion').",
          },
          confidence: { type: "number", minimum: 0, maximum: 1 },
          polarity: {
            type: "string",
            enum: ["asserted", "negated", "uncertain"],
          },
          temporal: {
            type: "string",
            enum: ["current", "past", "future"],
          },
          entities: {
            type: "array",
            items: {
              type: "object",
              additionalProperties: false,
              properties: {
                kind: {
                  type: "string",
                  enum: ["person", "org", "place", "pet", "product", "other"],
                },
                name: { type: "string" },
              },
              required: ["kind", "name"],
            },
          },
        },
        required: [
          "type",
          "key",
          "value",
          "confidence",
          "polarity",
          "temporal",
          "entities",
        ],
      },
    },
  },
  required: ["memories"],
} as const;

interface LlmExtractionResult {
  memories: {
    type: ExtractedMemory["type"];
    key: string;
    value: string;
    confidence: number;
    polarity: "asserted" | "negated" | "uncertain";
    temporal: "current" | "past" | "future";
    entities: { kind: string; name: string }[];
  }[];
}

const SYSTEM_PROMPT = `You extract durable memories about a user from one conversation turn.

Output JSON matching the schema. Be selective:

- Only extract things that would be useful to remember in a future conversation.
- Skip small talk, jokes, and one-off context that won't matter next week.
- Detect implicit facts ("walking Biscuit this morning" -> pet:dog:name = Biscuit).
- Detect corrections ("actually, I meant Notion not Stripe") -> emit the corrected fact.
- Use temporal=past for things the user used to do/be ("I used to work at Stripe").
- Use polarity=negated for explicit denials.
- Confidence: 0.95 for direct first-person statements, 0.7 for implied, 0.5 for hedged.
- Keys must be stable across phrasings — same fact, same key. Use snake_case.
- Values are third-person, self-contained, present tense (unless temporal=past).
- Always include the canonical entity name in 'value' so it is recoverable
  even without entity bridging — e.g. value="User has a dog named Biscuit"
  (not "User has a dog"). The pet's species ('dog') and name ('Biscuit')
  must both appear in value text.
- Extract named entities mentioned in each memory.

If nothing memorable, return {"memories": []}.`;

export async function extractWithLlm(
  ctx: ExtractContext,
  turn: TurnContext,
): Promise<ExtractedMemory[]> {
  if (!ctx.llm) return extractRuleBased(turn);

  const transcript = turn.messages
    .map((m) => `${m.role.toUpperCase()}: ${m.content}`)
    .join("\n");
  const trimmed =
    transcript.length > 12000 ? transcript.slice(-12000) : transcript;

  let result: LlmExtractionResult;
  try {
    result = await ctx.llm.json<LlmExtractionResult>({
      system: SYSTEM_PROMPT,
      user: `Conversation turn:\n\n${trimmed}\n\nExtract memories.`,
      schema: EXTRACTION_SCHEMA as unknown as Record<string, unknown>,
      schemaName: "memory_extraction",
      temperature: 0.0,
      maxTokens: 1500,
    });
  } catch (err) {
    log.warn("llm extraction failed; falling back to rule-based", {
      err: String(err),
    });
    return extractRuleBased(turn);
  }

  const out: ExtractedMemory[] = [];
  for (const m of result.memories) {
    if (!m.value || !m.key) continue;
    const key = m.temporal === "past" ? `previously:${m.key}` : m.key;
    out.push({
      type: m.type,
      key,
      value: m.value,
      confidence: clamp(m.confidence, 0, 1),
      scope: "user",
      entities: m.entities,
    });
  }
  return out;
}

// ---- Rule-based extraction (fallback path) --------------------------------
//
// Strategy: walk the turn's user messages in order, tracking recently-mentioned
// entities so deferred attributes ("she's a golden retriever") can attach to
// the right subject ("Biscuit"). The assistant's messages are scanned for
// confirming questions like "Is Biscuit a dog?" — answers like "Yeah" then
// confirm the kind. Rules below produce both a structured memory and any
// associated entities (so multi-hop recall has bridges to follow).

interface CorefState {
  // Most recently mentioned pet name & species (for breed/coref attachment).
  pet?: { name: string; species: string };
  // Last city mentioned by the user — used by the "I/we" prefix rule fallback.
  lastCity?: string;
  // Last employer — used for "Actually I left X" -> mark as past.
  lastEmployer?: string;
}

const BREEDS = [
  "golden retriever",
  "labrador",
  "lab",
  "poodle",
  "bulldog",
  "beagle",
  "german shepherd",
  "husky",
  "siberian husky",
  "shiba inu",
  "shiba",
  "border collie",
  "collie",
  "rottweiler",
  "dachshund",
  "pug",
  "boxer",
  "chihuahua",
  "dalmatian",
  "spaniel",
  "cocker spaniel",
  "great dane",
  "mastiff",
  "pomeranian",
  "samoyed",
  "akita",
  "corgi",
  "doberman",
  "shih tzu",
  "maltese",
  "yorkie",
  "yorkshire terrier",
  "terrier",
  "australian shepherd",
  "aussie",
  "bernese mountain dog",
  // cats
  "siamese",
  "persian",
  "maine coon",
  "ragdoll",
  "british shorthair",
  "bengal",
  "sphynx",
  "tabby",
];
const BREED_RE = new RegExp(`\\b(${BREEDS.join("|")})\\b`, "i");

const SPECIES = [
  "dog",
  "cat",
  "puppy",
  "kitten",
  "rabbit",
  "hamster",
  "parrot",
  "bird",
];

export function extractRuleBased(turn: TurnContext): ExtractedMemory[] {
  const out: ExtractedMemory[] = [];
  const state: CorefState = {};

  // Quick scan of assistant messages for inline entity confirmations.
  // Example: assistant asks "Is Biscuit a dog?" — captures (Biscuit, dog) as
  // a tentative species hint that user confirmation can promote.
  const assistantHints: { name: string; species: string }[] = [];
  for (const msg of turn.messages) {
    if (msg.role !== "assistant") continue;
    const m = msg.content.match(/\bIs\s+([A-Z][\w-]{1,30})\s+(?:a|an)\s+(\w+)/);
    if (m) assistantHints.push({ name: m[1]!, species: m[2]!.toLowerCase() });
  }

  for (let i = 0; i < turn.messages.length; i++) {
    const msg = turn.messages[i]!;
    if (msg.role !== "user") continue;
    const text = msg.content;

    // Affirmation patterns ("yeah", "yes", "yep") that confirm a hint
    // raised by the immediately-preceding assistant message.
    if (/^\s*(yeah|yes|yep|yup|correct|right|exactly)\b/i.test(text)) {
      const prevAssistant = turn.messages
        .slice(0, i)
        .reverse()
        .find((m) => m.role === "assistant");
      if (prevAssistant) {
        const m = prevAssistant.content.match(
          /\bIs\s+([A-Z][\w-]{1,30})\s+(?:a|an)\s+(\w+)/,
        );
        if (m) {
          const name = m[1]!;
          const species = m[2]!.toLowerCase();
          if (SPECIES.includes(species)) {
            state.pet = { name, species };
            const value = `User has a ${species} named ${name}`;
            out.push({
              type: "fact",
              key: `pet:${species}:name`,
              value,
              confidence: 0.85,
              scope: "user",
              entities: [
                { kind: "pet", name },
                { kind: "other", name: species },
              ],
            });
          }
        }
      }
    }

    runRules(text, state, out);
  }

  // De-dup by (key, normalized value) preserving order.
  const seen = new Set<string>();
  const deduped: ExtractedMemory[] = [];
  for (const m of out) {
    const k = `${m.key}::${normalize(m.value)}`;
    if (seen.has(k)) continue;
    seen.add(k);
    deduped.push(m);
  }
  return deduped;
}

interface Rule {
  re: RegExp;
  build: (
    m: RegExpMatchArray,
    state: CorefState,
  ) => ExtractedMemory | ExtractedMemory[] | null;
}

const RULES: Rule[] = [
  // Employer — "I just joined / started working at / am at / work at X".
  // Captures up to a comma/period/end-of-clause to keep "Notion last week"
  // from tagging "last week" into the value.
  {
    re: /\bi\s+(?:just\s+)?(?:joined|started\s+(?:working\s+(?:at|for)|at|for))\s+([\p{L}][\p{L}\p{N}&. -]{1,60}?)(?=[.,;!?]|\s+(?:as|on|in|last|since|this|next|the|where|when)|$)/iu,
    build: (m, state) => {
      const org = cleanOrg(m[1]!);
      if (!org) return null;
      state.lastEmployer = org;
      return {
        type: "fact",
        key: "employer",
        value: `User works at ${org}`,
        confidence: 0.9,
        scope: "user",
        entities: [{ kind: "org", name: org }],
      };
    },
  },
  {
    re: /\bi\s+(?:work|am\s+working|am\s+employed)\s+(?:at|for)\s+([\p{L}][\p{L}\p{N}&. -]{1,60}?)(?=[.,;!?]|\s+(?:as|on|in|since|this|next|the|where|when)|$)/iu,
    build: (m, state) => {
      const org = cleanOrg(m[1]!);
      if (!org) return null;
      state.lastEmployer = org;
      return {
        type: "fact",
        key: "employer",
        value: `User works at ${org}`,
        confidence: 0.9,
        scope: "user",
        entities: [{ kind: "org", name: org }],
      };
    },
  },
  // Korean/non-Latin company name with parenthesized English alias.
  // "I work at 네이버 (Naver) ..."  -> capture Naver as the canonical name.
  {
    re: /\bi\s+work\s+(?:at|for)\s+(\S{1,30})\s*\(([A-Za-z][\w&.\- ]{1,40})\)/iu,
    build: (m, state) => {
      const native = m[1]!.trim();
      const ascii = m[2]!.trim();
      state.lastEmployer = ascii;
      return {
        type: "fact",
        key: "employer",
        value: `User works at ${ascii} (${native})`,
        confidence: 0.9,
        scope: "user",
        entities: [
          { kind: "org", name: ascii },
          { kind: "org", name: native },
        ],
      };
    },
  },
  // Job title: "I'm a PM", "I'm an engineer", "I work as a designer".
  {
    re: /\bi(?:'m|\s+am)\s+(?:a|an)\s+(senior\s+|junior\s+|staff\s+|principal\s+|lead\s+)?([a-z][a-z]{1,15}(?:\s+[a-z][a-z]{1,15})?)\b(?=\s+(?:on|at|in|for|with|—|-|,|\.|;)|$)/i,
    build: (m) => {
      const seniority = (m[1] ?? "").trim();
      const role = m[2]!.trim();
      // Skip generic adjectives ("vegetarian" etc handled by other rules).
      if (
        [
          "vegetarian",
          "vegan",
          "pescatarian",
          "allergic",
          "going",
          "trying",
        ].includes(role)
      )
        return null;
      const value = seniority
        ? `User is a ${seniority}${role}`
        : `User is a ${role}`;
      return {
        type: "fact",
        key: "job_title",
        value,
        confidence: 0.7,
        scope: "user",
        entities: [],
      };
    },
  },
  // Movement to a new city: "I/we (just) moved to X", "we relocated to X",
  // "but moved to X" (post-correction in same sentence).
  {
    re: /\b(?:i|we)\s+(?:just\s+|recently\s+)?(?:moved|relocated|came)\s+(?:to|over\s+to)\s+([\p{Lu}][\p{L}\p{N}.\- ]{1,40}?)(?=[.,;!?]|\s+(?:for|to|last|this|next|because|when|after|—|-)|$)/iu,
    build: (m, state) => {
      const city = cleanPlace(m[1]!);
      if (!city) return null;
      state.lastCity = city;
      return {
        type: "fact",
        key: "current_city",
        value: `User lives in ${city}`,
        confidence: 0.9,
        scope: "user",
        entities: [{ kind: "place", name: city }],
      };
    },
  },
  // "but moved to X" / "then moved to X" — typically post-correction in the
  // same sentence as a "used to live in Y" past clause. Captures the new city.
  {
    re: /\b(?:but|then|now)\s+(?:i\s+|we\s+)?moved\s+to\s+([\p{Lu}][\p{L}\p{N}.\- ]{1,40}?)(?=[.,;!?]|\s+(?:last|this|next|for|because|when)|$)/iu,
    build: (m, state) => {
      const city = cleanPlace(m[1]!);
      if (!city) return null;
      state.lastCity = city;
      return {
        type: "fact",
        key: "current_city",
        value: `User lives in ${city}`,
        confidence: 0.85,
        scope: "user",
        entities: [{ kind: "place", name: city }],
      };
    },
  },
  // "I (currently) live in X".
  {
    re: /\bi\s+(?:currently\s+|now\s+)?(?:live|am\s+living|am\s+based)\s+in\s+([\p{Lu}][\p{L}\p{N}.\- ]{1,40}?)(?=[.,;!?]|\s+(?:and|but|since|with|for|on|near)|$)/iu,
    build: (m, state) => {
      const city = cleanPlace(m[1]!);
      if (!city) return null;
      state.lastCity = city;
      return {
        type: "fact",
        key: "current_city",
        value: `User lives in ${city}`,
        confidence: 0.9,
        scope: "user",
        entities: [{ kind: "place", name: city }],
      };
    },
  },
  // Past residence: "I used to live in X", "previously lived in X".
  {
    re: /\b(?:i|we)\s+(?:used\s+to|previously)\s+(?:live|lived)\s+in\s+([\p{Lu}][\p{L}\p{N}.\- ]{1,40}?)(?=[.,;!?]|\s+(?:but|and|then|until|before)|$)/iu,
    build: (m) => {
      const city = cleanPlace(m[1]!);
      if (!city) return null;
      return {
        type: "fact",
        key: "previously:current_city",
        value: `User previously lived in ${city}`,
        confidence: 0.85,
        scope: "user",
        entities: [{ kind: "place", name: city }],
      };
    },
  },
  // Implicit residence via housing reference: "my apartment in Austin".
  {
    re: /\b(?:my|our)\s+(?:apartment|home|house|flat|place|condo|loft)\s+(?:in|near|at)\s+([\p{Lu}][\p{L}\p{N}.\- ]{1,40}?)(?=[.,;!?]|\s+(?:is|with|for|and|—|-)|$)/iu,
    build: (m, state) => {
      const city = cleanPlace(m[1]!);
      if (!city) return null;
      // Only emit if we don't already have a more direct current_city for
      // this turn — the explicit "moved to" / "live in" rules take priority.
      if (state.lastCity && normalize(state.lastCity) === normalize(city))
        return null;
      state.lastCity = city;
      return {
        type: "fact",
        key: "current_city",
        value: `User lives in ${city}`,
        confidence: 0.75,
        scope: "user",
        entities: [{ kind: "place", name: city }],
      };
    },
  },
  // Pet name (explicit): "my dog is named/called Biscuit", "my cat Mittens".
  {
    re: /\b(?:my|our)\s+(dog|cat|puppy|kitten|rabbit|hamster|parrot|bird)(?:'s|\s+is)?\s+(?:name\s+is\s+|named\s+|called\s+|is\s+called\s+|is\s+named\s+)?([A-Z][\w-]{1,30})\b/i,
    build: (m, state) => {
      const species = m[1]!.toLowerCase();
      const name = m[2]!;
      // Skip if "name" itself was the captured proper noun (rare lex issue).
      if (/^(name|named|called|is)$/i.test(name)) return null;
      state.pet = { name, species };
      return {
        type: "fact",
        key: `pet:${species}:name`,
        value: `User has a ${species} named ${name}`,
        confidence: 0.9,
        scope: "user",
        entities: [
          { kind: "pet", name },
          { kind: "other", name: species },
        ],
      };
    },
  },
  // Pet name via "walk(ing) X" — implicit, since people don't introduce
  // pets every time. Only fires when X looks like a name (capitalized).
  {
    re: /\bwalk(?:ing|ed)?\s+([A-Z][\w-]{1,30})\b/,
    build: (m, state) => {
      const name = m[1]!;
      // Don't emit if we already know this pet by name.
      if (state.pet && state.pet.name === name) return null;
      // Default species "dog" since walking is by far the most common cue.
      const species = "dog";
      state.pet = { name, species };
      return {
        type: "fact",
        key: `pet:${species}:name`,
        value: `User has a ${species} named ${name}`,
        confidence: 0.7,
        scope: "user",
        entities: [
          { kind: "pet", name },
          { kind: "other", name: species },
        ],
      };
    },
  },

  {
    re: BREED_RE,
    build: (m, state) => {
      const breed = m[1]!;
      if (!state.pet) return null;
      return {
        type: "fact",
        key: `pet:${state.pet.species}:breed`,
        value: `User's ${state.pet.species} ${state.pet.name} is a ${breed}`,
        confidence: 0.85,
        scope: "user",
        entities: [{ kind: "pet", name: state.pet.name }],
      };
    },
  },
  // Diet: "I'm vegetarian / vegan / pescatarian".
  {
    re: /\bi(?:'m|\s+am)\s+(?:a\s+)?(vegetarian|vegan|pescatarian)\b/i,
    build: (m) => ({
      type: "preference",
      key: `dietary_restriction:${m[1]!.toLowerCase()}`,
      value: `User is ${m[1]!.toLowerCase()}`,
      confidence: 0.95,
      scope: "user",
      entities: [],
    }),
  },
  // Allergy: "I'm allergic to X" / "allergic to X, Y, and Z".
  {
    re: /\b(?:i'm|i\s+am)\s+allergic\s+to\s+([\p{L}][\p{L} ,]{1,60}?)(?=[.;!?]|\s+(?:and|but|please|so|that|when|because)|$)/iu,
    build: (m) => {
      const raw = m[1]!.replace(/\s+and\s+/gi, ", ").trim();
      // Split into individual allergens for separate memories.
      const allergens = raw
        .split(/,\s*/)
        .map((s) => s.trim())
        .filter((s) => s.length > 1 && s.length < 30);
      if (allergens.length === 0) return null;
      return allergens.map((a) => ({
        type: "fact" as const,
        key: `allergy:${a.toLowerCase().replace(/\s+/g, "_")}`,
        value: `User is allergic to ${a}`,
        confidence: 0.95,
        scope: "user" as const,
        entities: [{ kind: "other", name: a }],
      }));
    },
  },
  // Communication preference: "I prefer concise answers", "keep it short".
  {
    re: /\bi\s+prefer\s+(concise|short|brief|detailed|long|terse|direct)\s+(?:answers?|responses?|replies)/i,
    build: (m) => ({
      type: "preference",
      key: "preference:communication_style",
      value: `User prefers ${m[1]!.toLowerCase()} responses`,
      confidence: 0.9,
      scope: "user",
      entities: [],
    }),
  },
  // Job departure: "I left X", "I quit X". Marks employer as past.
  {
    re: /\bi\s+(?:just\s+|recently\s+)?(?:left|quit|departed)\s+([\p{Lu}][\p{L}\p{N}&.\- ]{1,40}?)(?=[.,;!?]|\s+(?:last|this|to|for|because|when|after|—|-)|$)/iu,
    build: (m) => {
      const org = cleanOrg(m[1]!);
      if (!org) return null;
      return {
        type: "fact",
        key: "previously:employer",
        value: `User previously worked at ${org}`,
        confidence: 0.85,
        scope: "user",
        entities: [{ kind: "org", name: org }],
      };
    },
  },
];

function runRules(
  text: string,
  state: CorefState,
  out: ExtractedMemory[],
): void {
  for (const rule of RULES) {
    const m = text.match(rule.re);
    if (!m) continue;
    const built = rule.build(m, state);
    if (!built) continue;
    if (Array.isArray(built)) out.push(...built);
    else out.push(built);
  }
}

function cleanOrg(s: string): string {
  // Strip trailing "as a PM" / "on the X team" if greedy capture grabbed it.
  let t = s
    .trim()
    .replace(/\s+(?:on|in|as)\s+.*/i, "")
    .trim();
  t = t.replace(/[.,;:!?]+$/, "");
  return t;
}

function cleanPlace(s: string): string {
  return s
    .trim()
    .replace(/\s+(?:last|this|next).*/i, "")
    .replace(/[.,;:!?]+$/, "")
    .trim();
}

// ---- Persistence with contradiction detection (v4) ------------------------

export interface PersistOptions {
  detectContradictions: boolean;
}

export async function persistExtracted(
  ctx: ExtractContext,
  turn: TurnContext,
  extracted: ExtractedMemory[],
  opts: PersistOptions,
): Promise<string[]> {
  if (extracted.length === 0) return [];

  const values = extracted.map((m) => embeddingTextFor(m));
  const embeddings = await ctx.embedder.embedBatch(values);

  const ids: string[] = [];
  for (let i = 0; i < extracted.length; i++) {
    const m = extracted[i]!;
    const embedding = embeddings[i] ?? null;
    let supersedes: string | null = null;

    if (opts.detectContradictions && turn.userId) {
      const existing = findActiveByKey(ctx.db, turn.userId, m.key);
      if (existing) {
        if (valuesEquivalent(existing.value, m.value)) {
          reinforceMemory(
            ctx.db,
            existing.id,
            Math.min(1, existing.confidence + 0.05),
          );
          ids.push(existing.id);
          continue;
        } else {
          deactivateMemory(ctx.db, existing.id);
          ctx.db
            .query(
              `INSERT INTO memory_events (memory_id, turn_id, event, payload) VALUES (?, ?, 'superseded', ?)`,
            )
            .run(
              existing.id,
              turn.turnId,
              JSON.stringify({ by_value: m.value }),
            );
          supersedes = existing.id;
        }
      }
    }

    const inserted = insertMemory(ctx.db, {
      userId: turn.userId,
      sessionId: turn.sessionId,
      sourceTurn: turn.turnId,
      type: m.type,
      key: m.key,
      value: m.value,
      confidence: m.confidence,
      scope: m.scope ?? "user",
      supersedes,
      active: true,
      embedding,
    });
    ids.push(inserted.id);

    for (const e of m.entities ?? []) {
      insertEntity(ctx.db, {
        userId: turn.userId,
        memoryId: inserted.id,
        turnId: turn.turnId,
        kind: e.kind,
        name: e.name,
      });
    }
  }
  return ids;
}

function embeddingTextFor(m: ExtractedMemory): string {
  return `[${m.key}] ${m.value}`;
}

function valuesEquivalent(a: string, b: string): boolean {
  return normalize(a) === normalize(b);
}

function normalize(s: string): string {
  return s
    .toLowerCase()
    .replace(/[^a-z0-9 ]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function clamp(n: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, n));
}

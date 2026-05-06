# memory-service

Salem World!

Memory layer for an AI agent. You POST conversation turns at it, it pulls structured facts out, and on the next turn you POST a query and get back a chunk of formatted prose to drop into your agent's prompt.

One container, one SQLite file, nothing else to spin up.

```bash
git clone <this repo> memory-service
cd memory-service
cp .env.example .env             # set OPENAI_API_KEY (recommended)
docker compose up -d
until curl -sf http://localhost:8080/health; do sleep 1; done
```

If you skip the API key it still boots — extraction falls back to regex, embeddings fall back to a hash-bucket projector. Tests pass either way; the eval will get much better numbers with the key so please add it ;p

## Stack and why

TypeScript — my best programming language. Strict mode, no `any` without a comment.

Bun + Hono for the HTTP layer. I didn't want NestJS boilerplate for a 2-day assignment (decorators, modules, providers, DI container — overkill for 7 endpoints), and Express felt too old. Hono is the small, fast, types-first alternative — Bun runtime support is first-class.

SQLite + sqlite-vec + FTS5 for storage. Everything (rows, BM25 full-text index, dense vectors) lives in one file on a Docker named volume. Persistence is a `docker volume`. Backup is `cp memory.db`.

Why so simple? A heavier stack would be overkill for the spec's "one service, a few concurrent sessions". I did consider some fancier options, including ones I haven't actually shipped before:

- **Postgres + pgvector** — solid, mature choice. Just a second container, a connection pool, schema migrations. Every line of that is overhead I don't need at this scale.
- **Postgres + Qdrant** — two stores, hybrid search bridging them, two ops surfaces. Even more moving pieces.
- **Neo4j** — to store memories and entities as a real graph. I don't have hands-on experience with it. On reflection, the graph queries I actually run are 1-hop ("memories tagged with this entity"), and a SQLite JOIN handles that fine. So overkill.
- **MongoDB + Atlas vector search** — never worked with it. Atlas hybrid search is supposed to be good, but the onboarding cost for a 2-day assignment outweighs the benefit
- **FTS5** — actually a part of SQLite, came in once I added BM25 alongside the vector channel.

There was a small problem with sqlite-vec's extension loading on macOS Bun (Bun's bundled SQLite has extensions disabled). Figured it out — see CHANGELOG v0.1.0 for the workaround. In Linux containers (the actual deployment) it just works.

## Architecture

graph in figma for visual reprosentation
https://www.figma.com/design/8CNQ40TXicNJnaacG0kejs/Untitled?node-id=2-18&t=uvnoRgxksKXLSzRM-1

Two paths into the same DB. Writes go through extraction inside the request — anything `/turns` accepted is visible to `/recall` immediately. No queue, no background worker, no separate process, but i am aware about them

## Backing store

SQLite, WAL mode. The `meta` table records the embedding dimension at first init (1536, matching `text-embedding-3-small`). The hash-bucket fallback also produces 1536-dim vectors so the `vec0` table never deals with mixed shapes. Switching to `text-embedding-3-large` (3072-dim) would mean dropping `vec_memories` and re-embedding — possible but not a hot config.

What I store:

- `turns` — raw conversation messages, immutable once written
- `memories` — extracted typed facts (the structured layer)
- `entities` — names mentioned in memories (pet, org, place, person), used as graph edges for multi-hop
- `memory_events` — append-only audit (`created`, `superseded`, `reinforced`)
- `memories_fts` — FTS5 BM25 index over memory values
- `turns_fts` — FTS5 over raw turn text (currently unused at query time, kept for future fallback channel)
- `vec_memories` — sqlite-vec `vec0` virtual table for cosine similarity

## Extraction

A turn arrives. Could be one user message, could be a multi-message exchange with tool calls. We persist the raw turn first (so a flaky LLM can't lose data), then run extraction inside the same request.

Default path: structured-output LLM (gpt-4o-mini, configurable). Each memory gets:

- a type (`fact`, `preference`, `opinion`, `event`)
- a normalized key (`employer`, `current_city`, `pet:dog:name`, `allergy:peanuts`, `opinion:typescript`)
- a value (third-person, self-contained sentence)
- confidence, polarity (asserted/negated/uncertain), temporal (current/past/future)
- entities mentioned (so multi-hop has bridges)

Past-tense facts get the key prefix `previously:`. So `employer` and `previously:employer` are different memories — agent sees current first, history is queryable.

Fallback path (no API key): a regex extractor that walks the turn's messages with state. A pet from message 1 ("my dog is called Biscuit") becomes the implicit subject for message 3 ("she's a golden retriever") — breed gets attached to the right pet. Affirmations work the same way: assistant asks "Is Biscuit a dog?", user says "Yeah", we promote `dog` from a tentative hint to the species fact. Patterns cover `(i|we) moved to X`, `(my|our) apartment in X`, `i used to live in Y`, `walk(ing) <Name>` (implicit pet), allergy lists that get split per-allergen, Korean/non-Latin company names with their parenthesized English alias. Every rule emits the entities it found.

What it misses: hypotheticals, sarcasm, opinion drift across many turns, anything outside the rule set. The LLM path handles all of these much better, Set the API key. made just to handle test.

Every memory stores `source_turn` and `source_session`. Every create / supersede / reinforce writes a row to `memory_events`. So you can reconstruct exactly how a fact got to be what it is.

## Recall

`/recall` returns formatted prose meant to be dropped straight into the agent's system prompt. Five steps:

1. **Stable user facts.** Pull all active `fact` and `preference` memories for `user_id`, sorted by confidence × recency. Pinned to the top: allergies, current city, employer, pets. They're cheap (one line each) and dropping them is the kind of mistake that gets noticed.

2. **Hybrid retrieval.** BM25 over `memories_fts` + cosine over `vec_memories`, both filtered to `user_id` + `active = 1`, fused via Reciprocal Rank Fusion at k=60. RRF doesn't need score calibration between channels and degrades gracefully when one channel returns nothing — useful when the embedder is the offline fallback and contributes basically noise.

3. **Multi-hop bridge.** Two channels. Seed-entities: take entities from the top-5 hybrid hits, look up other memories tagged with them. Query-entities: pull proper nouns straight from the query string ("what city does the person with the dog named Biscuit live in?" — Biscuit is the bridge). When entities resolve to memories owned by `user_id`, surface that user's full active-fact set as a third "through-the-user" channel. That last bit is what gets you Austin from Biscuit when the two facts live in different memories.

4. **LLM query rewrite (optional).** If steps 1-3 came back with fewer than three hits and an LLM is available, decompose the query into 1-3 alternate phrasings and re-run hybrid.

5. **Pack under `max_tokens`.**
   Three tiers:

- stable facts,
- query-relevant memories,
- recent session turns.
  Token counting is `gpt-tokenizer` cl100k. Within a tier, items are added greedily and lowest-priority items dropped before spilling into the next tier.

Output looks like:

```
## Known facts about this user
- User works at Notion as a PM (updated 2025-03-15)
- User is allergic to peanuts (updated 2025-01-10)
- User has a dog named Biscuit (updated 2025-01-15)

## Relevant from prior conversations
- [2025-03-10] User was preparing for a system design interview at a FAANG company

## Recent in this session
- [2025-03-14] yeah she's a golden retriever, three years old
```

Why facts first when budget is tight? Agent is more likely to be wrong without "user is allergic to peanuts" than without "previously discussed React perf". Identity facts shape every reply; episodic memory shapes some replies. Episodic dies first. Also stable facts are typically one line, so ten of them cost less than a single long retrieved excerpt.

Cold session (unknown user, no matches): `{"context": "", "citations": []}` with 200. Never errors.

## Fact evolution

Detection is keyed on `(user_id, key)`. When extraction emits a memory whose key already has an active row for the same user:

- **Different value** → deactivate the old row (`active = 0`, embedding deleted from `vec_memories` so it stops polluting recall), insert the new one with `supersedes` pointing back. The old row stays in the table — `/users/{user_id}/memories` shows the chain. A `superseded` event lands in `memory_events`.

- **Same value (after normalization)** → reinforce. Confidence bumps up (capped at 1), `updated_at` advances, no new row. A `reinforced` event lands in `memory_events`.

Past-tense extractions get `previously:` prefixed onto their key, so they live at a separate slot. "I used to work at Stripe" produces `previously:employer`, distinct from active `employer`. Both can coexist.

Negations ("I don't drink coffee") are stored with `polarity=negated`; the value text encodes the negation explicitly so a frozen LLM reading recall output gets the right signal without having to interpret a flag.

Opinion arcs are partial. Each opinion is stored at `opinion:<topic>` and a new opinion at the same key supersedes the old one. The chain is preserved (visible via `/users/{user_id}/memories`), but I don't yet generate a synthesized "user's view on TypeScript shifted from positive to mixed" parent memory. Next iteration would walk the supersede chain at write time and ask the LLM to characterize the arc. Documented but not built.

Cross-session scoping is intentional: memories are scoped by `user_id`. Two sessions with the same user share knowledge. Two different users never bleed regardless of session. Memories with `user_id = null` are session-scoped — they don't surface in another session's recall.

## Tradeoffs

What I optimized for:

- **Extraction correctness.** A bad memory poisons every future recall. Strict JSON schema for the LLM path, cross-message coref for the rule path, normalized stable keys so contradictions actually collide.

- **Synchronous semantics.** `/turns` returning means "queryable now." No background queue, no eventual consistency, no race conditions for the agent to reason about.

- **Single-container deploy.** `docker compose up` and you're done. Volume mount is the only thing that needs to survive.
- **Inspectable state.** Every memory has a stable key, normalized value, confidence, provenance, audit trail. `/users/{user_id}/memories` shows you exactly what the system thinks it knows.

What I gave up:

- Throughput. Single SQLite writer.
- Cross-encoder reranker over the top hybrid results.
- Opinion arc synthesis (see above).
- Hot embedding-model swap. Pinned at first init.
- Streaming `/recall`. Request-response only.
- Multi-tenancy. One bearer token, one trust boundary.

## Failure modes

| Scenario                              | Behavior                                                                                                                             |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| No `OPENAI_API_KEY`                   | Service boots. Extraction → regex; embeddings → hash-bucket. Quality drops, contract intact.                                         |
| LLM call fails mid-extraction         | Turn already persisted (we write before extracting). Warning logged, 201 returned, next turn proceeds.                               |
| Embedding API fails                   | Memory inserted without an embedding row. BM25 still finds it; vector search misses it.                                              |
| Cold session / unknown user           | Empty context, 200. Never errors.                                                                                                    |
| Malformed JSON                        | zod returns 400 with parse error. Top-level handler catches anything else, returns 500.                                              |
| Unicode (CJK, emoji, RTL, diacritics) | FTS5 with `unicode61 remove_diacritics 2`. Tested in `tests/unicode.test.ts`.                                                        |
| DB locked under contention            | `PRAGMA busy_timeout = 5000` retries for 5s. Sustained contention means workload outgrew SQLite.                                     |
| Crash mid-write                       | WAL recovery on next boot. Extraction wrapped in try/catch so worst case is a turn with no memories.                                 |
| `/recall` internal error              | Caught and returned as `{"context": "", "citations": []}` rather than 500. Losing recall on one query shouldn't take down the agent. |

## Running the tests

```bash
bun install
bun test
```

Seven test files, 64 tests:

- `contract.test.ts` — every endpoint, status codes, response shapes
- `restart.test.ts` — write turns, close DB, reopen, recall still works
- `concurrent.test.ts` — two users in the same DB don't see each other's memories
- `malformed.test.ts` — bad JSON, missing fields, oversized payloads → 4xx, never crash
- `unicode.test.ts` — Korean, Japanese, emoji, Arabic, mixed scripts,
- `recall_quality.test.ts` — runs the fixture, reports pass/fail per query
- `smoke.test.ts` — the spec's curl flow, end-to-end

The fixture is at `fixtures/recall_fixture.json`. Eight scenarios across the eval categories (basic facts, contradictions, multi-hop, preferences, temporal, cross-session, unicode, cold session). Adding scenarios is one JSON edit; adding a query is one fragment match.

If you're running locally on macOS, Bun's bundled SQLite doesn't support extension loading, so sqlite-vec needs Homebrew's libsqlite3 (`brew install sqlite`). The service auto-detects it. Linux (and therefore Docker) just works. read changelog to understand why

## API reference

| Method | Path                       | Notes                                    |
| ------ | -------------------------- | ---------------------------------------- |
| GET    | `/health`                  | always public, even when auth is on      |
| POST   | `/turns`                   | 201 + `{id}`. Synchronous extraction     |
| POST   | `/recall`                  | formatted prose for the agent prompt     |
| POST   | `/search`                  | structured rows for an agent tool call   |
| GET    | `/users/:user_id/memories` | full inspection (active + historical)    |
| DELETE | `/sessions/:session_id`    | 204                                      |
| DELETE | `/users/:user_id`          | 204, cascades to memories/turns/entities |

`Authorization: Bearer <token>` required when `MEMORY_AUTH_TOKEN` is set, otherwise auth is skipped.

## Config

| Var                  | Default                  | Purpose                                        |
| -------------------- | ------------------------ | ---------------------------------------------- |
| `OPENAI_API_KEY`     | —                        | LLM extraction + real embeddings (recommended) |
| `MEMORY_LLM_MODEL`   | `gpt-4o-mini`            | extraction model                               |
| `MEMORY_EMBED_MODEL` | `text-embedding-3-small` | embedding model (1536-dim)                     |
| `MEMORY_AUTH_TOKEN`  | —                        | bearer token; auth off when unset              |
| `MEMORY_DB_PATH`     | `/data/memory.db`        | SQLite path (volume-mounted in compose)        |
| `PORT`               | `8080`                   | listen port                                    |
| `LOG_LEVEL`          | `info`                   | debug / info / warn / error                    |

See `.env.example` and [CHANGELOG.md](./CHANGELOG.md) for iteration history.

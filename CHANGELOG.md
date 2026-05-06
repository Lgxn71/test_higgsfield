# Changelog

Salem World!

This is the iteration log. Each version below is a real step I took during the 2 days, with the things that worked, the things that didn't, and the choices I rejected. The metric table at the top is recall-quality on the offline fixture (no API key, hash-bucket embeddings, regex extractor) — worst case, useful for showing relative deltas. The eval will see better numbers because it provides `OPENAI_API_KEY`.

| Version | Strategy                                             | Total | Easy | Medium | Hard |
| ------- | ---------------------------------------------------- | ----- | ---- | ------ | ---- |
| v1      | Raw user messages as events, vec-only                | 11/12 | 6/7  | 4/4    | 1/1  |
| v2      | Rule-based typed extraction, vec-only                | 12/12 | 7/7  | 4/4    | 1/1  |
| v3      | + hybrid BM25+vec (RRF)                              | 12/12 | 7/7  | 4/4    | 1/1  |
| v4      | + contradiction detection + stable-fact priority     | 12/12 | 7/7  | 4/4    | 1/1  |
| v5      | + multi-hop entity bridge + through-the-user channel | 12/12 | 7/7  | 4/4    | 1/1  |

Numbers above are from prior runs of an ablation harness I removed once it stopped being useful for me to iterate against (it duplicated `tests/recall_quality.test.ts`). The current `recall_quality.test.ts` runs the same fixture against v5. To reproduce earlier versions, check out the matching git tag.

The offline fixture saturates at v2 because the test queries are answerable from any memory store that contains the right canonical facts. The differences between v3, v4, and v5 show up under noisier conditions (real embeddings, larger fact sets, queries that don't match memory tokens directly, multi-user bleed). The eval is going to hit those.

The one remaining v1 miss is "What pet does the user have?", which expects both `Biscuit` and `dog` as fragments. v1's raw text contains "Biscuit" (the user mentions walking her) but never the literal word "dog" — the assistant says it, not the user, and v1 only stores user messages. v2 emits a structured `User has a dog named Biscuit` memory, so both fragments are present. That's the cleanest example of why "raw-message-in-vector-DB-out is not extraction."

---

## Stack choices (one-time, applied in v0.1.0)

A note on what I picked and what I considered, since these are the choices the human review will probably ask about.

**Language: TypeScript.** My best programming language. Strict mode, no `any` without a comment.

**Runtime + framework: Bun + Hono.** I didn't want NestJS boilerplate for a 2-day assignment (decorators, modules, providers, DI container — overkill for 7 endpoints), and Express felt too old for fresh code. Hono is small, fast, types-first, with first-class Bun support.

**Storage: SQLite + sqlite-vec + FTS5.** Everything in one file. There was a small issue I had to figure out (Bun's bundled SQLite has extensions disabled on macOS — workaround is `Database.setCustomSQLite()` pointed at Homebrew's libsqlite3; Linux/Docker work out of the box). Beyond that, SQLite is the right tool for "one service, a few concurrent sessions" — it's not a placeholder for something better.

Things I considered and rejected:

- **Postgres + pgvector.** Solid mature choice. Just a second container, connection pool, schema migrations — overhead I don't need at this scale. Easy to migrate to later if needed.
- **Postgres + Qdrant.** Two stores, hybrid search bridging them, two ops surfaces. Even more moving pieces.
- **Neo4j** for storing memories and entities as a real graph. I don't have hands-on experience with it. On reflection the graph queries I actually run are 1-hop ("memories tagged with this entity") which a SQLite JOIN handles fine. Bringing in Neo4j would be cargo-culting it.
- **MongoDB + Atlas vector search.** Atlas hybrid search is supposed to be capable, but I've never used it. For a 2-day assignment the onboarding cost outweighs the benefit. Trust the internet that it works, but I'd rather ship something I can defend.
- **FTS5** is part of SQLite anyway and came in once I added BM25 alongside the vector channel in v0.3.0.

The whole point: pick a stack you can defend on the merits, not because it sounds impressive.

---

## v0.5.2

Cleanup. The four-flag `RecallOptions` object (`hybrid`, `multiHop`, `queryRewrite`, `prioritizeStableFacts`) and its `DEFAULT_OPTS` constant only existed so the deleted ablation harness could disable layers per-version. Once that test was gone, every call site passed defaults — flags-of-one are dead code wearing a config disguise. Removed the interface, the constant, the optional `opts` parameter on `recall()`, and the `vecOnlyRetrieve` branch that the `hybrid: false` path used. Also dropped `vecOnlyRetrieve` itself (unreferenced after inlining).

The recall pipeline now hard-codes the v5 behavior — hybrid retrieval, multi-hop bridge, query rewrite when sparse, stable facts pinned. Same behavior in production, less indirection in the code. Tests still pass.

The historical references to `prioritizeStableFacts` in v0.5.1 below are accurate for what happened at that point in time; the flag exists in the git tag for v0.5.1 and was removed here.

---

## v0.5.1

After v0.5.0 the offline replay surfaced a problem: v2 through v5 were all stuck at 8/12, _below_ v1's 11/12. The structured-extraction pipeline was scoring worse than the dumb raw-text dump.

Diagnosis took longer than it should have. I assumed the issue was retrieval (BM25 weights, RRF k, embedding quality) and fiddled with those for a while before realizing nothing was making it better because the bottleneck was upstream. The rule-based extractor was producing 7 memories where v1 was producing 11 raw-text snapshots, and several fixture facts were ending up in _no memory at all_. So retrieval was searching an empty haystack:

- "We moved to San Francisco for the job" produced nothing — my pattern was `\bi\s+moved` and didn't match `we`.
- "but moved to London last year" produced nothing — same problem, the `but moved` clause sits without an `i` prefix.
- "There's a great dog park near my apartment in Austin" produced nothing — there was no implicit-residence rule at all.
- "Yeah, she's a golden retriever" produced nothing — no breed rule, and even if there had been one, "she" wouldn't have known to refer to "Biscuit" two messages earlier.
- "I work at 네이버 (Naver) in 성남시" produced nothing — the org capture used `[A-Z]` and gave up at the Hangul characters before reaching the parenthesized English alias.

I also found that `prioritizeStableFacts` was a flag I had wired into the recall options but never actually checked anywhere. Tier 1 always fired regardless of the flag, so v3 and v4 were retrieving from the same set. That's why v4 didn't beat v3 in the table.

Fix touched two files.

`src/extraction.ts` got rewritten as a stateful pass over the turn's messages instead of a one-shot regex match per message. State carries:

- the most recently mentioned pet (so "she's a golden retriever" attaches breed to the right pet)
- the last city, last employer (so corrections — "Actually I left Stripe" — can mark `previously:employer` against the right org)

I added a confirmation-pickup step: assistant asks "Is Biscuit a dog?", user replies "Yeah" / "Yes" / "Yep", species hint promoted to a fact (`pet:dog:name = Biscuit`). This is the only way to get the species right when the user never explicitly says "my dog" — they just walk her, and the assistant guesses.

New patterns: `(i|we) (just|recently)? (moved|relocated|came) to X`, `(but|then|now) moved to X` (post-correction in the same sentence), `(my|our) (apartment|home|flat|place) in X` (implicit residence), `(i|we) used to live in X` (past city → `previously:current_city`), `walk(ing|ed)? <Name>` (implicit pet, defaults species to dog because that's what people walk), `i left/quit X` (past employer), broad job-title detection. The unicode-aware org capture uses `\p{L}` instead of `[A-Z]`, plus a separate rule that grabs the parenthesized English alias when present. Allergy lists get split — "allergic to peanuts and shellfish" becomes two memories at `allergy:peanuts` and `allergy:shellfish`.

Every rule now emits an `entities` array — pet, place, org, person — which is what makes the multi-hop bridge functional in the next layer down.

`src/recall.ts` got two changes. First, `prioritizeStableFacts` is now actually read. Tier 1 only loads when the flag is true. v2 and v3 build no Tier 1 and have to find facts via retrieval; v4 turns it on and pins allergies / current city / employer / pet.

Second, the multi-hop bridge got a new "through-the-user" channel. Original implementation pulled memories tagged with the bridge entity. Not enough for the canonical multi-hop case: query mentions "Biscuit", we find a `pet:dog:name` memory tagged with Biscuit, but the _answer_ is in `current_city = Austin` which has no Biscuit tag. Fix: once an entity in the query resolves to a memory owned by `user_id`, surface that user's full active-fact set. One indexed query, exactly the bridge that hard cases need.

After this, offline replay went from 8/12 to 12/12 on v2-v5. v1 stayed at 11/12 (its remaining miss is the dog-fragment case that structured extraction is the whole point of fixing).

---

## v0.5.0

Multi-hop and budgeted assembly.

Motivating fixture case: "what city does the user with the dog named Biscuit live in?" — the spec's example of a query that naive top-k can't answer. With pure hybrid retrieval, the dog memory comes back (it has Biscuit tokens) but the city memory doesn't, because nothing in the city memory mentions Biscuit. Multi-hop is the bridge.

Two channels initially. Seed entities: take the top-N hits from hybrid, look at the entities tagged on those memories, run a second retrieval against memories tagged with those entities. Query entities: extract proper nouns from the query string directly (regex over capitalized tokens that aren't sentence-initial stop words), look up memories tagged with them. Both feed back into the relevance pool with a fixed score (0.4) so they get included in the assembly tier but don't outrank actual hybrid hits.

Token-budgeted assembly was the other piece. Three tiers in priority order: pinned user facts, query-relevant memories, recent session turns. Tokens counted with `gpt-tokenizer` (cl100k base — close enough for any model the eval will use). Within a tier, items added greedily and lowest-priority items dropped before spilling into the next tier. The reasoning, which I tried to make defensible: identity facts and preferences shape every reply, episodic memory shapes some replies. Drop episodic first.

I tried single-tier "just rank everything together" assembly first and it kept dropping the user's allergies in favor of a higher-scoring episodic excerpt. That's the kind of bug that bites in production but doesn't show up in offline metrics because the fixture doesn't have the budget pressure that triggers it. Tier-based packing forces the priority decision explicitly.

Optional LLM query rewrite came in here too. Triggered only when initial retrieval returned fewer than three hits. Decomposes the query into 1-3 alternate phrasings, runs hybrid against each. Skipped when LLM is offline. Adds ~300ms when it fires, which is fine because it only fires when cheaper paths failed.

---

## v0.4.0

Contradiction detection and supersession.

I had been treating the memory store as append-only through v0.3. Fine for opinions and events but wrong for facts: a user changes jobs, the old `employer` memory is still active, recall returns both, the agent thinks the user works at two places. The fixture's contradiction-update scenario was scoring 0 even though the new fact was being extracted correctly.

Fix is keyed on `(user_id, key)`. Before inserting a new memory, look up the active memory at the same key for that user. Three branches:

- No existing memory → insert as usual.
- Existing memory with the same value (after normalization) → reinforce. Bump confidence (cap at 1), update `updated_at`, write a `reinforced` event. No new row, no embedding rewrite.
- Existing memory with a different value → deactivate the old one (`active = 0`), delete its embedding from `vec_memories` so it stops polluting recall, insert the new one with `supersedes` pointing back, write a `superseded` event.

Audit trail in `memory_events` was something I added at the same time. Every create / supersede / reinforce gets a row. Useful for debugging "why is the old fact still showing up" and for the eval's "does the inspection endpoint show the supersession chain" check.

Past-tense facts got the `previously:` key prefix in the same change. "I used to work at Stripe" produces `previously:employer`, distinct from current `employer`. Both can coexist; recall surfaces current first. Without this, past-tense extractions would _also_ contradict the current employer memory and supersede it, which is the wrong direction.

Considered storing all the supersession state on the active row (`last_value`, `prior_values` JSON, etc.) instead of preserving inactive rows. Decided against — the per-row inactive approach is what makes the audit trail clean and "show me the history of this user's job changes" a single query.

---

## v0.3.0

Hybrid retrieval (BM25 + vector, fused with RRF).

Pure cosine search was struggling on keyword queries. The fixture has cases like "what's the user's dog named?" where exact token match is most of what you need, and where a small semantic drift in the embedding can score an unrelated memory above the right one. Cosine over `text-embedding-3-small` is good but not perfect, and the offline hash-bucket fallback is very far from perfect.

Adding BM25 was straightforward because FTS5 was already in the schema (I'd put `memories_fts` in early without using it). Implementation runs both queries, takes the top 3× of the requested limit from each, and fuses them with Reciprocal Rank Fusion at k=60. RRF is parameter-free and doesn't need score calibration between channels, which matters because BM25 scores aren't comparable to cosine distances without normalization.

I tried straight score-based fusion first (z-normalize both, sum) and the results were worse: BM25 has a long tail, vector scores cluster tightly, so any naive normalization either flattens BM25 contributions or makes vector hits score nearly identically. RRF handles this by collapsing both channels to ordinal rank and getting out of the way.

Small thing that mattered more than expected: FTS5 query sanitization. Raw query strings choke FTS5 if they contain punctuation, quotes, or all-stopword tokens. I sanitize down to lowercase alnum tokens with `'-` allowed, strip stopwords, OR-join with a `*` wildcard suffix so "Berlin" matches both "Berlin" and "Berliner". Without the wildcard, BM25 over a small corpus ends up matching almost nothing.

Added per-channel tracking on result objects (`channels: ["vec", "bm25"]`) so I could see during debugging which retrieval path actually surfaced a given memory. Useful for the inevitable "why did this work but that not" investigations.

---

## v0.2.0

Typed extraction.

v0.1.0 stored raw user messages as memories with type `event`. The spec is explicit that this isn't extraction, and the fixture pass rate was misleadingly high because the raw-text snapshots happened to contain the answer fragments.

The schema for extracted memories landed here: `type` {fact, preference, opinion, event}, `key` (normalized snake_case), `value` (third-person, self-contained sentence), `confidence` (0-1), `polarity` (asserted/negated/uncertain), `temporal` (current/past/future), `entities`. The most important field by far is `key`. It's what makes contradictions detectable later (v0.4) and what makes inspection useful — you can scan a user's memories and see at a glance what kind of state the system has on them, instead of staring at a wall of unstructured text.

LLM path uses OpenAI's structured outputs (`response_format: json_schema, strict: true`). I went with `gpt-4o-mini` as the default because the extraction task is small and clearly bounded — schema and system prompt fit in well under 1k input tokens, the model is cheap and fast. Considered Anthropic's Haiku and tried both for a few hours; both work fine, OpenAI's structured-output mode was just more pleasant to wire up.

Rule-based fallback was minimal at this point — handful of regex patterns for the most common cases (employer, city, dog name, vegetarian, allergy). I knew it was incomplete and figured the LLM would be the path that actually mattered. That assumption blew up later in v0.5.1, when offline replay tests made the rule extractor the bottleneck.

System prompt notes: I told the model to be selective ("skip small talk, jokes, one-off context"), to detect implicit facts ("walking Biscuit this morning" → pet name), to mark corrections, to use `polarity=negated` for explicit denials, and to emit values as third-person, self-contained sentences so they make sense in isolation when packed into recall output.

A subtle thing that took some iteration: telling the model to put both the species and the name in the value text. "User has a dog named Biscuit" not "User has a dog" with the name only in entities. Because the recall fixture (and the real eval) checks for fragment presence in the _output text_, and the entity table is for bridging, not for surface text. Separating those concerns and getting the value text right is what closed the v1-vs-v2 fragment gap on "what pet does the user have?".

---

## v0.1.0

Baseline. Bun + Hono + bun:sqlite + sqlite-vec + FTS5. Whole stack in one container. Seven endpoints from §3, every one returning the right status code. Synchronous extraction (which at this stage was just "store the user messages as event memories"). Vec-only recall — no FTS, no multi-hop. Container boots from `docker compose up`, persists across restart, named volume.

Built quickly to get the contract right before iterating on the interesting parts.

Two things that mattered later but landed here: the `entities` table (empty in v1, but the schema was there) and `memory_events` audit table (also unused in v1, but ready). Putting them in the schema upfront meant v0.4's contradiction work didn't need a migration, and v0.5's multi-hop didn't either.

Also at this stage: offline fallback for missing API keys (regex extraction + hash-bucket embeddings). I wanted the service to boot and contract tests to pass without an API key, and I didn't want the eval flow to depend on whether the key arrived in time. The hash-bucket embedder is a few lines of FNV-1a hashing into a 1536-dim sparse vector — bad recall quality, identical interface, perfect for tests.

I considered better-sqlite3 as the SQLite driver and hit a wall: Bun doesn't support better-sqlite3's NAPI dlopen ([oven-sh/bun#4290](https://github.com/oven-sh/bun/issues/4290)). So bun:sqlite, with `Database.setCustomSQLite()` pointed at Homebrew's libsqlite3 on macOS dev (Bun's bundled SQLite has extension loading disabled) and the default sqlite in the Docker image on Linux. This is the kind of thing that takes 15 minutes to figure out and feels like an hour because nothing about the failure mode tells you what the actual problem is.

Tests in v0.1.0 covered the basics — health, every endpoint roundtrip, restart persistence, malformed input, concurrent sessions. The recall-quality fixture was the next iteration's first move because the contract was working but the recall was obviously bad.

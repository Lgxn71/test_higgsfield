import { z } from "zod";

const Role = z.enum(["user", "assistant", "tool", "system"]);

export const MessageSchema = z.object({
  role: Role,
  content: z.string(),
  name: z.string().nullish(),
});

export const TurnRequestSchema = z.object({
  session_id: z.string().min(1).max(512),
  user_id: z.string().nullish(),
  messages: z.array(MessageSchema).min(1),
  timestamp: z.string().refine((s) => !Number.isNaN(Date.parse(s)), {
    message: "timestamp must be ISO-8601",
  }),
  metadata: z.record(z.string(), z.unknown()).optional().default({}),
});
export type TurnRequest = z.infer<typeof TurnRequestSchema>;

export const TurnResponseSchema = z.object({ id: z.string() });
export type TurnResponse = z.infer<typeof TurnResponseSchema>;

export const RecallRequestSchema = z.object({
  query: z.string().max(8192),
  session_id: z.string(),
  user_id: z.string().nullish(),
  max_tokens: z.number().int().min(16).max(16384).default(1024),
});
export type RecallRequest = z.infer<typeof RecallRequestSchema>;

export const CitationSchema = z.object({
  turn_id: z.string(),
  score: z.number(),
  snippet: z.string(),
});
export type Citation = z.infer<typeof CitationSchema>;

export const RecallResponseSchema = z.object({
  context: z.string(),
  citations: z.array(CitationSchema),
});
export type RecallResponse = z.infer<typeof RecallResponseSchema>;

export const SearchRequestSchema = z.object({
  query: z.string().min(1).max(8192),
  session_id: z.string().nullish(),
  user_id: z.string().nullish(),
  limit: z.number().int().min(1).max(100).default(10),
});
export type SearchRequest = z.infer<typeof SearchRequestSchema>;

export const SearchResultSchema = z.object({
  content: z.string(),
  score: z.number(),
  session_id: z.string(),
  timestamp: z.string(),
  metadata: z.record(z.string(), z.unknown()),
});
export type SearchResult = z.infer<typeof SearchResultSchema>;

export const SearchResponseSchema = z.object({
  results: z.array(SearchResultSchema),
});
export type SearchResponse = z.infer<typeof SearchResponseSchema>;

export const MemoryTypeSchema = z.enum(["fact", "preference", "opinion", "event"]);
export type MemoryType = z.infer<typeof MemoryTypeSchema>;

export const MemorySchema = z.object({
  id: z.string(),
  type: MemoryTypeSchema,
  key: z.string(),
  value: z.string(),
  confidence: z.number(),
  source_session: z.string().nullable(),
  source_turn: z.string().nullable(),
  created_at: z.string(),
  updated_at: z.string(),
  supersedes: z.string().nullable(),
  active: z.boolean(),
});
export type Memory = z.infer<typeof MemorySchema>;

export const MemoriesResponseSchema = z.object({
  memories: z.array(MemorySchema),
});
export type MemoriesResponse = z.infer<typeof MemoriesResponseSchema>;

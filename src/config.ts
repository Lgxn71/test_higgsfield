const EMBED_DIMS: Record<string, number> = {
  "text-embedding-3-small": 1536,
  "text-embedding-3-large": 3072,
};

export interface Settings {
  dbPath: string;
  openaiKey: string | null;
  llmModel: string;
  embedModel: string;
  embedDim: number;
  authToken: string | null;
  port: number;
  logLevel: "debug" | "info" | "warn" | "error";
}

export function loadSettings(): Settings {
  const embedModel = process.env.MEMORY_EMBED_MODEL ?? "text-embedding-3-small";
  return {
    dbPath: process.env.MEMORY_DB_PATH ?? "./data/memory.db",
    openaiKey: process.env.OPENAI_API_KEY?.trim() || null,
    llmModel: process.env.MEMORY_LLM_MODEL ?? "gpt-4o-mini",
    embedModel,
    embedDim: EMBED_DIMS[embedModel] ?? 256,
    authToken: process.env.MEMORY_AUTH_TOKEN?.trim() || null,
    port: Number(process.env.PORT ?? 8080),
    logLevel: (
      process.env.LOG_LEVEL ?? "info"
    ).toLowerCase() as Settings["logLevel"],
  };
}

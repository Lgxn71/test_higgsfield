import OpenAI from "openai";

import type { Settings } from "./config.ts";
import { log } from "./log.ts";

export interface LlmClient {
  readonly name: string;
  json<T>(args: {
    system: string;
    user: string;
    schema: Record<string, unknown>;
    schemaName: string;
    temperature?: number;
    maxTokens?: number;
  }): Promise<T>;
}

class OpenAILlm implements LlmClient {
  readonly name: string;
  private client: OpenAI;
  private model: string;

  constructor(client: OpenAI, model: string) {
    this.client = client;
    this.model = model;
    this.name = `openai:${model}`;
  }

  async json<T>(args: {
    system: string;
    user: string;
    schema: Record<string, unknown>;
    schemaName: string;
    temperature?: number;
    maxTokens?: number;
  }): Promise<T> {
    const resp = await this.client.chat.completions.create({
      model: this.model,
      temperature: args.temperature,
      max_tokens: args.maxTokens,
      messages: [
        { role: "system", content: args.system },
        { role: "user", content: args.user },
      ],
      response_format: {
        type: "json_schema",
        json_schema: {
          name: args.schemaName,
          schema: args.schema,
          strict: true,
        },
      },
    });
    const content = resp.choices[0]?.message?.content ?? "{}";
    try {
      return JSON.parse(content) as T;
    } catch (err) {
      log.warn("llm json parse failed", { err: String(err), content });
      throw err;
    }
  }
}

export function buildLlm(settings: Settings): LlmClient | null {
  if (!settings.openaiKey) {
    log.warn(
      "no OPENAI_API_KEY — extraction will use rule-based fallback only",
    );
    return null;
  }
  const client = new OpenAI({ apiKey: settings.openaiKey });
  return new OpenAILlm(client, settings.llmModel);
}

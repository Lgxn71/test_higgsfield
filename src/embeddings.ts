import OpenAI from "openai";

import type { Settings } from "./config.ts";
import { VEC_DIMENSIONS } from "./db.ts";
import { log } from "./log.ts";

export interface Embedder {
  readonly name: string;
  readonly dim: number;
  /** Embed many strings. Returns Float32Array per input, all of length `dim`. */
  embedBatch(texts: string[]): Promise<Float32Array[]>;
}

// OpenAI embedder better choice for production
class OpenAIEmbedder implements Embedder {
  readonly name: string;
  readonly dim = VEC_DIMENSIONS;
  private client: OpenAI;
  private model: string;

  constructor(client: OpenAI, model: string) {
    this.client = client;
    this.model = model;
    this.name = `openai:${model}`;
  }

  async embedBatch(texts: string[]): Promise<Float32Array[]> {
    if (texts.length === 0) return [];
    const trimmed = texts.map((t) =>
      t.length > 30000 ? t.slice(0, 30000) : t || " ",
    );
    const resp = await this.client.embeddings.create({
      model: this.model,
      input: trimmed,
      dimensions: this.dim,
    });
    return resp.data.map((d) => Float32Array.from(d.embedding));
  }
}

// offline fallback for when OpenAI is not available or api key is not set
class HashBucketEmbedder implements Embedder {
  readonly name = "hash-bucket(offline)";
  readonly dim = VEC_DIMENSIONS;

  async embedBatch(texts: string[]): Promise<Float32Array[]> {
    return texts.map((t) => this.embedOne(t));
  }

  private embedOne(text: string): Float32Array {
    const v = new Float32Array(this.dim);
    const tokens = (text || " ").toLowerCase().match(/[a-z0-9]+/g) ?? [];
    for (const tok of tokens) {
      let h = 2166136261 >>> 0; // FNV-1a
      for (let i = 0; i < tok.length; i++) {
        h ^= tok.charCodeAt(i);
        h = Math.imul(h, 16777619) >>> 0;
      }
      v[h % this.dim]! += 1;
    }
    let n = 0;
    for (let i = 0; i < this.dim; i++) n += v[i]! * v[i]!;
    const inv = n > 0 ? 1 / Math.sqrt(n) : 0;
    if (inv) for (let i = 0; i < this.dim; i++) v[i]! *= inv;
    return v;
  }
}

export function buildEmbedder(settings: Settings): Embedder {
  if (settings.openaiKey) {
    const client = new OpenAI({ apiKey: settings.openaiKey });
    return new OpenAIEmbedder(client, settings.embedModel);
  }
  log.warn("no OPENAI_API_KEY — embeddings degraded to hash-bucket", {
    impact: "recall quality drops; service still functional",
  });
  return new HashBucketEmbedder();
}

export function packF32(v: Float32Array): Buffer {
  return Buffer.from(v.buffer, v.byteOffset, v.byteLength);
}

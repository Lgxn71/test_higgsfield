import { encode } from "gpt-tokenizer";

export const countTokens = (s: string): number => (!s ? 0 : encode(s).length);

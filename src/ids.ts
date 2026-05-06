import { customAlphabet } from "nanoid";

const alpha = customAlphabet("0123456789abcdefghijklmnopqrstuvwxyz", 16);

export const newTurnId = (): string => `t_${alpha()}`;
export const newMemoryId = (): string => `m_${alpha()}`;

import type { PaseoApi } from "@getpaseo/client";

const EXCERPT_CHARS = 600;

export interface TurnSummary {
  /** False when the turn could not be read: no turnId, a newer turn started first, or an error. */
  read: boolean;
  /** Text of the turn's last assistant message, at most 600 characters. */
  excerpt: string | null;
  /** `messageId` and `clientMessageId` of every user input row in the turn. */
  inputMessageIds: string[];
}

export function clip(text: string, max: number): string {
  const trimmed = text.trim();
  return trimmed.length > max ? `${trimmed.slice(0, max - 1)}…` : trimmed;
}

/** Reads the whole latest turn and keeps only the rows of `turnId`. */
export async function readTurn(
  paseo: PaseoApi,
  agentId: string,
  turnId: string | null,
): Promise<TurnSummary> {
  if (!turnId) return { read: false, excerpt: null, inputMessageIds: [] };
  try {
    const page = await paseo.agents
      .ref(agentId)
      .timeline.refetch({ direction: "tail", limit: 1, wholeTurns: true });
    const rows = page.entries.filter((entry) => entry.turnId === turnId);
    if (rows.length === 0) return { read: false, excerpt: null, inputMessageIds: [] };
    let excerpt: string | null = null;
    const inputMessageIds: string[] = [];
    for (const { item } of rows) {
      if (item.type === "assistant_message" && item.text.trim()) {
        excerpt = clip(item.text, EXCERPT_CHARS);
      } else if (item.type === "user_message") {
        if (item.messageId) inputMessageIds.push(item.messageId);
        if (item.clientMessageId) inputMessageIds.push(item.clientMessageId);
      }
    }
    return { read: true, excerpt, inputMessageIds };
  } catch {
    return { read: false, excerpt: null, inputMessageIds: [] };
  }
}

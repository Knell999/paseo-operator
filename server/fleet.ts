import type { PaseoAgent, PaseoApi, PaseoWorkspace } from "@getpaseo/client";

const MAX_PAGES = 50;

export interface Listing<T> {
  items: T[];
  /** The page limit stopped the listing before the end. */
  truncated: boolean;
}

/** Every non-archived agent, following `pageInfo` to the end or to the page limit. */
export async function listAllAgents(paseo: PaseoApi, includeBackground: boolean): Promise<Listing<PaseoAgent>> {
  const items: PaseoAgent[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const result = await paseo.agents.list({
      ...(includeBackground ? { includeBackground: true } : {}),
      page: { limit: 200, ...(cursor ? { cursor } : {}) },
    });
    items.push(...result.entries.map((entry) => entry.agent));
    if (!result.pageInfo.hasMore || !result.pageInfo.nextCursor) return { items, truncated: false };
    cursor = result.pageInfo.nextCursor;
  }
  return { items, truncated: true };
}

export async function listAllWorkspaces(paseo: PaseoApi): Promise<Listing<PaseoWorkspace>> {
  const items: PaseoWorkspace[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const result = await paseo.workspaces.list({ page: { limit: 200, ...(cursor ? { cursor } : {}) } });
    items.push(...result.entries);
    const info = result.pageInfo as { hasMore?: boolean; nextCursor?: string | null };
    if (!info.hasMore || !info.nextCursor) return { items, truncated: false };
    cursor = info.nextCursor;
  }
  return { items, truncated: true };
}

export function isOperatorAgent(agent: Pick<PaseoAgent, "metadata">): boolean {
  return agent.metadata?.["operator.role"] === "operator";
}

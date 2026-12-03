import type { AgentPermissionRequest } from "@getpaseo/protocol/agent-types";

/** The full command of a shell permission request, or null for other tools. */
export function permissionCommand(request: Pick<AgentPermissionRequest, "detail" | "input">): string | null {
  if (request.detail?.type === "shell") return request.detail.command;
  const command = (request.input as Record<string, unknown> | undefined)?.command;
  return typeof command === "string" ? command : null;
}

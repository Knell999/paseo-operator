import type { PaseoApi } from "@getpaseo/client";
import { z } from "zod";
import type { OperatorEvent } from "../shared/events";
import type { ActionManager } from "./actions";
import { statusText } from "./actions";
import type { FeedStore } from "./feed";
import { isOperatorAgent, listAllAgents, listAllWorkspaces } from "./fleet";
import type { McpToolSpec } from "./mcp-server";
import { permissionCommand } from "./permissions";
import { clip } from "./turn-summary";

/** One list drives the MCP tool list, the allowed-tools option, and the option check. */
export const TOOL_NAMES = [
  "fleet_status",
  "agent_activity",
  "pending_permissions",
  "recent_events",
  "pending_actions",
  "propose_send_prompt",
  "propose_create_agent",
  "propose_permission_response",
  "propose_archive_agent",
] as const;
export type ToolName = (typeof TOOL_NAMES)[number];

export interface ToolDeps {
  paseo(): PaseoApi | null;
  feed: FeedStore;
  actions: ActionManager;
  isOperatorId(id: string): boolean;
}

const ACTIVITY_ITEMS = 20;
const ACTIVITY_ITEM_CHARS = 1000;
const RECENT_EVENTS = 50;

function json(value: unknown) {
  return { text: JSON.stringify(value, null, 1), structuredContent: value };
}

function requirePaseo(deps: ToolDeps): PaseoApi {
  const paseo = deps.paseo();
  if (!paseo) throw new Error("Paseo 연결이 아직 없습니다.");
  return paseo;
}

function proposalResult(view: { id: string }) {
  return json({
    actionId: view.id,
    status: "승인 대기 중",
    note: "제안만 저장했습니다. 사용자가 카드의 '실행'을 눌러야 실행됩니다.",
  });
}

function eventLine(event: OperatorEvent) {
  return {
    seq: event.seq,
    at: event.at,
    kind: event.kind,
    agentId: event.agentId,
    agent: event.agentTitle,
    text: event.text ? clip(event.text, 300) : null,
    permission: event.permission
      ? {
          requestId: event.permission.requestId,
          kind: event.permission.kind,
          tool: event.permission.name,
          resolution: event.permission.resolution,
        }
      : null,
    directiveActionIds: event.directiveActionIds,
  };
}

export function createTools(deps: ToolDeps): Record<ToolName, McpToolSpec> {
  const tools: Record<ToolName, McpToolSpec> = {
    fleet_status: {
      name: "fleet_status",
      kind: "read",
      description:
        "이 데몬의 에이전트와 워크스페이스 현황. 에이전트는 ID, 제목, 상태, 프로바이더, 경로, 대기 중인 권한 수만, 워크스페이스는 ID, 이름, 경로만 돌려준다. 숨김 에이전트는 개수만.",
      input: z.object({}),
      async call() {
        const paseo = requirePaseo(deps);
        const [agentListing, workspaceListing] = await Promise.all([listAllAgents(paseo, true), listAllWorkspaces(paseo)]);
        const agents = agentListing.items;
        const workspaces = workspaceListing.items;
        const visible = agents.filter((a) => !a.background && !isOperatorAgent(a) && !deps.isOperatorId(a.id));
        return json({
          agents: visible.map((a) => ({
            id: a.id,
            title: a.title,
            status: a.status,
            provider: a.model ? `${a.provider}/${a.model}` : a.provider,
            cwd: a.cwd,
            workspaceId: a.workspaceId ?? null,
            pendingPermissions: a.pendingPermissions.length,
          })),
          backgroundAgentCount: agents.filter((a) => a.background).length,
          workspaces: workspaces
            .filter((w) => !w.background && !w.archivingAt)
            .map((w) => ({ id: w.id, name: w.title ?? w.name, cwd: w.workspaceDirectory ?? w.projectRootPath })),
          ...(agentListing.truncated || workspaceListing.truncated
            ? { truncated: "목록이 페이지 한도에서 잘렸습니다. 일부가 빠졌을 수 있습니다." }
            : {}),
        });
      },
    },
    agent_activity: {
      name: "agent_activity",
      kind: "read",
      description: "한 에이전트의 최근 타임라인 항목 20개. 항목마다 1,000자까지.",
      input: z.object({ agentId: z.string().min(1) }),
      async call(input) {
        const { agentId } = input as { agentId: string };
        const paseo = requirePaseo(deps);
        if (deps.isOperatorId(agentId)) throw new Error("오퍼레이터 자신은 조회 대상이 아닙니다.");
        const snapshot = await paseo.agents.ref(agentId).refresh();
        if (!snapshot) throw new Error("이 데몬에 없는 에이전트입니다.");
        if (snapshot.agent.background) throw new Error("숨김 에이전트는 조회 대상이 아닙니다.");
        const page = await paseo.agents.ref(agentId).timeline.refetch({ direction: "tail", limit: ACTIVITY_ITEMS });
        const items = page.entries.slice(-ACTIVITY_ITEMS).map((entry) => {
          const item = entry.item;
          let text: string;
          switch (item.type) {
            case "user_message":
            case "assistant_message":
            case "reasoning":
              text = item.text;
              break;
            case "tool_call":
              text = `${item.name} (${item.status})`;
              break;
            case "error":
            case "notification":
              text = item.message;
              break;
            default:
              text = item.type;
          }
          return { type: item.type, at: entry.timestamp, text: clip(text, ACTIVITY_ITEM_CHARS) };
        });
        return json({ agentId, title: snapshot.agent.title, status: snapshot.agent.status, items });
      },
    },
    pending_permissions: {
      name: "pending_permissions",
      kind: "read",
      description: "대기 중인 권한·질문 요청. 종류가 tool인 것만 propose_permission_response로 제안할 수 있다.",
      input: z.object({}),
      async call() {
        const paseo = requirePaseo(deps);
        const listing = await listAllAgents(paseo, false);
        const rows = listing.items
          .filter((a) => !isOperatorAgent(a) && !deps.isOperatorId(a.id))
          .flatMap((a) =>
            a.pendingPermissions.map((request) => ({
              agentId: a.id,
              agent: a.title,
              requestId: request.id,
              kind: request.kind,
              tool: request.name,
              title: request.title ?? null,
              description: request.description ? clip(request.description, 1000) : null,
              command: permissionCommand(request),
            })),
          );
        return json({
          requests: rows,
          ...(listing.truncated ? { truncated: "에이전트 목록이 페이지 한도에서 잘렸습니다." } : {}),
        });
      },
    },
    recent_events: {
      name: "recent_events",
      kind: "read",
      description: "관제 피드의 최근 이벤트 50건.",
      input: z.object({}),
      async call() {
        return json({ events: deps.feed.recent(RECENT_EVENTS).map(eventLine) });
      },
    },
    pending_actions: {
      name: "pending_actions",
      kind: "read",
      description: "제안의 현재 상태. actionId를 주면 그것만, 없으면 최근 제안 전부.",
      input: z.object({ actionId: z.string().optional() }),
      async call(input) {
        const { actionId } = input as { actionId?: string };
        const views = actionId ? [deps.actions.get(actionId)].filter((v) => v !== null) : deps.actions.views().slice(-20);
        return json({
          actions: views.map((v) => ({
            actionId: v.id,
            kind: v.kind,
            status: statusText(v.status),
            target: v.target.agentTitle ?? v.target.workspaceName,
            result: v.result?.message ?? null,
            createdAgentId: v.result?.createdAgentId ?? null,
            link: v.link === "linked" ? "지시가 포함된 턴 확인됨" : v.link === "unconfirmed" ? "지시 결과 연결 미확인" : null,
            expiresAt: v.expiresAt,
          })),
        });
      },
    },
    propose_send_prompt: {
      name: "propose_send_prompt",
      kind: "propose",
      description:
        "다른 에이전트에 프롬프트 전송을 제안한다. 실행하지 않는다. behavior: queue(진행 중인 턴이 끝난 뒤), steer(진행 중인 턴에 합류), interrupt(진행 중인 턴을 중단하고 대체).",
      input: z.object({
        agentId: z.string().min(1),
        prompt: z.string().min(1).max(8000),
        behavior: z.enum(["queue", "steer", "interrupt"]),
      }),
      async call(input, context) {
        const value = input as { agentId: string; prompt: string; behavior: "queue" | "steer" | "interrupt" };
        return proposalResult(await deps.actions.propose(context.operatorId, { kind: "send_prompt", ...value }));
      },
    },
    propose_create_agent: {
      name: "propose_create_agent",
      kind: "propose",
      description:
        "기존 워크스페이스에 새 에이전트 생성을 제안한다. 실행하지 않는다. provider는 'claude/claude-sonnet-5-5'처럼 프로바이더/모델 형식.",
      input: z.object({
        workspaceId: z.string().min(1),
        provider: z.string().min(3),
        title: z.string().min(1).max(200),
        prompt: z.string().min(1).max(8000),
      }),
      async call(input, context) {
        const value = input as { workspaceId: string; provider: string; title: string; prompt: string };
        return proposalResult(await deps.actions.propose(context.operatorId, { kind: "create_agent", ...value }));
      },
    },
    propose_permission_response: {
      name: "propose_permission_response",
      kind: "propose",
      description: "종류가 tool인 대기 중인 권한 요청에 허용 또는 거부를 제안한다. 실행하지 않는다. 허용은 그 한 건에만 적용된다.",
      input: z.object({
        agentId: z.string().min(1),
        requestId: z.string().min(1),
        decision: z.enum(["allow", "deny"]),
      }),
      async call(input, context) {
        const value = input as { agentId: string; requestId: string; decision: "allow" | "deny" };
        return proposalResult(await deps.actions.propose(context.operatorId, { kind: "permission_response", ...value }));
      },
    },
    propose_archive_agent: {
      name: "propose_archive_agent",
      kind: "propose",
      description: "다른 에이전트의 보관을 제안한다. 실행하지 않는다.",
      input: z.object({ agentId: z.string().min(1) }),
      async call(input, context) {
        const value = input as { agentId: string };
        return proposalResult(await deps.actions.propose(context.operatorId, { kind: "archive_agent", ...value }));
      },
    },
  };
  return tools;
}

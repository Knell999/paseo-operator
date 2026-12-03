import { randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { z } from "zod";

/** One tool exposed on the operator's dedicated MCP server. */
export interface McpToolSpec {
  name: string;
  description: string;
  kind: "read" | "propose";
  input: z.ZodType;
  call(input: unknown, context: McpCallContext): Promise<McpToolResult>;
}

export interface McpCallContext {
  operatorId: string;
}

export interface McpToolResult {
  text: string;
  structuredContent?: unknown;
  isError?: boolean;
}

export interface OperatorMcpServerOptions {
  tools: readonly McpToolSpec[];
  /**
   * Called on every tool call. Returns null when the token's operator may call tools now,
   * or the refusal reason (creating, retired, paused, option mismatch).
   */
  authorizeCall(operatorId: string, tool: McpToolSpec): Promise<string | null>;
  log(message: string): void;
}

const MAX_BODY_BYTES = 1024 * 1024;
const SERVER_NAME = "operator";
const DEFAULT_PROTOCOL = "2025-06-18";

interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

/**
 * The operator's tools on 127.0.0.1 with a random port. A token is issued per operator
 * agent ID for the lifetime of this worker; retiring the ID revokes it. A new worker
 * (plugin reload or daemon restart) starts a new listener with new tokens.
 */
export class OperatorMcpServer {
  private server: Server | null = null;
  private port = 0;
  private readonly tokenByOperator = new Map<string, string>();
  private readonly operatorByToken = new Map<string, string>();
  private readonly toolsByName: Map<string, McpToolSpec>;
  private readonly toolList: { name: string; description: string; inputSchema: unknown }[];

  constructor(private readonly options: OperatorMcpServerOptions) {
    this.toolsByName = new Map(options.tools.map((tool) => [tool.name, tool]));
    this.toolList = options.tools.map((tool) => ({
      name: tool.name,
      description: tool.description,
      inputSchema: toInputSchema(tool.input),
    }));
  }

  async start(): Promise<void> {
    const server = createServer((req, res) => {
      void this.handle(req, res).catch((error) => {
        this.options.log(`MCP request failed: ${errorMessage(error)}`);
        if (!res.headersSent) sendJson(res, 500, { error: "internal error" });
        else res.end();
      });
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        server.off("error", reject);
        resolve();
      });
    });
    this.server = server;
    this.port = (server.address() as AddressInfo).port;
  }

  async close(): Promise<void> {
    const server = this.server;
    this.server = null;
    this.tokenByOperator.clear();
    this.operatorByToken.clear();
    if (!server) return;
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  get url(): string {
    return `http://127.0.0.1:${this.port}/mcp`;
  }

  get running(): boolean {
    return this.server !== null;
  }

  /** The same token for every open of the same operator ID within this worker. */
  tokenFor(operatorId: string): string {
    const existing = this.tokenByOperator.get(operatorId);
    if (existing) return existing;
    const token = randomBytes(32).toString("base64url");
    this.tokenByOperator.set(operatorId, token);
    this.operatorByToken.set(token, operatorId);
    return token;
  }

  revoke(operatorId: string): void {
    const token = this.tokenByOperator.get(operatorId);
    if (!token) return;
    this.tokenByOperator.delete(operatorId);
    this.operatorByToken.delete(token);
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    // Browsers send Origin; Claude Code does not. Refusing it blocks DNS-rebinding pages.
    if (req.headers.origin) {
      sendJson(res, 403, { error: "origin not allowed" });
      return;
    }
    const path = (req.url ?? "").split("?")[0];
    if (path !== "/mcp") {
      sendJson(res, 404, { error: "not found" });
      return;
    }
    const operatorId = this.authenticate(req);
    if (!operatorId) {
      req.resume();
      sendJson(res, 401, { error: "invalid token" });
      return;
    }
    if (req.method !== "POST") {
      req.resume();
      res.writeHead(405, { Allow: "POST" });
      res.end();
      return;
    }
    const body = await readBody(req);
    if (body === null) {
      // Stop reading at the limit: answer once and close the connection.
      res.writeHead(413, { "Content-Type": "application/json", Connection: "close" });
      res.end(JSON.stringify({ error: "body too large" }), () => req.destroy());
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(body);
    } catch {
      sendJson(res, 400, rpcError(null, -32700, "Parse error"));
      return;
    }
    const batch = Array.isArray(parsed);
    const messages = (batch ? parsed : [parsed]) as JsonRpcRequest[];
    const responses: unknown[] = [];
    for (const message of messages) {
      const response = await this.dispatch(message, operatorId);
      if (response !== null) responses.push(response);
    }
    if (responses.length === 0) {
      res.writeHead(202);
      res.end();
      return;
    }
    sendJson(res, 200, batch ? responses : responses[0]);
  }

  private authenticate(req: IncomingMessage): string | null {
    const header = req.headers.authorization;
    if (typeof header !== "string" || !header.startsWith("Bearer ")) return null;
    return this.operatorByToken.get(header.slice("Bearer ".length).trim()) ?? null;
  }

  private async dispatch(message: JsonRpcRequest, operatorId: string): Promise<unknown | null> {
    if (!message || typeof message !== "object" || typeof message.method !== "string") {
      return rpcError(message?.id ?? null, -32600, "Invalid Request");
    }
    const isNotification = message.id === undefined || message.id === null;
    if (isNotification) return null;
    const id = message.id as string | number;
    switch (message.method) {
      case "initialize": {
        const requested = message.params?.protocolVersion;
        return rpcResult(id, {
          protocolVersion: typeof requested === "string" ? requested : DEFAULT_PROTOCOL,
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: SERVER_NAME, version: "1.0.0" },
        });
      }
      case "ping":
        return rpcResult(id, {});
      case "tools/list":
        return rpcResult(id, { tools: this.toolList });
      case "tools/call":
        return rpcResult(id, await this.callTool(message.params ?? {}, operatorId));
      default:
        return rpcError(id, -32601, `Method not found: ${message.method}`);
    }
  }

  private async callTool(params: Record<string, unknown>, operatorId: string): Promise<unknown> {
    const name = typeof params.name === "string" ? params.name : "";
    const tool = this.toolsByName.get(name);
    if (!tool) return toolError(`Unknown tool: ${name}`);
    const refusal = await this.options.authorizeCall(operatorId, tool);
    if (refusal) return toolError(refusal);
    const input = tool.input.safeParse(params.arguments ?? {});
    if (!input.success) return toolError(`Invalid input: ${input.error.message}`);
    try {
      const result = await tool.call(input.data, { operatorId });
      return {
        content: [{ type: "text", text: result.text }],
        ...(result.structuredContent === undefined
          ? {}
          : { structuredContent: result.structuredContent }),
        ...(result.isError ? { isError: true } : {}),
      };
    } catch (error) {
      return toolError(errorMessage(error));
    }
  }
}

function toInputSchema(schema: z.ZodType): unknown {
  const json = z.toJSONSchema(schema) as Record<string, unknown>;
  delete json.$schema;
  return json;
}

function toolError(text: string) {
  return { content: [{ type: "text", text }], isError: true };
}

function rpcResult(id: string | number, result: unknown) {
  return { jsonrpc: "2.0", id, result };
}

function rpcError(id: string | number | null, code: number, message: string) {
  return { jsonrpc: "2.0", id, error: { code, message } };
}

function sendJson(res: ServerResponse, status: number, value: unknown): void {
  const body = JSON.stringify(value);
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(body);
}

function readBody(req: IncomingMessage): Promise<string | null> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let settled = false;
    const onData = (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        settled = true;
        req.off("data", onData);
        req.pause();
        resolve(null);
        return;
      }
      chunks.push(chunk);
    };
    req.on("data", onData);
    req.on("end", () => {
      if (!settled) resolve(Buffer.concat(chunks).toString("utf8"));
    });
    req.on("error", (error) => {
      if (!settled) reject(error);
    });
  });
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

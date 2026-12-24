/**
 * Minimal MCP client for one short-lived Streamable HTTP exchange:
 * `initialize` → `notifications/initialized` → requests.
 *
 * WHY LOCAL — neither entry graph may statically import a bare package or
 * `openclaw/*` (see CLAUDE.md "Hard constraints"), which rules out both
 * `@modelcontextprotocol/sdk` and the host's guarded-fetch helpers. This has
 * nothing to do with SnowLuma: SnowLuma traffic still goes through
 * `@snowluma/sdk` only.
 */

export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

export interface McpTool {
  name: string;
  inputSchema?: Record<string, unknown>;
}

export interface McpToolResult {
  content?: unknown;
  structuredContent?: unknown;
  isError?: boolean;
}

export interface McpSession {
  listTools(): Promise<McpTool[]>;
  callTool(name: string, args: Record<string, unknown>): Promise<McpToolResult>;
}

export interface McpConnectOptions {
  url: string;
  apiKey: string;
  signal: AbortSignal;
  fetchFn: FetchLike;
}

/** A non-2xx answer; `status` lets the caller explain auth/quota failures. */
export class McpHttpError extends Error {
  constructor(
    readonly status: number,
    detail: string,
  ) {
    super(`HTTP ${status}${detail ? `: ${detail}` : ""}`);
  }
}

const PROTOCOL_VERSION = "2025-03-26";
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const MAX_ERROR_CHARS = 500;

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

/** The JSON-RPC response with `id` inside a parsed body (single message or batch). */
function matchResponse(body: unknown, id: number): Record<string, unknown> | undefined {
  const messages = Array.isArray(body) ? body : [body];
  return messages.filter(isRecord).find((m) => m.id === id && ("result" in m || "error" in m));
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** The `data:` payload of one SSE event block. */
function sseData(block: string): string {
  return block
    .split("\n")
    .filter((line) => line.startsWith("data:"))
    .map((line) => line.slice(5).replace(/^ /, ""))
    .join("\n");
}

/**
 * Read until the response to `id` is complete. An SSE stream may stay open
 * after answering, so it is matched event by event rather than read to the end.
 */
async function readResponse(res: Response, id: number): Promise<Record<string, unknown> | undefined> {
  if (!res.body) return undefined;
  const isSse = (res.headers.get("content-type") ?? "").toLowerCase().includes("text/event-stream");
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let bytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (value) {
        bytes += value.byteLength;
        if (bytes > MAX_RESPONSE_BYTES) throw new Error("response exceeds the 2 MiB limit");
        buffer += decoder.decode(value, { stream: true });
      }
      if (done) buffer += decoder.decode();
      if (isSse) {
        // A chunk may end between \r and \n; hold a trailing \r back until the next one.
        const carry = !done && buffer.endsWith("\r") ? "\r" : "";
        const text = (carry ? buffer.slice(0, -1) : buffer).replace(/\r\n?/g, "\n");
        const blocks = text.split("\n\n");
        buffer = (done ? "" : (blocks.pop() ?? "")) + carry;
        for (const block of blocks) {
          const match = matchResponse(parseJson(sseData(block)), id);
          if (match) return match;
        }
      }
      if (done) return isSse ? undefined : matchResponse(parseJson(buffer), id);
    }
  } finally {
    // Also releases the socket of a stream the server keeps open.
    await reader.cancel().catch(() => undefined);
  }
}

export async function connectMcp(options: McpConnectOptions): Promise<McpSession> {
  const { url, apiKey, signal, fetchFn } = options;
  let nextId = 1;
  let sessionId: string | undefined;
  let protocolVersion: string | undefined;

  const post = async (message: Record<string, unknown>): Promise<Response> => {
    const res = await fetchFn(url, {
      method: "POST",
      // The bearer key must never follow a redirect to another host.
      redirect: "error",
      signal,
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        ...(sessionId ? { "Mcp-Session-Id": sessionId } : {}),
        ...(protocolVersion ? { "MCP-Protocol-Version": protocolVersion } : {}),
      },
      body: JSON.stringify({ jsonrpc: "2.0", ...message }),
    });
    if (!res.ok) {
      const detail = (await res.text().catch(() => "")).split(apiKey).join("[REDACTED]");
      throw new McpHttpError(res.status, detail.slice(0, MAX_ERROR_CHARS));
    }
    return res;
  };

  const request = async (method: string, params: Record<string, unknown>): Promise<Record<string, unknown>> => {
    const id = nextId++;
    const res = await post({ id, method, params });
    sessionId = res.headers.get("mcp-session-id") ?? sessionId;
    const message = await readResponse(res, id);
    if (!message) throw new Error(`no valid MCP response to ${method}`);
    if (message.error !== undefined) {
      const detail = isRecord(message.error) ? message.error.message : undefined;
      throw new Error(`${method} failed: ${String(detail ?? "unknown error").slice(0, MAX_ERROR_CHARS)}`);
    }
    return isRecord(message.result) ? message.result : {};
  };

  const init = await request("initialize", {
    protocolVersion: PROTOCOL_VERSION,
    capabilities: {},
    clientInfo: { name: "openclaw-snowluma", version: "1.0.0" },
  });
  protocolVersion = typeof init.protocolVersion === "string" ? init.protocolVersion : PROTOCOL_VERSION;
  const ack = await post({ method: "notifications/initialized" });
  await ack.body?.cancel().catch(() => undefined);

  return {
    async listTools() {
      const { tools } = await request("tools/list", {});
      if (!Array.isArray(tools)) return [];
      return tools.filter(isRecord).flatMap((tool) =>
        typeof tool.name === "string"
          ? [{ name: tool.name, inputSchema: isRecord(tool.inputSchema) ? tool.inputSchema : undefined }]
          : [],
      );
    },
    async callTool(name, args) {
      return (await request("tools/call", { name, arguments: args })) as McpToolResult;
    },
  };
}

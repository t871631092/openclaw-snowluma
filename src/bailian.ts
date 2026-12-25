/**
 * What every Alibaba Bailian integration in this plugin shares: the API key,
 * the MCP endpoint, error wording and the untrusted-content envelope.
 * `web-search.ts` and `bailian-tools.ts` build on it.
 *
 * All services go through their MCP endpoints rather than DashScope's model
 * APIs, because the Token Plan "Harness" allowance is only drawn down by MCP
 * calls made with an ordinary Bailian key (`sk-...`).
 */
import { randomBytes } from "node:crypto";
import { getDashScopeApiKey } from "./env.js";
import { connectMcp, McpHttpError, type FetchLike, type McpToolResult } from "./mcp-http.js";

export type Obj = Record<string, unknown>;

export const PLUGIN_ID = "openclaw-snowluma";
export const BAILIAN_PROVIDER_ID = "bailian";
/** One key serves every Bailian service; the path keeps its original search-era name. */
export const CREDENTIAL_PATH = `plugins.entries.${PLUGIN_ID}.config.webSearch.apiKey`;

export const bailianMcpUrl = (server: string): string =>
  `https://dashscope.aliyuncs.com/api/v1/mcps/${server}/mcp`;

export function isRecord(value: unknown): value is Obj {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

export function child(value: unknown, key: string): Obj | undefined {
  const next = isRecord(value) ? value[key] : undefined;
  return isRecord(next) ? next : undefined;
}

/** First non-blank string among `keys`. */
export function pickString(source: Obj, keys: string[]): string | undefined {
  for (const key of keys) {
    const value = source[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return undefined;
}

export function nonNegative(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : fallback;
}

export function pluginWebSearchConfig(config: unknown): Obj | undefined {
  return child(child(child(child(child(config, "plugins"), "entries"), PLUGIN_ID), "config"), "webSearch");
}

export function resolveBailianApiKey(config: unknown, override?: unknown): string | undefined {
  const configured = pluginWebSearchConfig(config)?.apiKey ?? override;
  // A SecretRef the host has not resolved must not silently fall back to another key.
  if (isRecord(configured)) return undefined;
  return (typeof configured === "string" && configured.trim()) || getDashScopeApiKey();
}

/**
 * Whether to offer Bailian capabilities at all. An unresolved SecretRef counts
 * (the call then explains itself); a Token Plan model key does not, since these
 * services reject it.
 */
export function isBailianConfigured(config: unknown): boolean {
  if (isRecord(pluginWebSearchConfig(config)?.apiKey)) return true;
  const key = resolveBailianApiKey(config);
  return key !== undefined && !key.startsWith("sk-sp-");
}

export const MISSING_KEY_MESSAGE = `Set ${CREDENTIAL_PATH} or DASHSCOPE_API_KEY on the gateway.`;

export function describeBailianError(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  if (err instanceof McpHttpError && (err.status === 401 || err.status === 403)) {
    return `${message} (use an ordinary Bailian API key "sk-..."; the Token Plan model key "sk-sp-..." is not accepted here)`;
  }
  return message;
}

/**
 * Mark web text as untrusted, in the host's own envelope format. Hosts from
 * 2026.8 strip and re-apply this at the web tools' boundary; older ones, and
 * every plugin-owned tool, pass text straight to the model, so it has to be
 * safe already.
 */
export function wrapUntrusted(text: string, source = "Web Search"): string {
  let safe = text.replace(/<\|[^|>\n]{1,64}\|>|\[\/?INST\]|<<\/?SYS>>|<\/?s>|<(?:start|end)_of_turn>/g, "[REMOVED_SPECIAL_TOKEN]");
  // Fold full-width and zero-width disguises before looking for a forged marker.
  const folded = safe.normalize("NFKC").replace(/[\u00AD\u200B-\u200D\u2060\uFEFF]/g, "");
  const marker = /external[\s_]+untrusted[\s_]+content/gi;
  if (folded.search(marker) >= 0) safe = folded.replace(marker, "[MARKER_SANITIZED]");
  const id = randomBytes(8).toString("hex");
  return [
    `<<<EXTERNAL_UNTRUSTED_CONTENT id="${id}">>>`,
    `Source: ${source}`,
    "---",
    safe,
    `<<<END_EXTERNAL_UNTRUSTED_CONTENT id="${id}">>>`,
  ].join("\n");
}

export function textBlocks(result: McpToolResult): string[] {
  if (!Array.isArray(result.content)) return [];
  return result.content.flatMap((block) => (isRecord(block) && typeof block.text === "string" ? [block.text] : []));
}

/** The result as text, falling back to its structured half. */
export function resultText(result: McpToolResult): string {
  return (
    textBlocks(result).join("\n\n").trim() ||
    (result.structuredContent === undefined ? "" : JSON.stringify(result.structuredContent))
  );
}

/** The JSON object a result carries, structured or as text. */
export function resultObject(result: McpToolResult): Obj | undefined {
  if (isRecord(result.structuredContent)) return result.structuredContent;
  try {
    const parsed: unknown = JSON.parse(textBlocks(result).join("\n"));
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** Combine the caller's cancellation with our own deadline. */
export function deadline(timeoutMs: number, callerSignal?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(Math.max(1, Math.min(timeoutMs, 2 ** 31 - 1)));
  return callerSignal ? AbortSignal.any([callerSignal, timeout]) : timeout;
}

export interface BailianCall {
  config: unknown;
  /** MCP server code, e.g. `WebFetch`. */
  server: string;
  tool: string;
  args: Obj;
  signal: AbortSignal;
  fetchFn: FetchLike;
}

/** Call one tool whose name and parameters are published on its marketplace page. Throws on any failure. */
export async function callBailianTool(call: BailianCall): Promise<McpToolResult> {
  const { config, server, tool, args, signal, fetchFn } = call;
  const apiKey = resolveBailianApiKey(config);
  if (!apiKey) throw new Error(`Missing or unresolved Bailian API key. ${MISSING_KEY_MESSAGE}`);
  let result: McpToolResult;
  try {
    const session = await connectMcp({ url: bailianMcpUrl(server), apiKey, signal, fetchFn });
    result = await session.callTool(tool, args);
  } catch (err) {
    throw new Error(`Bailian ${server}: ${describeBailianError(err)}`, { cause: err });
  }
  if (result.isError) {
    const detail = resultText(result).slice(0, 1000) || "unknown error";
    throw new Error(`Bailian ${server} failed: ${wrapUntrusted(detail, `Bailian ${server}`)}`);
  }
  return result;
}

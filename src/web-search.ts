/**
 * `web_search` provider backed by Alibaba Bailian's "联网搜索增强版" MCP server.
 *
 * The service's tool name, parameter names and result layout are not publicly
 * documented, so none of them is hard-coded: the tool is discovered through
 * `tools/list`, arguments are mapped onto its declared `inputSchema`, and rows
 * are located by shape. Whatever cannot be recognised as rows is handed over
 * as plain text instead of being dropped.
 */
import { randomBytes } from "node:crypto";
import type { OpenClawPluginApi } from "openclaw/plugin-sdk/core";
import { getDashScopeApiKey } from "./env.js";
import { connectMcp, McpHttpError, type FetchLike, type McpTool, type McpToolResult } from "./mcp-http.js";
import { readNumberParam, readStringParam } from "./params.js";

type WebSearchProvider = Parameters<OpenClawPluginApi["registerWebSearchProvider"]>[0];

const PLUGIN_ID = "openclaw-snowluma";
export const BAILIAN_PROVIDER_ID = "bailian";
export const BAILIAN_SEARCH_URL = "https://dashscope.aliyuncs.com/api/v1/mcps/EnhancedSearch/mcp";
const CREDENTIAL_PATH = `plugins.entries.${PLUGIN_ID}.config.webSearch.apiKey`;
const DOCS_URL = "https://t871631092.github.io/openclaw-snowluma/guide/web-search";

const DEFAULT_COUNT = 5;
const MAX_COUNT = 10;
const DEFAULT_TIMEOUT_SECONDS = 30;
const DEFAULT_CACHE_MINUTES = 15;
const MAX_CACHE_ENTRIES = 100;
const MAX_CONTENT_CHARS = 20_000;

type Obj = Record<string, unknown>;

export interface WebSearchDeps {
  fetchFn?: FetchLike;
  now?: () => number;
}

function isRecord(value: unknown): value is Obj {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function child(value: unknown, key: string): Obj | undefined {
  const next = isRecord(value) ? value[key] : undefined;
  return isRecord(next) ? next : undefined;
}

function ensureChild(target: Obj, key: string): Obj {
  if (!isRecord(target[key])) target[key] = {};
  return target[key] as Obj;
}

/** First non-blank string among `keys`. */
function pickString(source: Obj, keys: string[]): string | undefined {
  for (const key of keys) {
    const value = source[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return undefined;
}

function nonNegative(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : fallback;
}

// --- config -----------------------------------------------------------------

function pluginWebSearchConfig(config: unknown): Obj | undefined {
  return child(child(child(child(child(config, "plugins"), "entries"), PLUGIN_ID), "config"), "webSearch");
}

function resolveApiKey(config: unknown, searchConfig: Obj | undefined): string | undefined {
  const configured = pluginWebSearchConfig(config)?.apiKey ?? child(searchConfig, BAILIAN_PROVIDER_ID)?.apiKey;
  // A SecretRef the host has not resolved must not silently fall back to another key.
  if (isRecord(configured)) return undefined;
  return (typeof configured === "string" && configured.trim()) || getDashScopeApiKey();
}

/** Plugin-level config (`plugins.entries.openclaw-snowluma.config`); twin of the manifest's `configSchema`. */
export const pluginConfigSchema = {
  schema: {
    type: "object",
    additionalProperties: false,
    properties: {
      webSearch: {
        type: "object",
        additionalProperties: false,
        properties: { apiKey: { type: ["string", "object"] } },
      },
    },
  },
  runtime: {
    safeParse(value: unknown) {
      const fail = (path: string[], message: string) => ({ success: false, issues: [{ path, message }] });
      if (value === undefined) return { success: true, data: undefined };
      if (!isRecord(value)) return fail([], "expected config object");
      const extra = Object.keys(value).find((key) => key !== "webSearch");
      if (extra) return fail([extra], "unknown config key");
      const { webSearch } = value;
      if (webSearch === undefined) return { success: true, data: value };
      if (!isRecord(webSearch)) return fail(["webSearch"], "expected object");
      const extraSearch = Object.keys(webSearch).find((key) => key !== "apiKey");
      if (extraSearch) return fail(["webSearch", extraSearch], "unknown config key");
      const { apiKey } = webSearch;
      if (apiKey !== undefined && typeof apiKey !== "string" && !isRecord(apiKey)) {
        return fail(["webSearch", "apiKey"], "expected string or SecretRef");
      }
      return { success: true, data: value };
    },
  },
};

// --- MCP tool mapping --------------------------------------------------------

const QUERY_KEYS = ["query", "search_query", "searchQuery", "q", "keyword", "keywords", "queries", "question"];
const COUNT_KEYS = [
  "count",
  "limit",
  "size",
  "num",
  "num_results",
  "numResults",
  "max_results",
  "maxResults",
  "top_k",
  "topK",
  "page_size",
  "pageSize",
];

function findQueryKey(tool: McpTool): string | undefined {
  const properties = child(tool.inputSchema, "properties") ?? {};
  return QUERY_KEYS.find((key) => Object.hasOwn(properties, key));
}

/** The tool that takes a search query, preferring one actually named "search". */
export function selectSearchTool(tools: McpTool[]): McpTool | undefined {
  const usable = tools.filter((tool) => findQueryKey(tool));
  return usable.find((tool) => /search/i.test(tool.name)) ?? usable[0];
}

export function buildToolArguments(tool: McpTool, query: string, count: number): Obj {
  const properties = child(tool.inputSchema, "properties") ?? {};
  const args: Obj = {};
  const queryKey = findQueryKey(tool) ?? "query";
  args[queryKey] = child(properties, queryKey)?.type === "array" ? [query] : query;

  const countKey = COUNT_KEYS.find((key) => Object.hasOwn(properties, key));
  if (countKey) {
    const schema = child(properties, countKey) ?? {};
    const bounded = Math.max(nonNegative(schema.minimum, 1), Math.min(count, nonNegative(schema.maximum, count)));
    args[countKey] = schema.type === "string" ? String(bounded) : bounded;
  }
  return args;
}

// --- result mapping ----------------------------------------------------------

function toHttpUrl(value: string | undefined): string | undefined {
  if (!value) return undefined;
  try {
    const url = new URL(value);
    return url.protocol === "http:" || url.protocol === "https:" ? url.href : undefined;
  } catch {
    return undefined;
  }
}

const rowUrl = (row: unknown): string | undefined =>
  isRecord(row) ? toHttpUrl(pickString(row, ["url", "link", "href"])) : undefined;

/** Breadth-first search for the outermost array holding objects with a web url. */
function findRows(root: unknown): Obj[] {
  let level: unknown[] = [root];
  for (let depth = 0; depth < 6 && level.length > 0; depth++) {
    for (const node of level) {
      if (!Array.isArray(node)) continue;
      const rows = node.filter((row): row is Obj => rowUrl(row) !== undefined);
      if (rows.length > 0) return rows;
    }
    level = level.flatMap((node) => (Array.isArray(node) ? node : isRecord(node) ? Object.values(node) : []));
  }
  return [];
}

/**
 * Mark web text as untrusted, in the host's own envelope format. Hosts from
 * 2026.8 strip and re-apply this at the tool boundary; older ones pass provider
 * text straight to the model, so it has to be safe already.
 */
function wrapUntrusted(text: string): string {
  let safe = text.replace(/<\|[^|>\n]{1,64}\|>|\[\/?INST\]|<<\/?SYS>>|<\/?s>|<(?:start|end)_of_turn>/g, "[REMOVED_SPECIAL_TOKEN]");
  // Fold full-width and zero-width disguises before looking for a forged marker.
  const folded = safe.normalize("NFKC").replace(/[\u00AD\u200B-\u200D\u2060\uFEFF]/g, "");
  const marker = /external[\s_]+untrusted[\s_]+content/gi;
  if (folded.search(marker) >= 0) safe = folded.replace(marker, "[MARKER_SANITIZED]");
  const id = randomBytes(8).toString("hex");
  return [
    `<<<EXTERNAL_UNTRUSTED_CONTENT id="${id}">>>`,
    "Source: Web Search",
    "---",
    safe,
    `<<<END_EXTERNAL_UNTRUSTED_CONTENT id="${id}">>>`,
  ].join("\n");
}

function textBlocks(result: McpToolResult): string[] {
  if (!Array.isArray(result.content)) return [];
  return result.content.flatMap((block) => (isRecord(block) && typeof block.text === "string" ? [block.text] : []));
}

export function mapSearchResult(result: McpToolResult, count: number): Obj {
  const texts = textBlocks(result);
  const parsed = texts.flatMap((text) => {
    try {
      return [JSON.parse(text) as unknown];
    } catch {
      return [];
    }
  });
  const structuredRows = findRows(result.structuredContent);
  const rows = structuredRows.length > 0 ? structuredRows : findRows(parsed);

  if (rows.length > 0) {
    const results = rows.slice(0, count).map((row) => {
      const url = rowUrl(row) as string;
      const snippet = pickString(row, ["snippet", "summary", "content", "description", "text", "body"]);
      const date = pickString(row, ["published", "publish_time", "publishTime", "published_at", "date", "datePublished"]);
      const published = date?.match(/^\d{4}-\d{2}-\d{2}/)?.[0];
      return {
        title: wrapUntrusted(pickString(row, ["title", "name"]) ?? new URL(url).hostname),
        url,
        ...(snippet ? { description: wrapUntrusted(snippet.slice(0, MAX_CONTENT_CHARS)) } : {}),
        ...(published ? { published } : {}),
      };
    });
    return { count: results.length, results };
  }

  const text =
    texts.join("\n\n").trim() ||
    (result.structuredContent === undefined ? "" : JSON.stringify(result.structuredContent));
  // Nothing at all came back: an empty result list, not an empty "answer".
  if (!text) return { count: 0, results: [] };
  return { content: wrapUntrusted(text.slice(0, MAX_CONTENT_CHARS)) };
}

// --- provider ----------------------------------------------------------------

function failure(error: string, message: string): Obj {
  return { error, message, docs: DOCS_URL };
}

function describeError(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  if (err instanceof McpHttpError && (err.status === 401 || err.status === 403)) {
    return `${message} (use an ordinary Bailian API key "sk-..."; the Token Plan model key "sk-sp-..." is not accepted here)`;
  }
  return message;
}

export function createBailianWebSearchProvider(deps: WebSearchDeps = {}): WebSearchProvider {
  const fetchFn = deps.fetchFn ?? ((url, init) => fetch(url, init));
  const now = deps.now ?? Date.now;
  // The service is metered per call, so repeats within the TTL are worth keeping.
  const cache = new Map<string, { at: number; payload: Obj }>();

  const search = async (
    config: unknown,
    searchConfig: Obj | undefined,
    args: Obj,
    callerSignal?: AbortSignal,
  ): Promise<Obj> => {
    callerSignal?.throwIfAborted();
    const apiKey = resolveApiKey(config, searchConfig);
    if (!apiKey) {
      return failure("missing_bailian_api_key", `Set ${CREDENTIAL_PATH} or DASHSCOPE_API_KEY on the gateway.`);
    }
    const query = readStringParam(args, "query", { required: true });
    const requested =
      readNumberParam(args, "count", { integer: true }) ?? nonNegative(searchConfig?.maxResults, DEFAULT_COUNT);
    const count = Math.max(1, Math.min(MAX_COUNT, Math.trunc(requested)));

    const ttlMs = nonNegative(searchConfig?.cacheTtlMinutes, DEFAULT_CACHE_MINUTES) * 60_000;
    const cacheKey = JSON.stringify([apiKey, query, count]);
    const started = now();
    const hit = cache.get(cacheKey);
    if (hit && started - hit.at < ttlMs) return { ...hit.payload, cached: true };

    const timeoutSeconds = Math.max(1, nonNegative(searchConfig?.timeoutSeconds, DEFAULT_TIMEOUT_SECONDS));
    const timeout = AbortSignal.timeout(Math.min(timeoutSeconds * 1000, 2 ** 31 - 1));
    const signal = callerSignal ? AbortSignal.any([callerSignal, timeout]) : timeout;
    try {
      const session = await connectMcp({ url: BAILIAN_SEARCH_URL, apiKey, signal, fetchFn });
      const tools = await session.listTools();
      const tool = selectSearchTool(tools);
      if (!tool) {
        const names = tools.map((t) => t.name).join(", ") || "none";
        return failure("bailian_search_tool_not_found", `No tool with a query parameter; server offers: ${names}`);
      }
      const result = await session.callTool(tool.name, buildToolArguments(tool, query, count));
      if (result.isError) {
        const detail = textBlocks(result).join("\n").slice(0, 1000) || "unknown error";
        return failure("bailian_search_failed", wrapUntrusted(detail));
      }
      const payload: Obj = {
        query,
        provider: BAILIAN_PROVIDER_ID,
        tookMs: now() - started,
        externalContent: { untrusted: true, source: "web_search", provider: BAILIAN_PROVIDER_ID, wrapped: true },
        ...mapSearchResult(result, count),
      };
      if (ttlMs > 0) {
        cache.delete(cacheKey);
        if (cache.size >= MAX_CACHE_ENTRIES) cache.delete(cache.keys().next().value as string);
        cache.set(cacheKey, { at: now(), payload });
      }
      return payload;
    } catch (err) {
      // The caller's own cancellation is not a search failure.
      callerSignal?.throwIfAborted();
      if (timeout.aborted) return failure("bailian_search_timeout", `No answer within ${timeoutSeconds}s.`);
      return failure("bailian_search_failed", describeError(err));
    }
  };

  return {
    id: BAILIAN_PROVIDER_ID,
    label: "阿里云百炼联网搜索增强版",
    hint: "Real-time web search via Alibaba Bailian (EnhancedSearch MCP)",
    credentialLabel: "百炼 API Key",
    envVars: ["DASHSCOPE_API_KEY"],
    placeholder: "sk-...",
    signupUrl: "https://bailian.console.aliyun.com/",
    docsUrl: DOCS_URL,
    // Last among key-based providers: DASHSCOPE_API_KEY is often set for models only.
    autoDetectOrder: 190,
    credentialPath: CREDENTIAL_PATH,
    inactiveSecretPaths: [CREDENTIAL_PATH],
    getCredentialValue: (searchConfig) => child(searchConfig, BAILIAN_PROVIDER_ID)?.apiKey,
    setCredentialValue: (target, value) => {
      ensureChild(target, BAILIAN_PROVIDER_ID).apiKey = value;
    },
    getConfiguredCredentialValue: (config) => pluginWebSearchConfig(config)?.apiKey,
    setConfiguredCredentialValue: (target, value) => {
      const entry = ensureChild(ensureChild(ensureChild(target as Obj, "plugins"), "entries"), PLUGIN_ID);
      entry.enabled ??= true;
      ensureChild(ensureChild(entry, "config"), "webSearch").apiKey = value;
    },
    createTool: (ctx) => ({
      description: "Search the web in real time via Alibaba Bailian. Returns titles, URLs and snippets.",
      parameters: {
        type: "object",
        required: ["query"],
        properties: {
          query: { type: "string", description: "Search query." },
          count: { type: "integer", description: "Number of results (1-10).", minimum: 1, maximum: MAX_COUNT },
        },
      },
      execute: (args, context) => search(ctx.config, ctx.searchConfig, args, context?.signal),
    }),
  };
}

/** No-op on hosts that predate web-search provider plugins. */
export function registerWebSearch(api: OpenClawPluginApi): void {
  if (typeof api.registerWebSearchProvider !== "function") return;
  api.registerWebSearchProvider(createBailianWebSearchProvider());
}

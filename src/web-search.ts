/**
 * `web_search` provider backed by Alibaba Bailian's "联网搜索增强版" MCP server.
 *
 * The service's tool name, parameter names and result layout are not publicly
 * documented, so none of them is hard-coded: the tool is discovered through
 * `tools/list`, arguments are mapped onto its declared `inputSchema`, and rows
 * are located by shape. Whatever cannot be recognised as rows is handed over
 * as plain text instead of being dropped.
 */
import type { OpenClawPluginApi } from "openclaw/plugin-sdk/core";
import {
  BAILIAN_PROVIDER_ID,
  bailianMcpUrl,
  child,
  CREDENTIAL_PATH,
  deadline,
  describeBailianError,
  isRecord,
  MISSING_KEY_MESSAGE,
  nonNegative,
  pickString,
  PLUGIN_ID,
  pluginWebSearchConfig,
  resolveBailianApiKey,
  resultText,
  textBlocks,
  wrapUntrusted,
  type Obj,
} from "./bailian.js";
import { reserveQuota } from "./bailian-quota.js";
import { connectMcp, type FetchLike, type McpTool, type McpToolResult } from "./mcp-http.js";
import { readNumberParam, readStringParam } from "./params.js";

type WebSearchProvider = Parameters<OpenClawPluginApi["registerWebSearchProvider"]>[0];

export const BAILIAN_SEARCH_URL = bailianMcpUrl("EnhancedSearch");
const DOCS_URL = "https://t871631092.github.io/openclaw-snowluma/guide/web-search";

const DEFAULT_COUNT = 5;
const MAX_COUNT = 10;
const DEFAULT_TIMEOUT_SECONDS = 30;
const DEFAULT_CACHE_MINUTES = 15;
const MAX_CACHE_ENTRIES = 100;
const MAX_CONTENT_CHARS = 20_000;

export interface WebSearchDeps {
  fetchFn?: FetchLike;
  now?: () => number;
}

function ensureChild(target: Obj, key: string): Obj {
  if (!isRecord(target[key])) target[key] = {};
  return target[key] as Obj;
}

// --- config -----------------------------------------------------------------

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

  const text = resultText(result);
  // Nothing at all came back: an empty result list, not an empty "answer".
  if (!text) return { count: 0, results: [] };
  return { content: wrapUntrusted(text.slice(0, MAX_CONTENT_CHARS)) };
}

// --- provider ----------------------------------------------------------------

function failure(error: string, message: string): Obj {
  return { error, message, docs: DOCS_URL };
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
    const apiKey = resolveBailianApiKey(config, child(searchConfig, BAILIAN_PROVIDER_ID)?.apiKey);
    if (!apiKey) {
      return failure("missing_bailian_api_key", MISSING_KEY_MESSAGE);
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
    const timeout = deadline(timeoutSeconds * 1000);
    const signal = callerSignal ? AbortSignal.any([callerSignal, timeout]) : timeout;
    try {
      await reserveQuota({ server: "EnhancedSearch", fetchFn, signal });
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
      return failure("bailian_search_failed", describeBailianError(err));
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

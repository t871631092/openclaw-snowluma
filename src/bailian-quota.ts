/**
 * Token Plan allowances: what is left of each Bailian tool's free monthly quota
 * (checked before every call, because the services bill silently once it is gone)
 * and how much of the plan's model Credits is used (shown by OpenClaw's own usage
 * surfaces).
 *
 * Neither figure is available to a Bailian API key. Both sit behind the console
 * gateway, whose token is exchanged for an Alibaba Cloud AccessKey. The endpoints
 * are undocumented; requests mirror the official `bailian-cli` 2.27.1
 * (`token-plan harness-quota`, `usage token-plan`).
 */
import { createHash, createHmac, randomUUID } from "node:crypto";
import type { OpenClawPluginApi } from "openclaw/plugin-sdk/core";
import { BAILIAN_PROVIDER_ID, child, isRecord, type Obj } from "./bailian.js";
import { getAliyunAccessKey } from "./env.js";
import type { FetchLike } from "./mcp-http.js";

type ProviderPlugin = Parameters<OpenClawPluginApi["registerProvider"]>[0];
type UsageSnapshot = NonNullable<Awaited<ReturnType<NonNullable<ProviderPlugin["fetchUsageSnapshot"]>>>>;

const OPENAPI_HOST = "modelstudio.cn-beijing.aliyuncs.com";
const TOKEN_PATH = "/modelstudio/cli/generateAccessToken";
const GATEWAY_URL = "https://bailian-cs.console.aliyun.com/cli/api.json";
const API_TOOLS = "zeldaEasy.broadscope-bailian.token-plan.detail";
const API_ALLOWANCES = "zeldaEasy.bailian-commerce.tokenPlan.queryTokenPlanEquityInfo";
const API_PLAN_USAGE = "zeldaHttp.apikeyMgr./tokenplan/personal/api/v2/usage";

const QUERY_TIMEOUT_MS = 15_000;
/** How long one reading is trusted; calls in between are deducted locally. */
const READING_TTL_MS = 60_000;
/** How long a local deduction outranks a higher upstream figure, which may lag behind. */
const LAG_MS = 10 * 60_000;

/** The console lists allowances by title ("图像生成 MCP"), not by MCP code. */
const SERVICE_TITLES: Record<string, string> = {
  EnhancedSearch: "联网搜索增强版",
  VerticalSearch: "垂类搜索",
  WebFetch: "网页解析",
  TextGenerateImage: "图像生成",
  TextGenerateSpeech: "语音合成",
  SpeechGenerateText: "语音识别",
  CodeInterpreter: "代码解释器",
};

export interface AccessKey {
  id: string;
  secret: string;
}

/**
 * `undefined` when no AccessKey is set at all; throws on half a pair. Read from
 * the environment only: the host never asks a plugin for usage unless it finds a
 * credential in an env var the manifest declares (`providerUsageAuthEnvVars`), so
 * a plugin-config setting would work for the quota check but not for the display.
 */
export function resolveAccessKey(): AccessKey | undefined {
  const { id, secret } = getAliyunAccessKey();
  if (!id && !secret) return undefined;
  if (!id || !secret) {
    throw new Error("ALIBABA_CLOUD_ACCESS_KEY_ID 和 ALIBABA_CLOUD_ACCESS_KEY_SECRET 要一起设置");
  }
  return { id, secret };
}

// --- requests ----------------------------------------------------------------

const sha256 = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");

/** ACS3-HMAC-SHA256 for a POST with neither query nor body. */
export function signTokenRequest(key: AccessKey, date: Date, nonce: string): Record<string, string> {
  const bodyHash = sha256("");
  const signed: Record<string, string> = {
    "content-type": "application/json",
    host: OPENAPI_HOST,
    "x-acs-action": "GenerateCLIAccessToken",
    "x-acs-content-sha256": bodyHash,
    "x-acs-date": date.toISOString().replace(/\.\d{3}Z$/, "Z"),
    "x-acs-signature-nonce": nonce,
    "x-acs-version": "2026-02-10",
  };
  const names = Object.keys(signed).sort();
  const canonical = [
    "POST",
    TOKEN_PATH,
    "",
    ...names.map((name) => `${name}:${signed[name]}`),
    "",
    names.join(";"),
    bodyHash,
  ].join("\n");
  const signature = createHmac("sha256", key.secret)
    .update(`ACS3-HMAC-SHA256\n${sha256(canonical)}`, "utf8")
    .digest("hex");
  const { host: _host, ...headers } = signed; // fetch sets Host itself
  return {
    ...headers,
    authorization: `ACS3-HMAC-SHA256 Credential=${key.id},SignedHeaders=${names.join(";")},Signature=${signature}`,
  };
}

/** First `key` accepted by `accept`, at any depth: the gateway nests its payload in several envelopes. */
function findDeep<T>(node: unknown, key: string, accept: (value: unknown) => value is T): T | undefined {
  if (typeof node !== "object" || node === null) return undefined;
  const own = (node as Obj)[key];
  if (accept(own)) return own;
  for (const value of Object.values(node)) {
    const hit = findDeep(value, key, accept);
    if (hit !== undefined) return hit;
  }
  return undefined;
}

const isText = (value: unknown): value is string => typeof value === "string" && value.trim() !== "";
const isList = (value: unknown): value is unknown[] => Array.isArray(value);
const isNumber = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);

async function readJson(res: Response): Promise<unknown> {
  return res.json().catch(() => undefined);
}

async function fetchConsoleToken(key: AccessKey, signal: AbortSignal, fetchFn: FetchLike): Promise<string> {
  const res = await fetchFn(`https://${OPENAPI_HOST}${TOKEN_PATH}`, {
    method: "POST",
    redirect: "error",
    signal,
    headers: signTokenRequest(key, new Date(), randomUUID()),
  });
  const body = await readJson(res);
  const token = findDeep(body, "cliAccessToken", isText);
  if (res.ok && token) return token.trim();
  // Only the code: the full body names the account and carries a diagnostic blob.
  const code = findDeep(body, "Code", isText) ?? `HTTP ${res.status}`;
  const hint = code.startsWith("NoPermission") ? "，RAM 用户需要 modelstudio:GenerateCLIAccessToken 权限" : "";
  throw new Error(`换取控制台令牌失败（${code}${hint}）`);
}

async function callConsole(
  token: string,
  api: string,
  data: Obj,
  signal: AbortSignal,
  fetchFn: FetchLike,
): Promise<unknown> {
  const cornerstoneParam = {
    protocol: "V2",
    console: "ONE_CONSOLE",
    productCode: "p_efm",
    switchUserType: 3,
    consoleSite: "BAILIAN_ALIYUN",
  };
  const params = JSON.stringify({ Api: api, V: "1.0", Data: { ...data, cornerstoneParam } });
  const query = new URLSearchParams({ action: "BroadScopeAspnGateway", product: "sfm_bailian", api });
  const res = await fetchFn(`${GATEWAY_URL}?${query}`, {
    method: "POST",
    redirect: "error",
    signal,
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ params, region: "cn-beijing" }).toString(),
  });
  const body = await readJson(res);
  // Failures arrive as HTTP 200 with { success: false, errorCode } inside.
  const code = findDeep(body, "success", (value): value is false => value === false) === false
    ? findDeep(body, "errorCode", isText) ?? "未知错误"
    : undefined;
  if (code) {
    const missing = code.endsWith("NoPermission") ? findDeep(body, "errorMsg", isText)?.slice(0, 200) : undefined;
    throw new Error(`百炼控制台拒绝了查询（${code}${missing ? `，缺少权限 ${missing}` : ""}）`);
  }
  if (!res.ok || !isRecord(body)) throw new Error(`百炼控制台查询失败（HTTP ${res.status}）`);
  return body;
}

// --- tool allowances -----------------------------------------------------------

export interface Allowance {
  total: number;
  left: number;
  unit: string;
  /** Unix ms. */
  endsAt?: number;
}

/** Remaining allowance per MCP code; a service absent from the plan is absent here. */
export async function fetchToolAllowances(
  key: AccessKey,
  fetchFn: FetchLike,
  signal: AbortSignal = AbortSignal.timeout(QUERY_TIMEOUT_MS),
): Promise<Map<string, Allowance>> {
  const token = await fetchConsoleToken(key, signal, fetchFn);
  const [tools, allowances] = await Promise.all([
    callConsole(token, API_TOOLS, {}, signal, fetchFn),
    callConsole(token, API_ALLOWANCES, { queryTokenPlanEquityInfoRequest: { requestId: randomUUID() } }, signal, fetchFn),
  ]);
  const items = findDeep(tools, "items", isList)?.filter(isRecord);
  const grants = findDeep(allowances, "tokenPlanEquityInfos", isList)?.filter(isRecord);
  if (!items || !grants) throw new Error("百炼控制台返回的额度格式无法识别");

  const result = new Map<string, Allowance>();
  for (const [server, title] of Object.entries(SERVICE_TITLES)) {
    const item = items.find((entry) => typeof entry.title === "string" && entry.title.startsWith(title));
    const codes = item && isList(item.planCodes) ? item.planCodes : [];
    const grant = grants.find((entry) => isText(entry.equityType) && codes.includes(entry.equityType));
    if (!item || !grant || !isNumber(grant.totalQuota) || !isNumber(grant.availableQuota)) continue;
    const unit = item.quotaUnit ?? child(item, "priceInfo")?.unit;
    result.set(server, {
      total: grant.totalQuota,
      left: grant.availableQuota,
      unit: isText(unit) ? unit : "",
      ...(isNumber(grant.instanceEndTime) ? { endsAt: grant.instanceEndTime } : {}),
    });
  }
  return result;
}

interface Reading {
  at: number;
  allowances: Map<string, Allowance>;
  /** Last local deduction per MCP code. */
  deductedAt: Map<string, number>;
}

const formatTime = (ms: number) =>
  new Date(ms).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai", dateStyle: "short", timeStyle: "short" });

/** Stop waiting when `signal` fires; the shared refresh itself carries on for the others. */
function untilAborted<T>(work: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return work;
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason as Error);
    if (signal.aborted) abort();
    signal.addEventListener("abort", abort, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}

/**
 * Characters as counted against the speech allowance. Bailian's speech pricing has
 * counted a Chinese character as two, and the MCP page does not say which rule it
 * uses, so take the larger: over-counting stops early, under-counting costs money.
 */
export function speechCharacters(text: string): number {
  return [...text].reduce((sum, char) => sum + (/\p{Script=Han}/u.test(char) ? 2 : 1), 0);
}

export interface QuotaRequest {
  /** MCP code, e.g. `WebFetch`. */
  server: string;
  /** In the allowance's own unit: calls, images, characters or seconds. */
  amount?: number;
  fetchFn: FetchLike;
  signal?: AbortSignal;
}

/**
 * Returns a function that resolves once `amount` has been set aside, and throws
 * when it is not left or cannot be verified: an unverifiable call may be billed.
 * Without an AccessKey there is nothing to check against, so calls pass.
 */
export function createQuotaGuard(now: () => number = Date.now) {
  const readings = new Map<string, Reading>();
  const pending = new Map<string, Promise<Reading>>();

  const refresh = async (key: AccessKey, fetchFn: FetchLike): Promise<Reading> => {
    const allowances = await fetchToolAllowances(key, fetchFn);
    const previous = readings.get(key.id);
    const deductedAt = previous?.deductedAt ?? new Map<string, number>();
    for (const [server, fresh] of allowances) {
      const local = previous?.allowances.get(server);
      const samePeriod = local?.endsAt === fresh.endsAt && local?.total === fresh.total;
      const recent = now() - (deductedAt.get(server) ?? -Infinity) < LAG_MS;
      if (local && samePeriod && recent) fresh.left = Math.min(fresh.left, local.left);
    }
    const reading = { at: now(), allowances, deductedAt };
    readings.set(key.id, reading);
    return reading;
  };

  /** Concurrent callers share one refresh, so it is not tied to any single caller's signal. */
  const read = (key: AccessKey, fetchFn: FetchLike): Promise<Reading> => {
    const known = readings.get(key.id);
    if (known && now() - known.at < READING_TTL_MS) return Promise.resolve(known);
    let running = pending.get(key.id);
    if (!running) {
      running = refresh(key, fetchFn).finally(() => pending.delete(key.id));
      pending.set(key.id, running);
    }
    return running;
  };

  return async ({ server, amount = 1, fetchFn, signal }: QuotaRequest): Promise<void> => {
    const title = SERVICE_TITLES[server] ?? server;
    let reading: Reading;
    try {
      const key = resolveAccessKey();
      if (!key) return;
      reading = await untilAborted(read(key, fetchFn), signal);
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      throw new Error(`无法确认百炼「${title}」的剩余额度，为避免扣费没有调用：${reason}`, { cause: err });
    }
    const allowance = reading.allowances.get(server);
    if (!allowance) throw new Error(`百炼「${title}」没有可用的免费额度，为避免扣费没有调用`);
    const { left, total, unit, endsAt } = allowance;
    // No await between this check and the deduction: parallel calls cannot spend the same unit.
    if (left < amount || (endsAt !== undefined && endsAt <= now())) {
      const reset = endsAt === undefined ? "" : `，${formatTime(endsAt)} 到期`;
      throw new Error(
        `百炼「${title}」免费额度不足：需要 ${amount}${unit}，剩 ${left}/${total}${unit}${reset}。为避免扣费没有调用`,
      );
    }
    allowance.left = left - amount;
    reading.deductedAt.set(server, now());
  };
}

/** Shared by every Bailian call in the process, so they draw on one ledger. */
export const reserveQuota = createQuotaGuard();

// --- plan usage in OpenClaw's own surfaces -------------------------------------

const WINDOW_KEY = /^per(\d+)(Hour|Day|Week|Month)Percentage$/;
const UNIT_LABEL: Record<string, string> = { Hour: "h", Day: "d", Week: "w", Month: "mo" };

const isUsage = (value: unknown): value is Obj =>
  isRecord(value) && Object.keys(value).some((key) => WINDOW_KEY.test(key));

function findUsage(node: unknown): Obj | undefined {
  if (isUsage(node)) return node;
  if (typeof node !== "object" || node === null) return undefined;
  for (const value of Object.values(node)) {
    const hit = findUsage(value);
    if (hit) return hit;
  }
  return undefined;
}

export async function fetchPlanUsage(key: AccessKey, fetchFn: FetchLike, signal: AbortSignal): Promise<UsageSnapshot> {
  const token = await fetchConsoleToken(key, signal, fetchFn);
  const usage = findUsage(await callConsole(token, API_PLAN_USAGE, {}, signal, fetchFn));
  if (!usage) throw new Error("百炼控制台没有返回 Token Plan 用量");
  const windows = Object.entries(usage).flatMap(([name, value]) => {
    const match = WINDOW_KEY.exec(name);
    if (!match || !isNumber(value)) return [];
    const [, count, unit] = match as unknown as [string, string, string];
    const resetAt = usage[`per${count}${unit}ResetTime`];
    return [
      {
        label: `${count}${UNIT_LABEL[unit]}`,
        usedPercent: Math.max(0, Math.min(100, value * 100)), // upstream reports a fraction
        ...(isNumber(resetAt) ? { resetAt } : {}),
      },
    ];
  });
  const { per1MonthUsedCredits: used, per1MonthTotalCredits: limit, per1MonthResetTime: resetAt } = usage;
  return {
    provider: BAILIAN_PROVIDER_ID,
    displayName: "百炼 Token Plan",
    windows,
    ...(isNumber(used) && isNumber(limit) && limit > 0
      ? {
          billing: [
            {
              type: "budget" as const,
              used: Math.round(used),
              limit,
              unit: "Credits",
              period: "month",
              ...(isNumber(resetAt) ? { resetAt } : {}),
            },
          ],
        }
      : {}),
  };
}

/**
 * A provider that offers no models, only usage. It cannot be registered as
 * `qwen-token-plan`: that id belongs to the official qwen plugin, and the host
 * takes ALL hooks of an id from the first plugin claiming it, so sharing the id
 * (or a hookAlias) could disable the user's models.
 */
export function createPlanUsageProvider(): ProviderPlugin {
  return {
    id: BAILIAN_PROVIDER_ID,
    label: "百炼 Token Plan",
    auth: [],
    resolveUsageAuth: async () => {
      const key = resolveAccessKey();
      return key ? { token: key.id } : { handled: true };
    },
    fetchUsageSnapshot: async ({ timeoutMs, fetchFn }) => {
      const key = resolveAccessKey();
      if (!key) return null;
      return fetchPlanUsage(key, (url, init) => fetchFn(url, init), AbortSignal.timeout(timeoutMs));
    },
  };
}

/** No-op on hosts that predate provider plugins. */
export function registerPlanUsage(api: OpenClawPluginApi): void {
  if (typeof api.registerProvider === "function") api.registerProvider(createPlanUsageProvider());
}

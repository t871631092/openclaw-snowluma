import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createPlanUsageProvider,
  createQuotaGuard,
  fetchToolAllowances,
  registerPlanUsage,
  signTokenRequest,
  speechCharacters,
} from "../src/bailian-quota.js";
import { createBailianTools } from "../src/bailian-tools.js";
import { createBailianWebSearchProvider } from "../src/web-search.js";

type Obj = Record<string, any>;

const RESET = Date.UTC(2027, 0, 1);
const NOW = Date.UTC(2026, 11, 24);
const KEY = { id: "LTAItest", secret: "sk-secret" };
const envelope = (data: unknown) => ({ code: "200", data: { success: true, DataV2: { data: { data } } } });
const denied = (errorCode: string, errorMsg = errorCode) => ({ code: "200", data: { success: false, errorCode, errorMsg } });

const TOOLS = [
  { title: "图像生成 MCP", planCodes: ["img_std", "img_pro"], quotaUnit: "张" },
  { title: "网页解析 MCP", planCodes: ["fetch_std"], priceInfo: { unit: "次" } },
  { title: "视频生成", planCodes: [] },
];

/** Hand-written console double; `left` is live, so tests can move the upstream figure. */
function fakeConsole(overrides: { token?: () => Response; allowances?: () => unknown; usage?: () => unknown } = {}) {
  const left: Obj = { img_std: 3, fetch_std: 1 };
  const requests: { url: string; init: RequestInit }[] = [];
  const fetchFn = vi.fn(async (url: string, init: RequestInit) => {
    requests.push({ url, init });
    if (url.includes("generateAccessToken")) return overrides.token?.() ?? Response.json({ cliAccessToken: " tok " });
    if (url.includes("token-plan.detail")) return Response.json(envelope({ items: TOOLS }));
    if (url.includes("queryTokenPlanEquityInfo")) {
      const tokenPlanEquityInfos = Object.entries(left).map(([equityType, availableQuota]) => ({
        equityType,
        totalQuota: 20,
        availableQuota,
        instanceEndTime: RESET,
      }));
      return Response.json(overrides.allowances?.() ?? envelope({ tokenPlanEquityInfos }));
    }
    return Response.json(
      overrides.usage?.() ??
        envelope({
          per1MonthPercentage: 0.226,
          per1MonthUsedCredits: 18076.497895,
          per1MonthTotalCredits: 80000,
          per1MonthResetTime: RESET,
          promoTotalCredits: 0,
        }),
    );
  });
  const refreshes = () => requests.filter(({ url }) => url.includes("generateAccessToken")).length;
  return { fetchFn, requests, left, refreshes };
}

beforeEach(() => {
  vi.stubEnv("ALIBABA_CLOUD_ACCESS_KEY_ID", KEY.id);
  vi.stubEnv("ALIBABA_CLOUD_ACCESS_KEY_SECRET", KEY.secret);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("console access", () => {
  it("signs the token request the way bailian-cli does", () => {
    // Expected value produced by bailian-cli 2.27.1's own signer for the same input.
    const headers = signTokenRequest(
      { id: "LTAIx", secret: "sec" },
      new Date("2026-12-24T01:02:03.456Z"),
      "11111111-2222-4333-8444-555555555555",
    );
    expect(headers.authorization).toBe("ACS3-HMAC-SHA256 Credential=LTAIx,SignedHeaders=content-type;host;x-acs-action;x-acs-content-sha256;x-acs-date;x-acs-signature-nonce;x-acs-version,Signature=a43693ffa4dd806e7c1e0cb42e1384153c180c26c03bdf670fb1c2eafb5bae96");
    expect(headers.host).toBeUndefined();
  });

  it("maps allowances to MCP codes and leaves out services the plan does not grant", async () => {
    const { fetchFn, requests } = fakeConsole();
    expect(Object.fromEntries(await fetchToolAllowances(KEY, fetchFn))).toEqual({
      TextGenerateImage: { total: 20, left: 3, unit: "张", endsAt: RESET },
      WebFetch: { total: 20, left: 1, unit: "次", endsAt: RESET },
    });
    expect((requests[1]!.init.headers as Obj).Authorization).toBe("Bearer tok");
    expect(JSON.stringify(requests)).not.toContain(KEY.secret);
  });

  it("names the missing RAM permission without echoing the account details", async () => {
    const { fetchFn } = fakeConsole({
      token: () =>
        Response.json({ Code: "NoPermission", AccessDeniedDetail: { AuthPrincipalOwnerId: "157431" } }, { status: 403 }),
    });
    const error = await fetchToolAllowances(KEY, fetchFn).catch((err: Error) => err.message);
    expect(error).toContain("modelstudio:GenerateCLIAccessToken");
    expect(error).not.toContain("157431");
  });

  it("names the missing console permission", async () => {
    const { fetchFn } = fakeConsole({
      allowances: () => denied("BailianGateway.AuthorityPolicies.NoPermission", '{"authorityPolicies":["智能体-操作"]}'),
    });
    await expect(fetchToolAllowances(KEY, fetchFn)).rejects.toThrow("智能体-操作");
  });
});

describe("quota guard", () => {
  it("deducts locally between readings and refuses once the allowance is gone", async () => {
    const { fetchFn, refreshes } = fakeConsole();
    const reserve = createQuotaGuard(() => NOW);
    await reserve({ server: "TextGenerateImage", amount: 2, fetchFn });
    await expect(reserve({ server: "TextGenerateImage", amount: 2, fetchFn })).rejects.toThrow(/需要 2张，剩 1\/20张.*2027/);
    await reserve({ server: "TextGenerateImage", fetchFn });
    expect(refreshes()).toBe(1);
  });

  it("lets only one of two parallel calls take the last unit, on one refresh", async () => {
    const { fetchFn, refreshes } = fakeConsole();
    const reserve = createQuotaGuard(() => NOW);
    const outcomes = await Promise.allSettled([
      reserve({ server: "WebFetch", fetchFn }),
      reserve({ server: "WebFetch", fetchFn }),
    ]);
    expect(outcomes.map(({ status }) => status)).toEqual(["fulfilled", "rejected"]);
    expect(refreshes()).toBe(1);
  });

  it("keeps its own count while upstream lags, then trusts upstream again", async () => {
    const { fetchFn } = fakeConsole();
    let now = NOW;
    const reserve = createQuotaGuard(() => now);
    await reserve({ server: "WebFetch", fetchFn });
    now += 61_000; // upstream still says 1 left
    await expect(reserve({ server: "WebFetch", fetchFn })).rejects.toThrow("额度不足");
    now += 11 * 60_000;
    await expect(reserve({ server: "WebFetch", fetchFn })).resolves.toBeUndefined();
  });

  it("refuses when the allowance expired, is not granted, or cannot be read", async () => {
    const { fetchFn } = fakeConsole();
    await expect(createQuotaGuard(() => RESET)({ server: "WebFetch", fetchFn })).rejects.toThrow("到期");
    await expect(createQuotaGuard(() => NOW)({ server: "CodeInterpreter", fetchFn })).rejects.toThrow("没有可用的免费额度");

    const broken = fakeConsole({ allowances: () => envelope({}) });
    const reserve = createQuotaGuard(() => NOW);
    await expect(reserve({ server: "WebFetch", fetchFn: broken.fetchFn })).rejects.toThrow("无法确认");
    // A failed reading is not cached.
    await expect(reserve({ server: "WebFetch", fetchFn })).resolves.toBeUndefined();
  });

  it("skips the check without an AccessKey, but not with half of one", async () => {
    const { fetchFn } = fakeConsole();
    vi.stubEnv("ALIBABA_CLOUD_ACCESS_KEY_SECRET", "");
    await expect(createQuotaGuard()({ server: "WebFetch", fetchFn })).rejects.toThrow("要一起设置");
    vi.stubEnv("ALIBABA_CLOUD_ACCESS_KEY_ID", "");
    await expect(createQuotaGuard()({ server: "WebFetch", fetchFn })).resolves.toBeUndefined();
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("stops waiting when the caller cancels", async () => {
    const fetchFn = vi.fn(() => new Promise<Response>(() => undefined));
    const controller = new AbortController();
    const waiting = createQuotaGuard()({ server: "WebFetch", fetchFn, signal: controller.signal });
    controller.abort(new Error("cancelled"));
    await expect(waiting).rejects.toThrow("cancelled");
    await expect(createQuotaGuard()({ server: "WebFetch", fetchFn, signal: controller.signal })).rejects.toThrow("cancelled");
  });

  it("counts Chinese characters as two", () => {
    expect(speechCharacters("你好, ok")).toBe(8);
  });

  it("keeps every Bailian surface from reaching its MCP server", async () => {
    // Neither service is granted by the fake plan.
    vi.stubEnv("ALIBABA_CLOUD_ACCESS_KEY_ID", "LTAIsurfaces");
    const { fetchFn, requests } = fakeConsole();
    const config = { plugins: { entries: { "openclaw-snowluma": { config: { webSearch: { apiKey: "sk-test" } } } } } };
    const python = createBailianTools(() => config, { fetchFn }).find(({ name }) => name === "bailian_run_python")!;
    const result = (await python.execute("id", { code: "print(1)" })) as Obj;
    expect(result.content[0].text).toContain("没有可用的免费额度");
    const search = createBailianWebSearchProvider({ fetchFn }).createTool({ config } as never) as Obj;
    expect(await search.execute({ query: "x" })).toMatchObject({ error: "bailian_search_failed" });
    expect(requests.some(({ url }) => url.includes("/mcps/"))).toBe(false);
  });
});

describe("plan usage", () => {
  const context = (fetchFn: unknown) => ({ timeoutMs: 1000, fetchFn }) as never;

  it("reports the plan's windows and Credits", async () => {
    const provider = createPlanUsageProvider();
    expect(await provider.resolveUsageAuth!({} as never)).toEqual({ token: KEY.id });
    expect(await provider.fetchUsageSnapshot!(context(fakeConsole().fetchFn))).toEqual({
      provider: "bailian",
      displayName: "百炼 Token Plan",
      windows: [{ label: "1mo", usedPercent: 22.6, resetAt: RESET }],
      billing: [{ type: "budget", used: 18076, limit: 80000, unit: "Credits", period: "month", resetAt: RESET }],
    });
  });

  it("fails loudly on an unknown layout and stays quiet without an AccessKey", async () => {
    const provider = createPlanUsageProvider();
    const { fetchFn } = fakeConsole({ usage: () => envelope({}) });
    await expect(provider.fetchUsageSnapshot!(context(fetchFn))).rejects.toThrow("没有返回");
    vi.stubEnv("ALIBABA_CLOUD_ACCESS_KEY_ID", "");
    vi.stubEnv("ALIBABA_CLOUD_ACCESS_KEY_SECRET", "");
    expect(await provider.resolveUsageAuth!({} as never)).toEqual({ handled: true });
    expect(await provider.fetchUsageSnapshot!(context(fetchFn))).toBeNull();
  });

  it("matches the manifest and never claims the official qwen plugin's ids", () => {
    const api = { registerProvider: vi.fn() };
    registerPlanUsage(api as never);
    registerPlanUsage({} as never);
    const provider = api.registerProvider.mock.calls[0]![0] as Obj;
    const manifest = JSON.parse(readFileSync("openclaw.plugin.json", "utf8")) as Obj;
    expect(manifest.contracts.usageProviders).toEqual([provider.id]);
    expect(manifest.providers).toEqual([provider.id]);
    expect(Object.keys(manifest.providerUsageAuthEnvVars)).toEqual([provider.id]);
    expect([provider.id, ...(provider.aliases ?? []), ...(provider.hookAliases ?? [])]).toEqual(["bailian"]);
  });
});

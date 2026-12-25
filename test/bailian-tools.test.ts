import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isBailianConfigured } from "../src/bailian.js";
import {
  BAILIAN_TOOL_NAMES,
  createBailianImageProvider,
  createBailianSpeechProvider,
  createBailianTools,
  createBailianWebFetchProvider,
  registerBailianTools,
} from "../src/bailian-tools.js";

type Obj = Record<string, any>;

const PNG = Buffer.from("89504e470d0a1a0a00000000", "hex");
const WAV = Buffer.from("RIFF\0\0\0\0WAVEfmt ", "latin1");
const configWith = (apiKey: unknown) =>
  ({ plugins: { entries: { "openclaw-snowluma": { config: { webSearch: { apiKey } } } } } }) as never;
const CONFIG = configWith("sk-test");
const text = (value: unknown) => ({
  content: [{ type: "text", text: typeof value === "string" ? value : JSON.stringify(value) }],
});

/** Hand-written MCP server double that answers every tool call with `result`. */
function fakeServer(result: unknown, status = 200) {
  const calls: { url: string; name: string; args: Obj }[] = [];
  const fetchFn = vi.fn(async (url: string, init: RequestInit) => {
    init.signal?.throwIfAborted();
    const message = JSON.parse(init.body as string) as Obj;
    if (status !== 200) return new Response("denied", { status });
    if (message.id === undefined) return new Response(null, { status: 202 });
    if (message.method === "tools/call") calls.push({ url, name: message.params.name, args: message.params.arguments });
    const body = message.method === "initialize" ? { protocolVersion: "2025-03-26" } : result;
    return Response.json({ jsonrpc: "2.0", id: message.id, result: body });
  });
  return { fetchFn, calls };
}

function fakeDownloads(buffer: Buffer) {
  const readRemoteMediaBuffer = vi.fn(async (_options: { url: string; maxBytes?: number }) => ({ buffer }));
  return { readRemoteMediaBuffer, runtime: () => ({ channel: { media: { readRemoteMediaBuffer } } }) as never };
}

const mcp = (server: string) => `https://dashscope.aliyuncs.com/api/v1/mcps/${server}/mcp`;

beforeEach(() => {
  // An AccessKey on the machine running the tests must not switch the quota check on.
  for (const name of ["DASHSCOPE_API_KEY", "ALIBABA_CLOUD_ACCESS_KEY_ID", "ALIBABA_CLOUD_ACCESS_KEY_SECRET"]) {
    vi.stubEnv(name, "");
  }
});
afterEach(() => vi.unstubAllEnvs());

describe("host compatibility", () => {
  it("answers both the synchronous and the async readiness hook", async () => {
    for (const provider of [createBailianImageProvider(), createBailianSpeechProvider()] as Obj[]) {
      for (const [cfg, expected] of [[CONFIG, true], [{}, false]] as const) {
        expect(provider.isConfigured({ cfg })).toBe(expected);
        await expect(provider.isConfiguredAsync({ cfg })).resolves.toBe(expected);
      }
    }
  });

  it("keeps every tool out of Tool Search deferral", () => {
    for (const tool of createBailianTools(() => CONFIG)) expect(tool).toMatchObject({ catalogMode: "direct-only" });
  });
});

describe("isBailianConfigured", () => {
  it("accepts ordinary keys and SecretRefs, and rejects Token Plan model keys", () => {
    expect(isBailianConfigured({})).toBe(false);
    expect(isBailianConfigured(CONFIG)).toBe(true);
    expect(isBailianConfigured(configWith({ source: "file", id: "x" }))).toBe(true);
    expect(isBailianConfigured(configWith("sk-sp-plan"))).toBe(false);
    vi.stubEnv("DASHSCOPE_API_KEY", "sk-env");
    expect(isBailianConfigured({})).toBe(true);
  });
});

describe("web_fetch provider", () => {
  const run = (server: ReturnType<typeof fakeServer>, signal?: AbortSignal) =>
    createBailianWebFetchProvider({ fetchFn: server.fetchFn })
      .createTool({ config: CONFIG })!
      .execute({ url: "https://a.example/" }, { signal });

  it("returns plain text or the body of a JSON page", async () => {
    const plain = fakeServer(text("# Hello"));
    expect(await run(plain)).toEqual({ text: "# Hello", extractor: "bailian" });
    expect(plain.calls).toEqual([{ url: mcp("WebFetch"), name: "web_fetch", args: { url: "https://a.example/" } }]);
    expect(await run(fakeServer(text({ title: "T", content: "body" })))).toMatchObject({ title: "T", text: "body" });
  });

  it("throws on tool errors, empty pages, bad keys and cancellation", async () => {
    await expect(run(fakeServer({ ...text("quota used up"), isError: true }))).rejects.toThrow("quota used up");
    await expect(run(fakeServer({ content: [] }))).rejects.toThrow("no content");
    await expect(run(fakeServer({}, 401))).rejects.toThrow(/HTTP 401.*sk-sp-/);
    await expect(run(fakeServer(text("x")), AbortSignal.abort())).rejects.toThrow();
  });

  it("stores the key where the other Bailian services read it", () => {
    const provider = createBailianWebFetchProvider();
    const target = {} as never;
    provider.setConfiguredCredentialValue!(target, "sk-new");
    expect(target).toEqual(configWith("sk-new"));
    expect(provider.getConfiguredCredentialValue!(target)).toBe("sk-new");
  });
});

describe("image_generate provider", () => {
  const request = (extra: Obj = {}) =>
    ({ provider: "bailian", model: "image-gen", prompt: "猫", cfg: CONFIG, ...extra }) as never;

  it("maps size, ratio and count, and downloads every result", async () => {
    const server = fakeServer(text({ results: ["https://oss.example/1.png", { url: "https://oss.example/2.png" }] }));
    const media = fakeDownloads(PNG);
    const provider = createBailianImageProvider({ fetchFn: server.fetchFn, runtime: media.runtime });
    const out = await provider.generateImage(request({ aspectRatio: "16:9", count: 2 }));
    expect(server.calls).toEqual([
      { url: mcp("TextGenerateImage"), name: "bailian_image_gen", args: { prompt: "猫", size: "1664*928", n: 2 } },
    ]);
    expect(out.images.map((i) => i.mimeType)).toEqual(["image/png", "image/png"]);
    expect(media.readRemoteMediaBuffer.mock.calls.map(([o]) => o.url)).toEqual([
      "https://oss.example/1.png",
      "https://oss.example/2.png",
    ]);

    await provider.generateImage(request({ size: "1328x1328" }));
    expect(server.calls[1].args).toEqual({ prompt: "猫", size: "1328*1328" });
  });

  it("rejects reference images, empty results, non-images and missing download support", async () => {
    const ok = fakeServer(text({ results: ["https://oss.example/1"] }));
    const make = (server = ok, buffer = PNG) =>
      createBailianImageProvider({ fetchFn: server.fetchFn, runtime: fakeDownloads(buffer).runtime });
    await expect(make().generateImage(request({ inputImages: [{}] }))).rejects.toThrow("reference images");
    expect(ok.calls).toHaveLength(0);
    await expect(make(fakeServer(text({ results: [] }))).generateImage(request())).rejects.toThrow("no image");
    await expect(make(ok, Buffer.from("<html>")).generateImage(request())).rejects.toThrow("not an image");
    await expect(createBailianImageProvider({ fetchFn: ok.fetchFn }).generateImage(request())).rejects.toThrow(
      "download helper",
    );
  });
});

describe("tts provider", () => {
  const request = (extra: Obj = {}) =>
    ({ text: "你好", cfg: CONFIG, providerConfig: {}, target: "audio-file", timeoutMs: 5000, ...extra }) as never;

  it("prefers the per-request voice and detects the format from the bytes", async () => {
    const server = fakeServer(text({ result: "https://oss.example/a", request_id: "r" }));
    const provider = createBailianSpeechProvider({ fetchFn: server.fetchFn, runtime: fakeDownloads(WAV).runtime });
    const out = await provider.synthesize(request({ providerConfig: { speakerVoice: "温柔女声" } }));
    expect(out).toMatchObject({ outputFormat: "wav", fileExtension: ".wav", voiceCompatible: false });
    await provider.synthesize(
      request({ providerConfig: { speakerVoice: "温柔女声" }, providerOverrides: { voice: "童声男" } }),
    );
    await provider.synthesize(request());
    expect(server.calls.map((c) => c.args)).toEqual([
      { text: "你好", voice: "温柔女声" },
      { text: "你好", voice: "童声男" },
      { text: "你好" },
    ]);
    expect(server.calls[0]).toMatchObject({ url: mcp("TextGenerateSpeech"), name: "bailian_tts" });
  });

  it.each([
    ["ID3\x03", "mp3"],
    ["\xff\xfb\x90", "mp3"],
    ["OggS", "ogg"],
    ["fLaC", "flac"],
  ])("recognises %j as %s", async (head, format) => {
    const provider = createBailianSpeechProvider({
      fetchFn: fakeServer(text({ result: "https://oss.example/a" })).fetchFn,
      runtime: fakeDownloads(Buffer.from(head, "latin1")).runtime,
    });
    expect((await provider.synthesize(request())).outputFormat).toBe(format);
  });

  it("throws without a url or with bytes that are not audio", async () => {
    const make = (result: unknown) =>
      createBailianSpeechProvider({
        fetchFn: fakeServer(text(result)).fetchFn,
        runtime: fakeDownloads(Buffer.from("<html>")).runtime,
      });
    await expect(make({}).synthesize(request())).rejects.toThrow("no audio");
    await expect(make({ result: "https://oss.example/a" }).synthesize(request())).rejects.toThrow("not recognisable");
  });
});

describe("agent tools", () => {
  const run = async (name: string, params: Obj, server: ReturnType<typeof fakeServer>, config = CONFIG) => {
    const tool = createBailianTools(() => config, { fetchFn: server.fetchFn }).find((t) => t.name === name)!;
    return (await tool.execute("id", params)) as { content: { text: string }[]; details: Obj };
  };

  it.each([
    ["bailian_poi_search", { query: "火锅" }, "VerticalSearch", "poi_search", { query: "火锅" }],
    ["bailian_medical_search", { query: "头疼" }, "VerticalSearch", "medical_search", { query: "头疼" }],
    ["bailian_run_python", { code: "  print(1)\n" }, "CodeInterpreter", "execute_code", { code: "  print(1)\n" }],
    [
      "bailian_speech_to_text",
      { url: "https://a.example/a.mp3" },
      "SpeechGenerateText",
      "bailian_speech_to_text",
      { file_urls: ["https://a.example/a.mp3"] },
    ],
  ])("%s calls its service and marks the answer untrusted", async (name, params, service, tool, args) => {
    const server = fakeServer(text("answer"));
    const out = await run(name, params, server);
    expect(server.calls).toEqual([{ url: mcp(service), name: tool, args }]);
    expect(out.details.status).toBe("ok");
    expect(out.content[0].text).toMatch(/EXTERNAL_UNTRUSTED_CONTENT[\s\S]*\nanswer\n/);
  });

  it("joins transcripts", async () => {
    const out = await run("bailian_speech_to_text", { url: "https://a.example/a" }, fakeServer(text({ results: ["一", "二"] })));
    expect(out.content[0].text).toContain("\n一\n二\n");
  });

  it("reports failures instead of throwing", async () => {
    const server = fakeServer(text("x"));
    expect((await run("bailian_speech_to_text", { url: "file:///etc/passwd" }, server)).details.status).toBe("failed");
    expect((await run("bailian_poi_search", {}, server)).content[0].text).toContain("query required");
    expect((await run("bailian_poi_search", { query: "x" }, server, configWith({ source: "x" }))).content[0].text).toContain(
      "unresolved",
    );
    expect(server.calls).toHaveLength(0);
  });
});

describe("registration", () => {
  function register() {
    const api = {
      registerWebFetchProvider: vi.fn(),
      registerImageGenerationProvider: vi.fn(),
      registerSpeechProvider: vi.fn(),
      registerTool: vi.fn(),
    };
    registerBailianTools(api as never);
    return api;
  }

  it("matches the manifest", () => {
    const manifest = JSON.parse(readFileSync(new URL("../openclaw.plugin.json", import.meta.url), "utf8"));
    const api = register();
    expect(manifest.contracts.webFetchProviders).toEqual([api.registerWebFetchProvider.mock.calls[0][0].id]);
    expect(manifest.contracts.imageGenerationProviders).toEqual([
      api.registerImageGenerationProvider.mock.calls[0][0].id,
    ]);
    expect(manifest.contracts.speechProviders).toEqual([api.registerSpeechProvider.mock.calls[0][0].id]);
    expect(manifest.contracts.tools).toEqual(expect.arrayContaining(BAILIAN_TOOL_NAMES));
    expect(Object.keys(manifest.toolMetadata)).toEqual(BAILIAN_TOOL_NAMES);
  });

  it("offers the tools only with a usable key, and tolerates hosts without the APIs", () => {
    const [factory, options] = register().registerTool.mock.calls[0];
    expect(options.names).toEqual(BAILIAN_TOOL_NAMES);
    expect(factory({ config: {} })).toBeNull();
    expect(factory({ config: {}, getRuntimeConfig: () => CONFIG }).map((t: Obj) => t.name)).toEqual(BAILIAN_TOOL_NAMES);
    expect(() => registerBailianTools({} as never)).not.toThrow();
  });
});

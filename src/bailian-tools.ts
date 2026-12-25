/**
 * The Bailian services with a monthly Token Plan allowance, other than search
 * (`web-search.ts`). Where OpenClaw already has a tool for the job, the service
 * plugs in behind it as a provider; the rest become tools of our own:
 *
 * | Service (MCP code)                | Surface                                   |
 * |-----------------------------------|-------------------------------------------|
 * | 网页解析 (`WebFetch`)              | `web_fetch` provider                      |
 * | 图像生成 (`TextGenerateImage`)     | `image_generate` provider                 |
 * | 语音合成 (`TextGenerateSpeech`)    | `tts` provider                            |
 * | 垂类搜索 (`VerticalSearch`)        | `bailian_poi_search`, `bailian_medical_search` |
 * | 代码解释器 (`CodeInterpreter`)     | `bailian_run_python`                      |
 * | 语音识别 (`SpeechGenerateText`)    | `bailian_speech_to_text`                  |
 *
 * Speech recognition is not a media-understanding provider because the host
 * hands those raw audio bytes, while this service only accepts public URLs.
 *
 * Tool names and parameters come from each service's marketplace page
 * (https://agent.console.aliyun.com/store/mcp); the result layouts of the image
 * and speech services from the official `bailian-cli`.
 */
import type { TSchema } from "typebox";
import type { OpenClawPluginApi } from "openclaw/plugin-sdk/core";
import {
  BAILIAN_PROVIDER_ID,
  callBailianTool,
  CREDENTIAL_PATH,
  deadline,
  isBailianConfigured,
  isRecord,
  nonNegative,
  pickString,
  PLUGIN_ID,
  pluginWebSearchConfig,
  resultObject,
  resultText,
  wrapUntrusted,
  type BailianCall,
  type Obj,
} from "./bailian.js";
import { reserveQuota, speechCharacters } from "./bailian-quota.js";
import { sniffImageMagic, type MediaRuntimeLike } from "./image.js";
import type { FetchLike } from "./mcp-http.js";
import { DIRECT_ONLY, readStringParam } from "./params.js";

type WebFetchProvider = Parameters<OpenClawPluginApi["registerWebFetchProvider"]>[0];
type ImageProvider = Parameters<OpenClawPluginApi["registerImageGenerationProvider"]>[0];
type SpeechProvider = Parameters<OpenClawPluginApi["registerSpeechProvider"]>[0];
type AgentTool = Exclude<
  Parameters<OpenClawPluginApi["registerTool"]>[0],
  ((...args: never[]) => unknown) | { contextVersion: unknown }
>;

const DOCS_URL = "https://t871631092.github.io/openclaw-snowluma/guide/bailian-tools";
const FETCH_TIMEOUT_SECONDS = 30;
const IMAGE_TIMEOUT_MS = 180_000;
const SPEECH_TIMEOUT_MS = 60_000;
const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
const MAX_AUDIO_BYTES = 50 * 1024 * 1024;
const MAX_TOOL_CHARS = 20_000;

/**
 * openclaw 2027.1 drops the synchronous hook, older hosts know only that one.
 * A host that knows both prefers the async one.
 */
const configuredHooks = {
  isConfigured: ({ cfg }: { cfg?: unknown }) => isBailianConfigured(cfg),
  isConfiguredAsync: async ({ cfg }: { cfg?: unknown }) => isBailianConfigured(cfg),
};

export interface BailianDeps {
  fetchFn?: FetchLike;
  /** Read lazily: the runtime may not be ready while the plugin registers. */
  runtime?: () => MediaRuntimeLike | undefined;
}

/** `amount` is what the call draws from its allowance, in that allowance's unit; one call by default. */
async function callWith(deps: BailianDeps, { amount, ...call }: Omit<BailianCall, "fetchFn"> & { amount?: number }) {
  const fetchFn: FetchLike = deps.fetchFn ?? ((url, init) => fetch(url, init));
  await reserveQuota({ server: call.server, amount, fetchFn, signal: call.signal });
  return callBailianTool({ ...call, fetchFn });
}

/** Fetch a generated file through the host's guarded downloader (SSRF guard, byte cap). */
async function download(url: string, maxBytes: number, signal: AbortSignal, deps: BailianDeps) {
  const media = deps.runtime?.()?.channel?.media;
  const read = media?.readRemoteMediaBuffer ?? media?.fetchRemoteMedia;
  if (!read) throw new Error("This OpenClaw runtime has no channel.media download helper.");
  const { buffer } = await read({ url, maxBytes, requestInit: { signal } });
  return Buffer.from(buffer);
}

// --- web_fetch ---------------------------------------------------------------

export function createBailianWebFetchProvider(deps: BailianDeps = {}): WebFetchProvider {
  return {
    id: BAILIAN_PROVIDER_ID,
    label: "阿里云百炼网页解析",
    hint: "Fetch pages as Markdown via Alibaba Bailian (WebFetch MCP)",
    credentialLabel: "百炼 API Key",
    envVars: ["DASHSCOPE_API_KEY"],
    placeholder: "sk-...",
    signupUrl: "https://bailian.console.aliyun.com/",
    docsUrl: DOCS_URL,
    autoDetectOrder: 190,
    credentialPath: CREDENTIAL_PATH,
    inactiveSecretPaths: [CREDENTIAL_PATH],
    // The key lives in the plugin's own config, never under `tools.web.fetch`.
    getCredentialValue: () => undefined,
    setCredentialValue: () => undefined,
    getConfiguredCredentialValue: (config) => pluginWebSearchConfig(config)?.apiKey,
    setConfiguredCredentialValue: (target, value) => {
      let node = target as Obj;
      for (const key of ["plugins", "entries", PLUGIN_ID, "config", "webSearch"]) {
        if (!isRecord(node[key])) node[key] = {};
        node = node[key] as Obj;
      }
      node.apiKey = value;
    },
    createTool: ({ config, fetchConfig }) => ({
      description: "Fetch a public web page as Markdown via Alibaba Bailian.",
      parameters: {
        type: "object",
        required: ["url"],
        properties: { url: { type: "string", description: "Public http(s) URL." } },
      },
      // The host wraps, truncates and caches the text it gets back.
      execute: async (args, context) => {
        const url = readStringParam(args, "url", { required: true });
        const seconds = nonNegative(fetchConfig?.timeoutSeconds, FETCH_TIMEOUT_SECONDS);
        const signal = deadline(seconds * 1000, context?.signal);
        const result = await callWith(deps, { config, server: "WebFetch", tool: "web_fetch", args: { url }, signal });
        const page = resultObject(result);
        const text = (page && pickString(page, ["markdown", "content", "text"])) ?? resultText(result);
        if (!text) throw new Error("Bailian WebFetch returned no content.");
        const title = page && pickString(page, ["title"]);
        return { text, extractor: BAILIAN_PROVIDER_ID, ...(title ? { title } : {}) };
      },
    }),
  };
}

// --- image_generate ----------------------------------------------------------

const SIZE_BY_RATIO: Record<string, string> = {
  "1:1": "1328x1328",
  "3:4": "1104x1472",
  "4:3": "1472x1104",
  "9:16": "928x1664",
  "16:9": "1664x928",
};

export function createBailianImageProvider(deps: BailianDeps = {}): ImageProvider {
  return {
    id: BAILIAN_PROVIDER_ID,
    label: "阿里云百炼图像生成",
    // The service picks the model itself; this only completes the "provider/model" ref.
    defaultModel: "image-gen",
    models: ["image-gen"],
    defaultTimeoutMs: IMAGE_TIMEOUT_MS,
    capabilities: {
      generate: { maxCount: 4, supportsSize: true, supportsAspectRatio: true },
      // Editing needs a publicly reachable source image; the host only has bytes.
      edit: { enabled: false },
      geometry: { sizes: Object.values(SIZE_BY_RATIO), aspectRatios: Object.keys(SIZE_BY_RATIO) },
    },
    ...configuredHooks,
    generateImage: async (req) => {
      if (req.inputImages?.length) throw new Error("Bailian image generation does not support reference images.");
      const signal = deadline(req.timeoutMs ?? IMAGE_TIMEOUT_MS);
      const size = req.size ?? (req.aspectRatio ? SIZE_BY_RATIO[req.aspectRatio] : undefined);
      const result = await callWith(deps, {
        config: req.cfg,
        server: "TextGenerateImage",
        tool: "bailian_image_gen",
        args: {
          prompt: req.prompt,
          ...(size ? { size: size.replace(/x/i, "*") } : {}),
          ...(req.count && req.count > 1 ? { n: req.count } : {}),
        },
        amount: Math.max(1, req.count ?? 1),
        signal,
      });
      const rows = resultObject(result)?.results;
      const urls = (Array.isArray(rows) ? rows : []).flatMap((row: unknown) => {
        const url = isRecord(row) ? row.url : row;
        return typeof url === "string" && url ? [url] : [];
      });
      if (urls.length === 0) {
        throw new Error(`Bailian returned no image: ${resultText(result).slice(0, 500) || "empty result"}`);
      }
      const images = await Promise.all(
        urls.map(async (url) => {
          const buffer = await download(url, MAX_IMAGE_BYTES, signal, deps);
          const mimeType = sniffImageMagic(buffer);
          if (!mimeType) throw new Error("Bailian returned a file that is not an image.");
          return { buffer, mimeType };
        }),
      );
      return { images, model: req.model };
    },
  };
}

// --- tts ---------------------------------------------------------------------

export const BAILIAN_VOICES = [
  "电商直播男",
  "电商直播女",
  "温柔女声",
  "沉稳男声",
  "英文男声",
  "英文女生",
  "老年女声",
  "老年男声",
  "童声男",
  "童声女",
];
const VOICE_KEYS = ["speakerVoice", "speakerVoiceId", "voice", "voiceName", "voiceId"];

function sniffAudioFormat(buffer: Buffer): string | undefined {
  const head = buffer.toString("latin1", 0, 12);
  if (head.startsWith("RIFF") && head.endsWith("WAVE")) return "wav";
  if (head.startsWith("OggS")) return "ogg";
  if (head.startsWith("fLaC")) return "flac";
  if (head.startsWith("ID3") || (buffer[0] === 0xff && ((buffer[1] ?? 0) & 0xe0) === 0xe0)) return "mp3";
  return undefined;
}

export function createBailianSpeechProvider(deps: BailianDeps = {}): SpeechProvider {
  return {
    id: BAILIAN_PROVIDER_ID,
    label: "阿里云百炼语音合成",
    autoSelectOrder: 190,
    defaultTimeoutMs: SPEECH_TIMEOUT_MS,
    voices: BAILIAN_VOICES,
    ...configuredHooks,
    listVoices: async () => BAILIAN_VOICES.map((id) => ({ id, name: id })),
    synthesize: async (req) => {
      const signal = deadline(req.timeoutMs);
      const voice = pickString(req.providerOverrides ?? {}, VOICE_KEYS) ?? pickString(req.providerConfig, VOICE_KEYS);
      const result = await callWith(deps, {
        config: req.cfg,
        server: "TextGenerateSpeech",
        tool: "bailian_tts",
        args: { text: req.text, ...(voice ? { voice } : {}) },
        amount: speechCharacters(req.text),
        signal,
      });
      const url = pickString(resultObject(result) ?? {}, ["result"]);
      if (!url) throw new Error(`Bailian returned no audio: ${resultText(result).slice(0, 500) || "empty result"}`);
      const audioBuffer = await download(url, MAX_AUDIO_BYTES, signal, deps);
      const format = sniffAudioFormat(audioBuffer);
      if (!format) throw new Error("Bailian returned a file that is not recognisable audio.");
      return {
        audioBuffer,
        outputFormat: format,
        fileExtension: `.${format}`,
        voiceCompatible: format === "ogg" || format === "mp3",
      };
    },
  };
}

// --- tools of our own ----------------------------------------------------------

interface ToolSpec {
  name: string;
  label: string;
  description: string;
  param: string;
  paramDescription: string;
  server: string;
  tool: string;
  timeoutMs: number;
  toArgs: (value: string) => Obj;
  render?: (result: Awaited<ReturnType<typeof callBailianTool>>) => string | undefined;
}

const TOOL_SPECS: ToolSpec[] = [
  {
    name: "bailian_poi_search",
    label: "百炼地点搜索",
    description:
      "搜索现实世界中的地点或商户（餐馆、商店、景点、医院等），可按位置、类别、距离、营业状态筛选。找地点或商户时优先用它；查新闻、评价文章等网页内容用 web_search，健康问题用 bailian_medical_search。",
    param: "query",
    paramDescription: "完整的地点搜索需求，包括位置范围和筛选条件。",
    server: "VerticalSearch",
    tool: "poi_search",
    timeoutMs: 60_000,
    toArgs: (query) => ({ query }),
  },
  {
    name: "bailian_medical_search",
    label: "百炼医疗检索",
    description:
      "检索医疗资料，回答症状、疾病、药物、检查、治疗、营养等健康问题。健康问题优先用它；查医疗新闻或政策用 web_search，找医院用 bailian_poi_search。不能替代医生诊断或紧急医疗服务。",
    param: "query",
    paramDescription: "需要检索和回答的医疗或健康问题。",
    server: "VerticalSearch",
    tool: "medical_search",
    timeoutMs: 60_000,
    toArgs: (query) => ({ query }),
  },
  {
    name: "bailian_run_python",
    label: "百炼代码解释器",
    description:
      "在百炼云端隔离沙箱里运行 Python 3.10 代码，用于数学计算和数据分析。不能访问本机文件，临时文件不保留；用 print 输出结果。",
    param: "code",
    paramDescription: "要运行的完整 Python 代码。",
    server: "CodeInterpreter",
    tool: "execute_code",
    timeoutMs: 120_000,
    toArgs: (code) => ({ code }),
  },
  {
    name: "bailian_speech_to_text",
    label: "百炼语音识别",
    description: "把公网可访问的音频或视频文件转写成文字。只接受 http(s) 地址，不接受本地文件。",
    param: "url",
    paramDescription: "音频或视频文件的公网 http(s) 地址。",
    server: "SpeechGenerateText",
    tool: "bailian_speech_to_text",
    timeoutMs: 300_000,
    toArgs: (url) => {
      if (!/^https?:\/\//i.test(url)) throw new Error("url must be a public http(s) address");
      return { file_urls: [url] };
    },
    render: (result) => {
      const rows = resultObject(result)?.results;
      if (!Array.isArray(rows)) return undefined;
      return rows.filter((row): row is string => typeof row === "string").join("\n");
    },
  },
];

export const BAILIAN_TOOL_NAMES = TOOL_SPECS.map((spec) => spec.name);

/** Like the SnowLuma tools, these never throw: a failure is a result the agent can read. */
export function createBailianTools(getConfig: () => unknown, deps: BailianDeps = {}): AgentTool[] {
  return TOOL_SPECS.map((spec) => ({
    name: spec.name,
    label: spec.label,
    description: spec.description,
    catalogMode: DIRECT_ONLY,
    parameters: {
      type: "object",
      required: [spec.param],
      properties: { [spec.param]: { type: "string", description: spec.paramDescription } },
    } as unknown as TSchema,
    async execute(_toolCallId: string, rawParams: unknown, callerSignal?: AbortSignal) {
      try {
        const value = readStringParam(isRecord(rawParams) ? rawParams : {}, spec.param, { required: true, trim: false });
        const result = await callWith(deps, {
          config: getConfig(),
          server: spec.server,
          tool: spec.tool,
          args: spec.toArgs(value),
          signal: deadline(spec.timeoutMs, callerSignal),
        });
        const text = (spec.render?.(result) || resultText(result)).slice(0, MAX_TOOL_CHARS);
        return {
          content: [{ type: "text" as const, text: text ? wrapUntrusted(text, spec.label) : "（没有返回内容）" }],
          details: { status: "ok" },
        };
      } catch (err) {
        callerSignal?.throwIfAborted();
        const error = `${spec.name} 执行失败：${err instanceof Error ? err.message : String(err)}`;
        return { content: [{ type: "text" as const, text: error }], details: { status: "failed", error } };
      }
    },
  }));
}

/** Each surface is skipped on hosts that predate it. */
export function registerBailianTools(api: OpenClawPluginApi): void {
  const deps: BailianDeps = { runtime: () => api.runtime as unknown as MediaRuntimeLike | undefined };
  if (typeof api.registerWebFetchProvider === "function") {
    api.registerWebFetchProvider(createBailianWebFetchProvider(deps));
  }
  if (typeof api.registerImageGenerationProvider === "function") {
    api.registerImageGenerationProvider(createBailianImageProvider(deps));
  }
  if (typeof api.registerSpeechProvider === "function") {
    api.registerSpeechProvider(createBailianSpeechProvider(deps));
  }
  if (typeof api.registerTool === "function") {
    api.registerTool(
      (ctx) => {
        const getConfig = () => ctx.getRuntimeConfig?.() ?? ctx.runtimeConfig ?? ctx.config;
        return isBailianConfigured(getConfig()) ? createBailianTools(getConfig, deps) : null;
      },
      { names: BAILIAN_TOOL_NAMES },
    );
  }
}

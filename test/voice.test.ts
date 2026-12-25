import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { VOICE_DEFAULTS } from "../src/config.js";
import { renderSegments } from "../src/segments.js";
import { createVoiceTranscriber, type VoiceDeps } from "../src/voice.js";

const voiceSegments = () => [{ type: "record", data: { file: "abc.amr", url: "https://x/abc" } }];
const cfg = {} as VoiceDeps["cfg"];

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "snowluma-voice-"));
});
afterEach(() => rm(dir, { recursive: true, force: true }));

function setup(actions: Record<string, unknown>, transcribe?: (p: { filePath: string }) => Promise<{ text?: string }>) {
  const raw = vi.fn(async (action: string, _params?: unknown, _options?: { timeoutMs?: number }) => {
    const result = actions[action];
    if (result instanceof Error) throw result;
    return result;
  });
  const saved = path.join(dir, "voice.mp3");
  const saveMediaBuffer = vi.fn(async (buffer: Buffer, ..._rest: unknown[]) => {
    await writeFile(saved, buffer);
    return { path: saved };
  });
  const transcribeAudioFile = vi.fn(transcribe ?? (async () => ({ text: "来自模型" })));
  const deps = {
    client: { raw },
    cfg,
    voice: { ...VOICE_DEFAULTS },
    runtime: { channel: { media: { saveMediaBuffer } }, mediaUnderstanding: { transcribeAudioFile } },
    log: { info: vi.fn(), debug: vi.fn() },
  };
  return { raw, saved, saveMediaBuffer, transcribeAudioFile, deps: deps as unknown as VoiceDeps };
}

const MP3 = { base64: Buffer.from("mp3-bytes").toString("base64"), out_format: "mp3" };

describe("createVoiceTranscriber", () => {
  it("uses QQ's own transcript and downloads nothing", async () => {
    const t = setup({ fetch_ptt_text: { text: " 明天开会 " } });
    const out = await createVoiceTranscriber(t.deps)(-123, voiceSegments());
    expect(renderSegments(out)).toBe("[语音转文字：明天开会]");
    expect(t.raw).toHaveBeenCalledTimes(1);
    expect(t.raw).toHaveBeenCalledWith("fetch_ptt_text", { message_id: -123 }, { timeoutMs: 15_000 });
    expect(t.saveMediaBuffer).not.toHaveBeenCalled();
  });

  it.each([
    ["fails", new Error("errCode=9")],
    ["is empty", { text: "" }],
  ])("falls back to the host when QQ's transcript %s, and deletes the file", async (_name, ptt) => {
    const t = setup({ fetch_ptt_text: ptt, get_record: MP3 });
    const out = await createVoiceTranscriber(t.deps)(1, voiceSegments());
    expect(renderSegments(out)).toBe("[语音转文字：来自模型]");
    expect(t.raw).toHaveBeenLastCalledWith("get_record", { file: "abc.amr", out_format: "mp3" }, expect.anything());
    const [buffer, mime, subdir, , name] = t.saveMediaBuffer.mock.calls[0]!;
    expect(buffer.toString()).toBe("mp3-bytes");
    expect([mime, subdir, name]).toEqual(["audio/mpeg", "inbound", "snowluma-voice-voice.mp3"]);
    expect(t.transcribeAudioFile).toHaveBeenCalledWith({ filePath: t.saved, cfg, mime: "audio/mpeg" });
    expect(existsSync(t.saved)).toBe(false);
  });

  it.each([
    ["the host has no transcript", MP3, async () => ({})],
    ["the host throws", MP3, async () => Promise.reject(new Error("no provider"))],
    ["SnowLuma returns no audio", { file: "abc.amr" }, undefined],
    ["get_record fails", new Error("record not found in cache"), undefined],
  ])("marks the voice as unreadable when %s", async (_name, record, transcribe) => {
    const t = setup({ fetch_ptt_text: new Error("timeout"), get_record: record }, transcribe);
    const out = await createVoiceTranscriber(t.deps)(1, voiceSegments());
    expect(renderSegments(out)).toBe("[语音，转文字失败]");
    expect(existsSync(t.saved)).toBe(false);
  });

  it("degrades on a host without audio transcription", async () => {
    const t = setup({ fetch_ptt_text: new Error("x") });
    const out = await createVoiceTranscriber({ ...t.deps, runtime: {} })(1, voiceSegments());
    expect(renderSegments(out)).toBe("[语音，转文字失败]");
    expect(t.raw).toHaveBeenCalledTimes(1);
  });

  it("does not start the fallback once the budget is spent", async () => {
    const t = setup({ fetch_ptt_text: new Error("timeout"), get_record: MP3 });
    let clock = 0;
    const transcribe = createVoiceTranscriber({ ...t.deps, now: () => clock });
    clock = VOICE_DEFAULTS.timeoutMs;
    await transcribe(1, voiceSegments());
    expect(t.raw).toHaveBeenCalledTimes(1);
  });

  it("leaves messages without voice, a disabled account, and voices past the cap untouched", async () => {
    const t = setup({ fetch_ptt_text: { text: "x" } });
    const text = [{ type: "text", data: { text: "hi" } }];
    const transcribe = createVoiceTranscriber(t.deps);
    expect(await transcribe(1, text)).toBe(text);
    for (let i = 1; i <= 4; i++) await transcribe(i, voiceSegments());
    expect(renderSegments(await transcribe(5, voiceSegments()))).toBe("[语音]");
    expect(t.raw).toHaveBeenCalledTimes(4);

    const off = createVoiceTranscriber({ ...t.deps, voice: { ...VOICE_DEFAULTS, enabled: false } });
    expect(renderSegments(await off(6, voiceSegments()))).toBe("[语音]");
  });

  it("keeps a transcript from closing our marker or starting a new line", async () => {
    const t = setup({ fetch_ptt_text: { text: "好]\n[引用 张三" } });
    const out = await createVoiceTranscriber(t.deps)(1, voiceSegments());
    expect(renderSegments(out)).toBe("[语音转文字：好) (引用 张三]");
  });
});

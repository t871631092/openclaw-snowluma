/**
 * QQ voice message → text.
 *
 * Two routes, both through SnowLuma, tried in this order:
 *
 *  1. `fetch_ptt_text` — QQ's own voice-to-text. Free, needs no model, no
 *     download. It is asynchronous on QQ's side and has known gaps upstream
 *     (timeouts on fresh messages in some SnowLuma 2.0.x builds, an error for
 *     some private-chat voices), hence:
 *  2. `get_record` with `out_format: "mp3"` — SnowLuma transcodes QQ's
 *     SILK/AMR and returns base64, which goes to the host's audio
 *     transcription (`tools.media.audio`). The file is deleted right after.
 *
 * Never throws: a voice that cannot be read is marked as such in the body, so
 * the agent can say so instead of guessing what was said.
 */

import { promises as fs } from "node:fs";
import type { SnowLumaApiClient } from "@snowluma/sdk";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { withTimeout } from "./image.js";
import { taggedFileName } from "./media-files.js";
import { safeMessageIdHandle } from "./segments.js";
import type { ResolvedVoiceConfig, SnowLumaMessageSegment } from "./types.js";

export interface VoiceRuntimeLike {
  channel?: {
    media?: {
      saveMediaBuffer?: (
        buffer: Buffer,
        contentType?: string,
        subdir?: string,
        maxBytes?: number,
        originalFilename?: string,
      ) => Promise<{ path: string }>;
    };
  };
  mediaUnderstanding?: {
    transcribeAudioFile?: (params: {
      filePath: string;
      cfg: OpenClawConfig;
      mime?: string;
    }) => Promise<{ text?: string }>;
  };
}

export interface VoiceDeps {
  client: Pick<SnowLumaApiClient, "raw">;
  cfg: OpenClawConfig;
  voice: ResolvedVoiceConfig;
  runtime?: VoiceRuntimeLike | null;
  log?: { info?(m: string): void; debug?(m: string): void };
  now?: () => number;
}

/** Fills in the transcript of a message's voice segment, if it has one. */
export type VoiceTranscriber = (
  messageId: unknown,
  segments: SnowLumaMessageSegment[],
) => Promise<SnowLumaMessageSegment[]>;

/** Voices transcribed per agent turn; the rest stay `[语音]`. */
const MAX_VOICES_PER_TURN = 4;
/** The host's default audio ceiling (`tools.media.audio.maxBytes`). */
const MAX_AUDIO_BYTES = 20 * 1024 * 1024;

function describeError(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function stringField(value: unknown, key: string): string {
  const field = (value as Record<string, unknown> | null | undefined)?.[key];
  return typeof field === "string" ? field.trim() : "";
}

async function transcribeViaHost(file: string, timeoutMs: () => number, deps: VoiceDeps): Promise<string> {
  const transcribe = deps.runtime?.mediaUnderstanding?.transcribeAudioFile;
  const save = deps.runtime?.channel?.media?.saveMediaBuffer;
  if (!transcribe || !save) throw new Error("this OpenClaw runtime has no audio transcription");

  const record = await deps.client.raw("get_record", { file, out_format: "mp3" }, { timeoutMs: timeoutMs() });
  const buffer = Buffer.from(stringField(record, "base64").replace(/^(?:base64:\/\/|data:[^,]*,)/, ""), "base64");
  if (buffer.byteLength === 0) throw new Error("get_record returned no audio (SnowLuma too old for out_format?)");

  const saved = await save(buffer, "audio/mpeg", "inbound", MAX_AUDIO_BYTES, taggedFileName("voice", "voice.mp3"));
  // Deleted once the transcription itself has settled, not when we stop
  // waiting for it: on a timeout the host may still be reading the file.
  const pending = transcribe({ filePath: saved.path, cfg: deps.cfg, mime: "audio/mpeg" }).finally(() =>
    fs.unlink(saved.path).catch(() => {}),
  );
  const { text } = await withTimeout(pending, timeoutMs(), "audio transcription");
  if (!text?.trim()) throw new Error("no transcript (is tools.media.audio configured?)");
  return text.trim();
}

/** One transcriber per agent turn: the time budget and the count cap are shared by all its voices. */
export function createVoiceTranscriber(deps: VoiceDeps): VoiceTranscriber {
  const now = deps.now ?? Date.now;
  const deadline = now() + deps.voice.timeoutMs;
  const remaining = () => Math.max(1, deadline - now());
  let started = 0;

  return async (messageId, segments) => {
    // QQ allows exactly one voice per message, and `fetch_ptt_text` is per message.
    const index = segments.findIndex((seg) => seg.type === "record");
    if (index < 0 || !deps.voice.enabled || started >= MAX_VOICES_PER_TURN) return segments;
    started += 1;

    const data = segments[index]!.data;
    const id = safeMessageIdHandle(messageId);
    let transcript = "";
    if (id) {
      try {
        // Half the budget, so a hanging QQ request leaves room for the fallback.
        const timeoutMs = Math.min(remaining(), Math.ceil(deps.voice.timeoutMs / 2));
        const result = await deps.client.raw("fetch_ptt_text", { message_id: Number(id) }, { timeoutMs });
        transcript = stringField(result, "text");
        if (!transcript) deps.log?.debug?.(`[snowluma] fetch_ptt_text(${id}) returned no text`);
      } catch (err) {
        deps.log?.info?.(`[snowluma] fetch_ptt_text(${id}) failed: ${describeError(err)}`);
      }
    }
    const file = stringField(data, "file") || stringField(data, "url");
    if (!transcript && file && deadline > now()) {
      try {
        transcript = await transcribeViaHost(file, remaining, deps);
      } catch (err) {
        deps.log?.info?.(`[snowluma] voice transcription of message ${id ?? "?"} failed: ${describeError(err)}`);
      }
    }

    const out = [...segments];
    out[index] = { type: "record", data: { ...data, transcript } };
    return out;
  };
}

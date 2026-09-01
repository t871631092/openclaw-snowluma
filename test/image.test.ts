/**
 * `src/image.ts` — the QQ-URL → local-attachment pipeline.
 *
 * Everything here runs against a hand-written `MediaRuntimeLike` double rather
 * than a real OpenClaw runtime: the module's whole contract is "call these four
 * host helpers, and survive every way they can be missing or fail", so a fake
 * that can be made to throw on demand tests it far better than a live host would.
 */
import { describe, expect, it, vi } from "vitest";
import { IMAGE_DEFAULTS } from "../src/config.js";
import {
  buildMediaContextFields,
  decodeDataUrl,
  describeStoredImage,
  downloadImage,
  endpointHost,
  extractImageRefsFromRaw,
  fitImage,
  HOST_TOOL_IMAGE_MAX_BYTES,
  HOST_TOOL_IMAGE_MAX_DIMENSION_PX,
  imageUrlHost,
  isAllowedImageUrl,
  loadImageForTool,
  resolveInboundImages,
  resolveToolImageEnvelope,
  withTimeout,
  type ImageDeps,
  type ImageEnvelope,
  type MediaRuntimeLike,
} from "../src/image.js";
import { extractImageUrls, toSegments } from "../src/segments.js";
import type { OpenClawConfig } from "openclaw/plugin-sdk";
import type { ResolvedImageConfig } from "../src/types.js";

const PNG = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex");

function makeImageConfig(overrides: Partial<ResolvedImageConfig> = {}): ResolvedImageConfig {
  return { ...IMAGE_DEFAULTS, allowedHosts: [...IMAGE_DEFAULTS.allowedHosts], ...overrides };
}

function makeRuntime(overrides: Partial<MediaRuntimeLike> = {}): MediaRuntimeLike {
  return {
    channel: {
      media: {
        fetchRemoteMedia: vi.fn(async () => ({ buffer: PNG, contentType: "image/png" })),
        saveMediaBuffer: vi.fn(async (buffer: Buffer, contentType?: string) => ({
          id: "abc.png",
          path: "/media/inbound/abc.png",
          size: buffer.byteLength,
          contentType,
        })),
      },
    },
    ...overrides,
  };
}

function makeDeps(overrides: Partial<ImageDeps> = {}): ImageDeps {
  return { runtime: makeRuntime(), image: makeImageConfig(), ...overrides };
}

describe("url policy", () => {
  it("reads the host of http(s) urls only", () => {
    expect(imageUrlHost("https://gchat.qpic.cn/a.png")).toBe("gchat.qpic.cn");
    expect(imageUrlHost("HTTP://GCHAT.QPIC.CN/a.png")).toBe("gchat.qpic.cn");
    expect(imageUrlHost("ftp://gchat.qpic.cn/a.png")).toBeUndefined();
    expect(imageUrlHost("file:///etc/passwd")).toBeUndefined();
    expect(imageUrlHost("not a url")).toBeUndefined();
  });

  it("matches allowed hosts on a label boundary, not a bare suffix", () => {
    const hosts = ["qpic.cn"];
    expect(isAllowedImageUrl("https://gchat.qpic.cn/a.png", hosts)).toBe(true);
    expect(isAllowedImageUrl("https://qpic.cn/a.png", hosts)).toBe(true);
    // The whole point of the boundary: an attacker-registered lookalike must not pass.
    expect(isAllowedImageUrl("https://evilqpic.cn/a.png", hosts)).toBe(false);
    expect(isAllowedImageUrl("https://qpic.cn.evil.com/a.png", hosts)).toBe(false);
  });

  it("honours the wildcard and the account's own SnowLuma host", () => {
    expect(isAllowedImageUrl("https://anything.example/a.png", ["*"])).toBe(true);
    expect(isAllowedImageUrl("http://192.168.1.5:3001/f/a.png", ["qq.com"], "192.168.1.5")).toBe(true);
    expect(isAllowedImageUrl("http://192.168.1.6:3001/f/a.png", ["qq.com"], "192.168.1.5")).toBe(false);
  });

  it("derives the trusted host from either endpoint form", () => {
    expect(endpointHost(undefined, "ws://127.0.0.1:3001/")).toBe("127.0.0.1");
    expect(endpointHost("http://Bot.Local:3000", "ws://other/")).toBe("bot.local");
    expect(endpointHost(undefined, undefined)).toBeUndefined();
    expect(endpointHost("not a url", "wss://fallback.example/ws")).toBe("fallback.example");
  });
});

describe("withTimeout", () => {
  it("rejects when the wrapped promise outlives the budget", async () => {
    await expect(withTimeout(new Promise(() => {}), 5, "test op")).rejects.toThrow(/test op timed out/);
  });

  it("passes a non-positive budget straight through", async () => {
    await expect(withTimeout(Promise.resolve("v"), 0, "test op")).resolves.toBe("v");
  });

  it("runs onTimeout so the caller can actually cancel the work", async () => {
    const onTimeout = vi.fn();
    await expect(withTimeout(new Promise(() => {}), 5, "test op", onTimeout)).rejects.toThrow();
    expect(onTimeout).toHaveBeenCalledTimes(1);
  });

  it("swallows the cancelled promise's own rejection", async () => {
    // Aborting makes the wrapped promise reject a moment after we have already
    // reported the timeout. If that escaped it would be an unhandled rejection,
    // which in a gateway means a process-level warning per timed-out download.
    const unhandled: unknown[] = [];
    const onUnhandled = (err: unknown) => unhandled.push(err);
    process.on("unhandledRejection", onUnhandled);
    try {
      let rejectLate: (err: Error) => void = () => {};
      const late = new Promise<never>((_resolve, reject) => {
        rejectLate = reject;
      });
      await expect(
        withTimeout(late, 5, "test op", () => rejectLate(new Error("aborted"))),
      ).rejects.toThrow(/test op timed out/);
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });
});

describe("downloadImage", () => {
  it("reports a runtime without media helpers instead of throwing", async () => {
    const result = await downloadImage("https://gchat.qpic.cn/a.png", makeDeps({ runtime: null }));
    expect(result).toMatchObject({ ok: false });
    if (!result.ok) expect(result.error).toContain("readRemoteMediaBuffer");
  });

  it("passes the account's own host through the SSRF guard as an exemption", async () => {
    const runtime = makeRuntime();
    const deps = makeDeps({ runtime, trustedHost: "192.168.1.5" });
    await downloadImage("http://192.168.1.5:3001/f/a.png", deps);
    const fetchMock = runtime.channel!.media!.fetchRemoteMedia as ReturnType<typeof vi.fn>;
    expect(fetchMock.mock.calls[0]![0].ssrfPolicy).toEqual({
      allowPrivateNetwork: true,
      allowedHostnames: ["192.168.1.5"],
    });
  });

  it("sends no SSRF exemption for an ordinary CDN url", async () => {
    const runtime = makeRuntime();
    await downloadImage("https://gchat.qpic.cn/a.png", makeDeps({ runtime }));
    const fetchMock = runtime.channel!.media!.fetchRemoteMedia as ReturnType<typeof vi.fn>;
    expect(fetchMock.mock.calls[0]![0].ssrfPolicy).toBeUndefined();
  });

  it("rejects a payload that sniffs as something other than an image", async () => {
    const runtime = makeRuntime();
    runtime.channel!.media!.fetchRemoteMedia = vi.fn(async () => ({
      buffer: Buffer.from("<html>"),
      contentType: "text/html",
    }));
    const result = await downloadImage("https://gchat.qpic.cn/a.png", makeDeps({ runtime }));
    expect(result).toMatchObject({ ok: false });
    if (!result.ok) expect(result.error).toContain("text/html");
  });

  it("believes the bytes, not a lying content-type", async () => {
    // The served type is remote input. `sniffImageMagic` is the authority, and
    // it must not be talked out of its answer by the header — nor by the host's
    // `detectMime`, which echoes a non-generic header back when its own sniff
    // comes up empty.
    const runtime = makeRuntime({ media: { detectMime: vi.fn(async () => "image/webp") } });
    runtime.channel!.media!.fetchRemoteMedia = vi.fn(async () => ({
      buffer: PNG,
      contentType: "image/gif",
    }));
    const result = await downloadImage("https://gchat.qpic.cn/a.bin", makeDeps({ runtime }));
    expect(result).toMatchObject({ ok: true, mime: "image/png" });
  });

  it("falls back to the host sniffer for a format the local magic table lacks", async () => {
    const runtime = makeRuntime({ media: { detectMime: vi.fn(async () => "image/jxl") } });
    runtime.channel!.media!.fetchRemoteMedia = vi.fn(async () => ({
      buffer: Buffer.from("not a format we know"),
      contentType: "application/octet-stream",
    }));
    const result = await downloadImage("https://gchat.qpic.cn/a.jxl", makeDeps({ runtime }));
    expect(result).toMatchObject({ ok: true, mime: "image/jxl" });
  });

  it("rejects bytes that only claim to be an image", async () => {
    // The production `detectMime` returns a non-generic `headerMime` verbatim
    // when it cannot sniff, so passing the claim to it would be the same as
    // believing the claim. Nothing here consults the claim at all.
    const runtime = makeRuntime({ media: { detectMime: vi.fn(async () => undefined) } });
    runtime.channel!.media!.fetchRemoteMedia = vi.fn(async () => ({
      buffer: Buffer.from("<html>hi</html>"),
      contentType: "image/png",
    }));
    const result = await downloadImage("https://gchat.qpic.cn/a.png", makeDeps({ runtime }));
    expect(result).toMatchObject({ ok: false });
    if (!result.ok) expect(result.error).toContain("不是图片");
    // The claim is never handed to the sniffer.
    const detect = runtime.media!.detectMime as ReturnType<typeof vi.fn>;
    expect(detect.mock.calls[0]![0]).toEqual({ buffer: expect.anything() });
  });

  it("recognises every image format the magic table carries", async () => {
    const samples: Array<[string, Buffer]> = [
      ["image/jpeg", Buffer.from("ffd8ffe000104a46494600", "hex")],
      ["image/png", PNG],
      ["image/gif", Buffer.from("GIF89a ", "latin1")],
      ["image/webp", Buffer.concat([Buffer.from("RIFF"), Buffer.alloc(4), Buffer.from("WEBP")])],
      ["image/bmp", Buffer.from("BM    ", "latin1")],
      ["image/tiff", Buffer.from("49492a00", "hex")],
      ["image/heic", Buffer.concat([Buffer.alloc(4), Buffer.from("ftypheic")])],
      ["image/avif", Buffer.concat([Buffer.alloc(4), Buffer.from("ftypavif")])],
    ];
    for (const [expected, buffer] of samples) {
      const runtime = makeRuntime();
      runtime.channel!.media!.fetchRemoteMedia = vi.fn(async () => ({ buffer }));
      const result = await downloadImage("https://gchat.qpic.cn/a", makeDeps({ runtime }));
      expect(result).toMatchObject({ ok: true, mime: expected });
    }
  });

  it("aborts the in-flight request when the budget runs out", async () => {
    const runtime = makeRuntime();
    let seenSignal: AbortSignal | undefined;
    runtime.channel!.media!.fetchRemoteMedia = vi.fn(async (options) => {
      seenSignal = options.requestInit?.signal;
      return new Promise(() => {}) as never;
    });
    const result = await downloadImage(
      "https://gchat.qpic.cn/a.png",
      makeDeps({ runtime, image: makeImageConfig({ timeoutMs: 10 }) }),
    );
    expect(result).toMatchObject({ ok: false });
    if (!result.ok) expect(result.error).toContain("timed out");
    // Racing alone would leave the socket open; the signal is what closes it.
    expect(seenSignal?.aborted).toBe(true);
  });

  it("folds a rejected fetch into a failed result", async () => {
    const runtime = makeRuntime();
    runtime.channel!.media!.fetchRemoteMedia = vi.fn(async () => {
      throw new Error("boom");
    });
    const result = await downloadImage("https://gchat.qpic.cn/a.png", makeDeps({ runtime }));
    expect(result).toEqual({ ok: false, error: "boom" });
  });
});

describe("fitImage", () => {
  const roomy: ImageEnvelope = { maxDimensionPx: 1600, maxBytes: 8 * 1024 * 1024 };

  it("leaves an image that already fits alone", async () => {
    const resizeToJpeg = vi.fn(async () => Buffer.from("resized"));
    const runtime = makeRuntime({
      media: { getImageMetadata: vi.fn(async () => ({ width: 800, height: 600 })), resizeToJpeg },
    });
    const result = await fitImage(PNG, "image/png", roomy, makeDeps({ runtime }));
    expect(resizeToJpeg).not.toHaveBeenCalled();
    expect(result).toEqual({ buffer: PNG, mime: "image/png", withinEnvelope: true });
  });

  it("re-encodes an over-dimension image to jpeg", async () => {
    const resized = Buffer.from("resized");
    const runtime = makeRuntime({
      media: {
        getImageMetadata: vi.fn(async () => ({ width: 4000, height: 3000 })),
        resizeToJpeg: vi.fn(async () => resized),
      },
    });
    const result = await fitImage(PNG, "image/png", roomy, makeDeps({ runtime }));
    expect(result).toEqual({ buffer: resized, mime: "image/jpeg", withinEnvelope: true });
  });

  it("walks side × quality steps until one lands under the byte ceiling", async () => {
    // Big at first, small once quality drops — proves the inner loop is real and
    // not just a single resize call.
    const calls: Array<{ maxSide: number; quality: number }> = [];
    const runtime = makeRuntime({
      media: {
        getImageMetadata: vi.fn(async () => ({ width: 1000, height: 1000 })),
        resizeToJpeg: vi.fn(async ({ maxSide, quality }) => {
          calls.push({ maxSide, quality });
          return quality <= 65 ? Buffer.alloc(50) : Buffer.alloc(500);
        }),
      },
    });
    const result = await fitImage(
      Buffer.alloc(900),
      "image/png",
      { maxDimensionPx: 1600, maxBytes: 100 },
      makeDeps({ runtime }),
    );
    expect(result.withinEnvelope).toBe(true);
    expect(result.buffer.byteLength).toBe(50);
    // Descending side grid capped at maxDimensionPx, quality steps inside it —
    // byte-for-byte the host's `buildImageResizeSideGrid` +
    // `IMAGE_REDUCE_QUALITY_STEPS` order. (`withoutEnlargement` is what keeps the
    // first, larger-than-source side from actually upscaling.)
    expect(calls.slice(0, 3)).toEqual([
      { maxSide: 1600, quality: 85 },
      { maxSide: 1600, quality: 75 },
      { maxSide: 1600, quality: 65 },
    ]);
  });

  it("reports withinEnvelope=false with the smallest candidate when nothing fits", async () => {
    const runtime = makeRuntime({
      media: {
        getImageMetadata: vi.fn(async () => ({ width: 4000, height: 3000 })),
        resizeToJpeg: vi.fn(async ({ quality }) => Buffer.alloc(1000 + quality)),
      },
    });
    const result = await fitImage(
      Buffer.alloc(9000),
      "image/png",
      { maxDimensionPx: 1600, maxBytes: 100 },
      makeDeps({ runtime }),
    );
    expect(result.withinEnvelope).toBe(false);
    // Smallest candidate = the lowest quality step (35).
    expect(result.buffer.byteLength).toBe(1035);
  });

  it("keeps the original when there is no resizer at all", async () => {
    // Nothing to measure and nothing to shrink with — claiming a violation here
    // would make the tool refuse every image on a host with no image backend.
    const withoutResizer = await fitImage(PNG, "image/png", roomy, makeDeps());
    expect(withoutResizer).toEqual({ buffer: PNG, mime: "image/png", withinEnvelope: true });
  });

  it("reports withinEnvelope=false when the resizer throws on an over-dimension image", async () => {
    // The byte check alone would call this "fitting" and ship a 4000x3000 image
    // to the model, silently defeating the dimension ceiling.
    const runtime = makeRuntime({
      media: {
        getImageMetadata: vi.fn(async () => ({ width: 4000, height: 3000 })),
        resizeToJpeg: vi.fn(async () => {
          throw new Error("no sharp");
        }),
      },
    });
    const failed = await fitImage(PNG, "image/png", roomy, makeDeps({ runtime }));
    expect(failed).toEqual({ buffer: PNG, mime: "image/png", withinEnvelope: false });
  });

  it("still reports withinEnvelope=true when the resizer throws but nothing was over", async () => {
    const runtime = makeRuntime({
      media: {
        getImageMetadata: vi.fn(async () => ({ width: 800, height: 600 })),
        resizeToJpeg: vi.fn(async () => {
          throw new Error("no sharp");
        }),
      },
    });
    const ok = await fitImage(PNG, "image/png", roomy, makeDeps({ runtime }));
    expect(ok).toEqual({ buffer: PNG, mime: "image/png", withinEnvelope: true });
  });

  it("still tries to shrink when dimensions are unreadable but the file is over the byte cap", async () => {
    const resizeToJpeg = vi.fn(async () => Buffer.alloc(10));
    const runtime = makeRuntime({
      media: { getImageMetadata: vi.fn(async () => null), resizeToJpeg },
    });
    const result = await fitImage(
      Buffer.alloc(500),
      "image/png",
      { maxDimensionPx: 1600, maxBytes: 100 },
      makeDeps({ runtime }),
    );
    expect(resizeToJpeg).toHaveBeenCalled();
    expect(result).toMatchObject({ withinEnvelope: true, mime: "image/jpeg" });
  });
});

describe("resolveToolImageEnvelope", () => {
  it("defaults to the host's own tool-image limits", () => {
    expect(resolveToolImageEnvelope(undefined, makeImageConfig())).toEqual({
      maxDimensionPx: HOST_TOOL_IMAGE_MAX_DIMENSION_PX,
      maxBytes: HOST_TOOL_IMAGE_MAX_BYTES,
    });
  });

  it("never loosens past the host ceiling, only tightens", () => {
    // image.maxDimensionPx (1600) is larger than the host's 1200 — the host wins.
    expect(
      resolveToolImageEnvelope(undefined, makeImageConfig({ maxDimensionPx: 1600 })).maxDimensionPx,
    ).toBe(HOST_TOOL_IMAGE_MAX_DIMENSION_PX);
    // A smaller account value does win.
    expect(
      resolveToolImageEnvelope(undefined, makeImageConfig({ maxDimensionPx: 600 })).maxDimensionPx,
    ).toBe(600);
    // And a smaller byte cap does too.
    expect(resolveToolImageEnvelope(undefined, makeImageConfig({ maxBytes: 1024 })).maxBytes).toBe(1024);
  });

  it("follows agents.defaults.imageMaxDimensionPx, the host's own knob", () => {
    const cfg = { agents: { defaults: { imageMaxDimensionPx: 2000 } } };
    // Host raised to 2000, but the account's 1600 is now the tighter of the two.
    expect(resolveToolImageEnvelope(cfg, makeImageConfig()).maxDimensionPx).toBe(1600);
    expect(
      resolveToolImageEnvelope(cfg, makeImageConfig({ maxDimensionPx: 3000 })).maxDimensionPx,
    ).toBe(2000);
  });

  it("reads maxDimensionPx 0 as 'no inbound resize', not 'no ceiling'", () => {
    expect(
      resolveToolImageEnvelope(undefined, makeImageConfig({ maxDimensionPx: 0 })).maxDimensionPx,
    ).toBe(HOST_TOOL_IMAGE_MAX_DIMENSION_PX);
  });
});

describe("resolveInboundImages", () => {
  it("downloads and stores each url, in order", async () => {
    const runtime = makeRuntime();
    const attachments = await resolveInboundImages(
      ["https://gchat.qpic.cn/a.png", "https://gchat.qpic.cn/b.png"],
      makeDeps({ runtime }),
    );
    expect(attachments).toHaveLength(2);
    expect(attachments[0]).toMatchObject({
      url: "https://gchat.qpic.cn/a.png",
      path: "/media/inbound/abc.png",
      mime: "image/png",
    });
    expect(runtime.channel!.media!.saveMediaBuffer).toHaveBeenCalledTimes(2);
  });

  it("dedupes and caps at maxPerMessage", async () => {
    const runtime = makeRuntime();
    const attachments = await resolveInboundImages(
      ["https://x.qq.com/a.png", "https://x.qq.com/a.png", "https://x.qq.com/b.png", "https://x.qq.com/c.png"],
      makeDeps({ runtime, image: makeImageConfig({ maxPerMessage: 2 }) }),
    );
    expect(attachments.map((a) => a.url)).toEqual(["https://x.qq.com/a.png", "https://x.qq.com/b.png"]);
  });

  it("skips the failures and keeps the rest", async () => {
    const runtime = makeRuntime();
    let call = 0;
    runtime.channel!.media!.fetchRemoteMedia = vi.fn(async () => {
      call += 1;
      if (call === 1) throw new Error("404");
      return { buffer: PNG, contentType: "image/png" };
    });
    const attachments = await resolveInboundImages(
      ["https://x.qq.com/bad.png", "https://x.qq.com/good.png"],
      makeDeps({ runtime }),
    );
    expect(attachments.map((a) => a.url)).toEqual(["https://x.qq.com/good.png"]);
  });

  it("downloads concurrently but returns in message order", async () => {
    const runtime = makeRuntime();
    let inFlight = 0;
    let peak = 0;
    // Finish in reverse order, so a naive implementation that pushes on
    // completion would visibly scramble the sequence.
    runtime.channel!.media!.fetchRemoteMedia = vi.fn(async (options) => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      const delay = options.url.endsWith("a.png") ? 30 : 1;
      await new Promise((resolve) => setTimeout(resolve, delay));
      inFlight -= 1;
      return { buffer: PNG, contentType: "image/png" };
    });

    const urls = ["https://x.qq.com/a.png", "https://x.qq.com/b.png", "https://x.qq.com/c.png"];
    const attachments = await resolveInboundImages(
      urls,
      makeDeps({ runtime, image: makeImageConfig({ maxPerMessage: 3 }) }),
    );
    expect(attachments.map((a) => a.url)).toEqual(urls);
    expect(peak).toBeGreaterThan(1);
  });

  it("stops starting downloads once the phase budget is spent", async () => {
    const runtime = makeRuntime();
    // A clock the test drives: each download "costs" 20s, so the 30s budget
    // covers the first round and nothing after it.
    let clock = 0;
    runtime.channel!.media!.fetchRemoteMedia = vi.fn(async () => {
      clock += 20_000;
      return { buffer: PNG, contentType: "image/png" };
    });

    const attachments = await resolveInboundImages(
      ["https://x.qq.com/a.png", "https://x.qq.com/b.png", "https://x.qq.com/c.png"],
      makeDeps({
        runtime,
        now: () => clock,
        image: makeImageConfig({ maxPerMessage: 3, timeoutMs: 20_000, totalTimeoutMs: 30_000 }),
      }),
    );

    // Whatever finished in time is attached; the rest stay [图片] placeholders
    // rather than holding the agent turn open indefinitely.
    expect(attachments.length).toBeGreaterThan(0);
    expect(attachments.length).toBeLessThan(3);
    expect(runtime.channel!.media!.fetchRemoteMedia).toHaveBeenCalledTimes(attachments.length);
  });

  it("shortens the last download's own timeout to what is left of the budget", async () => {
    const runtime = makeRuntime();
    const seen: (number | undefined)[] = [];
    let clock = 0;
    runtime.channel!.media!.fetchRemoteMedia = vi.fn(async (options) => {
      seen.push(options.readIdleTimeoutMs);
      clock += 25_000;
      return { buffer: PNG, contentType: "image/png" };
    });

    await resolveInboundImages(
      ["https://x.qq.com/a.png", "https://x.qq.com/b.png"],
      makeDeps({
        runtime,
        now: () => clock,
        image: makeImageConfig({ maxPerMessage: 2, timeoutMs: 20_000, totalTimeoutMs: 30_000 }),
      }),
    );

    // First gets its full 20s; the second starts at t=25s with 5s of budget
    // left, so it is capped there rather than running past the deadline.
    expect(seen).toEqual([20_000, 5_000]);
  });

  it("does nothing when disabled", async () => {
    const runtime = makeRuntime();
    const attachments = await resolveInboundImages(
      ["https://x.qq.com/a.png"],
      makeDeps({ runtime, image: makeImageConfig({ enabled: false }) }),
    );
    expect(attachments).toEqual([]);
    expect(runtime.channel!.media!.fetchRemoteMedia).not.toHaveBeenCalled();
  });

  it("treats a store failure as no attachment", async () => {
    const runtime = makeRuntime();
    runtime.channel!.media!.saveMediaBuffer = vi.fn(async () => ({ id: "x", path: "" }));
    const attachments = await resolveInboundImages(["https://x.qq.com/a.png"], makeDeps({ runtime }));
    expect(attachments).toEqual([]);
  });
});

describe("downloadImage — media helper naming", () => {
  it("prefers readRemoteMediaBuffer and ignores the deprecated fetchRemoteMedia alias", async () => {
    const readRemoteMediaBuffer = vi.fn(async () => ({ buffer: PNG, contentType: "image/png" }));
    const fetchRemoteMedia = vi.fn(async () => ({ buffer: PNG, contentType: "image/png" }));
    const runtime = { channel: { media: { readRemoteMediaBuffer, fetchRemoteMedia } } };

    const result = await downloadImage("https://gchat.qpic.cn/a.png", makeDeps({ runtime }));

    expect(result.ok).toBe(true);
    expect(readRemoteMediaBuffer).toHaveBeenCalledTimes(1);
    expect(fetchRemoteMedia).not.toHaveBeenCalled();
  });

  it("falls back to fetchRemoteMedia on a host that predates the rename", async () => {
    const fetchRemoteMedia = vi.fn(async () => ({ buffer: PNG, contentType: "image/png" }));
    const runtime = { channel: { media: { fetchRemoteMedia } } };

    const result = await downloadImage("https://gchat.qpic.cn/a.png", makeDeps({ runtime }));

    expect(result.ok).toBe(true);
    expect(fetchRemoteMedia).toHaveBeenCalledTimes(1);
  });
});

describe("buildMediaContextFields", () => {
  it("emits index-aligned paths and urls, which is what the host zips", () => {
    const fields = buildMediaContextFields(
      [
        { url: "https://x/a.png", path: "/m/a.png", mime: "image/png", bytes: 1 },
        { url: "https://x/b.jpg", path: "/m/b.jpg", mime: "image/jpeg", bytes: 2 },
      ],
      ["https://x/a.png", "https://x/b.jpg", "https://x/undownloadable.png"],
    );
    expect(fields).toEqual({
      // The canonical ordered facts the host reads (`ctx.media`).
      media: [
        { path: "/m/a.png", url: "https://x/a.png", contentType: "image/png", kind: "image" },
        { path: "/m/b.jpg", url: "https://x/b.jpg", contentType: "image/jpeg", kind: "image" },
      ],
      // The legacy projection of the SAME list, in the SAME order — kept for
      // hosts predating the facts field, removal-eligible from 2026-10-01.
      MediaPath: "/m/a.png",
      MediaPaths: ["/m/a.png", "/m/b.jpg"],
      MediaType: "image/png",
      MediaTypes: ["image/png", "image/jpeg"],
      MediaUrl: "https://x/a.png",
      MediaUrls: ["https://x/a.png", "https://x/b.jpg"],
    });
  });

  it("falls back to url-only fields when nothing downloaded", () => {
    expect(buildMediaContextFields([], ["https://x/a.png"])).toEqual({
      media: [{ url: "https://x/a.png", kind: "image" }],
      MediaUrl: "https://x/a.png",
      MediaUrls: ["https://x/a.png"],
    });
  });

  it("emits nothing when there was no image at all", () => {
    expect(buildMediaContextFields([], [])).toEqual({});
  });
});

describe("extractImageRefsFromRaw", () => {
  it("finds images nested under a get_msg payload", () => {
    const refs = extractImageRefsFromRaw({
      message_id: 42,
      message: [
        { type: "text", data: { text: "看这个" } },
        { type: "image", data: { url: "https://x/a.png", file: "a.png" } },
        { type: "image", data: { file: "https://x/b.png" } },
      ],
    });
    // One ref per image segment, `url` preferred: `a.png` is image #1's `file`,
    // not a second picture.
    expect(refs).toEqual(["https://x/a.png", "https://x/b.png"]);
  });

  it("stays index-aligned with the count the agent is shown", () => {
    // NapCat populates BOTH fields on every image. Emitting both would make one
    // picture look like two, so `index: 2` would return image #1's file name and
    // image #2 would be unreachable. The count here must match what
    // `extractImageUrls` reports for the same message — that is what the quote
    // hint tells the agent.
    const message = [
      { type: "image", data: { file: "a.png", url: "https://gchat.qpic.cn/a.png" } },
      { type: "image", data: { file: "b.png", url: "https://gchat.qpic.cn/b.png" } },
    ];
    const refs = extractImageRefsFromRaw({ message_id: 111, message });
    expect(refs).toEqual(["https://gchat.qpic.cn/a.png", "https://gchat.qpic.cn/b.png"]);
    expect(refs).toEqual(extractImageUrls(toSegments(message)));
  });

  it("falls back to `file` only when there is no url", () => {
    const refs = extractImageRefsFromRaw({
      message: [{ type: "image", data: { file: "only-a-file.png", url: "   " } }],
    });
    expect(refs).toEqual(["only-a-file.png"]);
  });

  it("returns nothing for a payload with no images", () => {
    expect(extractImageRefsFromRaw({ message: "纯文本" })).toEqual([]);
    expect(extractImageRefsFromRaw(null)).toEqual([]);
  });
});

describe("decodeDataUrl", () => {
  it("decodes a base64 data url", () => {
    const encoded = `data:image/png;base64,${PNG.toString("base64")}`;
    expect(decodeDataUrl(encoded)).toEqual({
      buffer: PNG,
      mime: "image/png",
      declaredMime: "image/png",
    });
  });

  it("returns null for anything else", () => {
    expect(decodeDataUrl("https://x/a.png")).toBeNull();
    expect(decodeDataUrl("data:image/png;base64,")).toBeNull();
  });
});

describe("loadImageForTool", () => {
  it("refuses a host outside the allowlist without touching the network", async () => {
    const runtime = makeRuntime();
    const result = await loadImageForTool("https://evil.example/a.png", makeDeps({ runtime }));
    expect(result).toMatchObject({ ok: false });
    if (!result.ok) expect(result.error).toContain("evil.example");
    expect(runtime.channel!.media!.fetchRemoteMedia).not.toHaveBeenCalled();
  });

  it("refuses a non-http reference", async () => {
    const result = await loadImageForTool("file:///etc/passwd", makeDeps());
    expect(result).toMatchObject({ ok: false });
    if (!result.ok) expect(result.error).toContain("无法识别");
  });

  it("loads an allowed url and reports the stored path", async () => {
    const result = await loadImageForTool("https://gchat.qpic.cn/a.png", makeDeps());
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.image).toMatchObject({
        base64: PNG.toString("base64"),
        mime: "image/png",
        path: "/media/inbound/abc.png",
      });
    }
  });

  it("still returns the bytes when the store is unavailable", async () => {
    const runtime = makeRuntime();
    delete runtime.channel!.media!.saveMediaBuffer;
    const result = await loadImageForTool("https://gchat.qpic.cn/a.png", makeDeps({ runtime }));
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.image.path).toBeUndefined();
  });

  it("refuses an image that cannot be shrunk into the envelope", async () => {
    const runtime = makeRuntime({
      media: {
        getImageMetadata: vi.fn(async () => ({ width: 8000, height: 8000 })),
        resizeToJpeg: vi.fn(async () => Buffer.alloc(4096)),
      },
    });
    // Real PNG magic, padded out — the mime gate is byte-based now, so a buffer
    // of zeros would be refused before the envelope check is ever reached.
    runtime.channel!.media!.fetchRemoteMedia = vi.fn(async () => ({
      buffer: Buffer.concat([PNG, Buffer.alloc(9000 - PNG.length)]),
      contentType: "image/png",
    }));
    const result = await loadImageForTool("https://gchat.qpic.cn/a.png", makeDeps({ runtime }), {
      maxDimensionPx: 1200,
      maxBytes: 1024,
    });
    // Better a clear refusal than silently handing the model a payload larger
    // than the host's own tools are allowed to return.
    expect(result).toMatchObject({ ok: false });
    if (!result.ok) expect(result.error).toContain("describe");
  });

  it("applies the envelope to a data url too", async () => {
    const resizeToJpeg = vi.fn(async () => Buffer.alloc(10));
    const runtime = makeRuntime({
      media: { getImageMetadata: vi.fn(async () => ({ width: 4000, height: 4000 })), resizeToJpeg },
    });
    const encoded = `data:image/png;base64,${PNG.toString("base64")}`;
    const result = await loadImageForTool(encoded, makeDeps({ runtime }), {
      maxDimensionPx: 1200,
      maxBytes: 5 * 1024 * 1024,
    });
    expect(resizeToJpeg).toHaveBeenCalled();
    expect(result).toMatchObject({ ok: true });
  });

  it("refuses a data url that is not an image", async () => {
    // Reachable from a hostile `data.file` in an image segment. Without the
    // mime gate this became `{type:"image", mimeType:"text/html"}` on the wire
    // to the model.
    const result = await loadImageForTool("data:text/html,<script>x</script>", makeDeps());
    expect(result).toMatchObject({ ok: false });
    if (!result.ok) expect(result.error).toContain("text/html");
  });

  it("sniffs a data url instead of believing its declared type", async () => {
    // `data:image/png;base64,<html bytes>` passes a check of the DECLARED mime.
    // Only sniffing catches it — the same treatment `downloadImage` gives a
    // fetched payload.
    const runtime = makeRuntime({ media: { detectMime: vi.fn(async () => "text/html") } });
    const encoded = `data:image/png;base64,${Buffer.from("<html>hi</html>").toString("base64")}`;
    const result = await loadImageForTool(encoded, makeDeps({ runtime }));
    expect(result).toMatchObject({ ok: false });
    if (!result.ok) expect(result.error).toContain("text/html");
  });

  it("does not assume image/jpeg for a data url that declares nothing", async () => {
    // `decodeDataUrl` defaults an undeclared type to image/jpeg for its own
    // callers; the sniff must override that rather than inherit the guess.
    const runtime = makeRuntime({ media: { detectMime: vi.fn(async () => undefined) } });
    const result = await loadImageForTool("data:,AAAA", makeDeps({ runtime }));
    expect(result).toMatchObject({ ok: false });
  });

  it("keeps the declared type when the host exposes no sniffer", async () => {
    // Degradation, not a hard failure: without `detectMime` the declared type
    // is the only signal there is.
    const result = await loadImageForTool(
      `data:image/png;base64,${PNG.toString("base64")}`,
      makeDeps(),
    );
    expect(result).toMatchObject({ ok: true });
  });

  it("decodes a data url without fetching", async () => {
    const runtime = makeRuntime();
    const encoded = `data:image/png;base64,${PNG.toString("base64")}`;
    const result = await loadImageForTool(encoded, makeDeps({ runtime }));
    expect(result.ok).toBe(true);
    expect(runtime.channel!.media!.fetchRemoteMedia).not.toHaveBeenCalled();
  });
});

describe("describeStoredImage", () => {
  const cfg = {} as OpenClawConfig;

  it("reports a runtime with no media-understanding surface", async () => {
    const result = await describeStoredImage({ filePath: "/m/a.png", cfg, deps: makeDeps() });
    expect(result).toMatchObject({ ok: false });
    if (!result.ok) expect(result.error).toContain("describeImageFile");
  });

  it("returns the description and which model produced it", async () => {
    const runtime = makeRuntime({
      mediaUnderstanding: {
        describeImageFile: vi.fn(async () => ({ text: "  一张猫的照片  ", provider: "zai", model: "glm-4.6v" })),
      },
    });
    const result = await describeStoredImage({
      filePath: "/m/a.png",
      cfg,
      prompt: "图里是什么",
      deps: makeDeps({ runtime }),
    });
    expect(result).toEqual({ ok: true, text: "一张猫的照片", provider: "zai", model: "glm-4.6v" });
  });

  it("treats an empty description as a failure worth explaining", async () => {
    const runtime = makeRuntime({
      mediaUnderstanding: { describeImageFile: vi.fn(async () => ({ text: "   " })) },
    });
    const result = await describeStoredImage({ filePath: "/m/a.png", cfg, deps: makeDeps({ runtime }) });
    expect(result).toMatchObject({ ok: false });
    if (!result.ok) expect(result.error).toContain("tools.media.image");
  });
});

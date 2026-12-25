import { mkdtemp, mkdir, readdir, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MEDIA_CLEANUP_DEFAULTS, resolveMediaCleanup, resolveSnowLumaAccount } from "../src/config.js";
import {
  mediaKindOf,
  resolveInboundDirs,
  sweepMedia,
  taggedFileName,
} from "../src/media-files.js";
import { clearSnowLumaRuntime, setSnowLumaRuntime } from "../src/runtime.js";
import { createSnowLumaAgentTools } from "../src/tools.js";

const HOUR = 3_600_000;
const NOW = 1_800_000_000_000;
const UUID = "ec9a8286-81b4-4b4d-a870-2b37653fd6a4";

let root: string;
beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "snowluma-media-"));
});
afterEach(() => rm(root, { recursive: true, force: true }));

async function put(rel: string, ageHours: number): Promise<string> {
  const file = path.join(root, rel);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, "data");
  const at = new Date(NOW - ageHours * HOUR);
  await utimes(file, at, at);
  return file;
}
const exists = (file: string) => stat(file).then(() => true, () => false);
const sweep = (dirs: string[], cleanup = MEDIA_CLEANUP_DEFAULTS) =>
  sweepMedia({ inboundDirs: dirs.map((d) => path.join(root, d)), cleanup, now: NOW });

describe("file naming", () => {
  it("tags by kind and keeps path separators from eating the tag", () => {
    expect(taggedFileName("image", "a.png")).toBe("snowluma-image-a.png");
    expect(taggedFileName("image", "x/y\\z.png")).toBe("snowluma-image-x_y_z.png");
    expect(taggedFileName("voice", undefined)).toBe("snowluma-voice-voice");
  });

  it("recognises only names the host derived from a tagged one", () => {
    expect(mediaKindOf(`snowluma-image-a---${UUID}.png`)).toBe("image");
    expect(mediaKindOf(`input-snowluma-voice-voice---${UUID}.mp3`)).toBe("voice");
    expect(mediaKindOf(`a---${UUID}.png`)).toBeUndefined();
    expect(mediaKindOf("snowluma-image-notes.png")).toBeUndefined();
    expect(mediaKindOf(`my-snowluma-image-a---${UUID}.png`)).toBeUndefined();
  });
});

describe("sweepMedia", () => {
  it("applies each category's own age and leaves everything else alone", async () => {
    const oldImage = await put(`inbound/snowluma-image-a---${UUID}.png`, 169);
    const newImage = await put(`inbound/snowluma-image-b---${UUID}.png`, 167);
    const oldVoice = await put(`inbound/snowluma-voice-v---${UUID}.mp3`, 25);
    const foreign = await put(`inbound/a---${UUID}.png`, 9999);
    const userFile = await put("inbound/snowluma-image-notes.png", 9999);

    await expect(sweep(["inbound"])).resolves.toEqual({ image: 1, voice: 1, bytes: 8, kept: 1, errors: [] });
    expect(await exists(oldImage)).toBe(false);
    expect(await exists(oldVoice)).toBe(false);
    for (const kept of [newImage, foreign, userFile]) expect(await exists(kept)).toBe(true);
  });

  it("keeps a category forever at 0 hours", async () => {
    const image = await put(`inbound/snowluma-image-a---${UUID}.png`, 9999);
    await sweep(["inbound"], { ...MEDIA_CLEANUP_DEFAULTS, imageHours: 0 });
    expect(await exists(image)).toBe(true);
  });

  it("removes a staging folder once it holds nothing but the host's .gitignore", async () => {
    await put(`workspace/media/inbound/openclaw-staged-1/input-snowluma-image-a---${UUID}.png`, 200);
    await put("workspace/media/inbound/openclaw-staged-1/.gitignore", 200);
    await put(`workspace/media/inbound/openclaw-staged-2/input-snowluma-image-a---${UUID}.png`, 200);
    const kept = await put("workspace/media/inbound/openclaw-staged-2/result.txt", 200);

    await sweep(["workspace/media/inbound"]);
    expect(await readdir(path.join(root, "workspace/media/inbound"))).toEqual(["openclaw-staged-2"]);
    expect(await exists(kept)).toBe(true);
  });

  it("removes an emptied turn-input tree, but never a workspace", async () => {
    await put(`media/turn-input-1/media/inbound/openclaw-staged-1/input-snowluma-image-a---${UUID}.png`, 200);
    await put(`workspace/media/inbound/openclaw-staged-1/input-snowluma-image-a---${UUID}.png`, 200);
    await sweep(["media/turn-input-1/media/inbound", "workspace/media/inbound"]);
    expect(await exists(path.join(root, "media/turn-input-1"))).toBe(false);
    expect(await exists(path.join(root, "workspace/media/inbound"))).toBe(true);
  });

  it("does not follow a linked staging folder", async () => {
    const outside = await put(`elsewhere/snowluma-image-a---${UUID}.png`, 9999);
    await mkdir(path.join(root, "inbound"));
    await symlink(path.join(root, "elsewhere"), path.join(root, "inbound/openclaw-staged-1"), "junction");
    await sweep(["inbound"]);
    expect(await exists(outside)).toBe(true);
  });

  it("treats a missing directory as empty", async () => {
    await expect(sweep(["nope"])).resolves.toEqual({ image: 0, voice: 0, bytes: 0, kept: 0, errors: [] });
  });
});

describe("snowluma_clean_media", () => {
  afterEach(() => clearSnowLumaRuntime());
  const cleanTool = (mediaCleanup = {}) =>
    createSnowLumaAgentTools({ cfg: { channels: { snowluma: { mediaCleanup } } } as never }).find(
      (tool) => tool.name === "snowluma_clean_media",
    )!;
  const text = (result: { content: unknown[] }) => (result.content[0] as { text: string }).text;
  const age = (file: string, hours: number) => {
    const at = new Date(Date.now() - hours * HOUR);
    return utimes(file, at, at);
  };

  it("previews with dryRun, then deletes by the configured rules only", async () => {
    setSnowLumaRuntime({ state: { resolveStateDir: () => root } } as never);
    const staged = `workspace/media/inbound/openclaw-staged-1/input-snowluma-image-a---${UUID}.png`;
    const files = [await put(`media/inbound/snowluma-image-a---${UUID}.png`, 0), await put(staged, 0)];
    for (const file of files) await age(file, 13);
    const fresh = await put(`media/inbound/snowluma-image-b---${UUID}.png`, 0);
    await age(fresh, 11);
    const tool = cleanTool({ imageHours: 12 });
    expect(tool.description).toContain("图片超过 12 小时的删除，语音超过 1 天的删除");

    const preview = await tool.execute("1", { dryRun: true });
    expect(text(preview)).toContain("将删除 2 个图片文件、0 个语音文件");
    for (const file of files) expect(await exists(file)).toBe(true);

    // Extra arguments cannot loosen the rules.
    const done = await tool.execute("2", { imageHours: 1, path: "/" });
    expect(text(done)).toContain("已删除 2 个图片文件");
    expect(done.details).toMatchObject({ status: "ok", image: 2, kept: 1 });
    for (const file of files) expect(await exists(file)).toBe(false);
    expect(await exists(fresh)).toBe(true);
  });

  it("states when a category is kept forever, and fails cleanly without a host", async () => {
    const tool = cleanTool({ imageHours: 0 });
    expect(tool.description).toContain("图片一直保留");
    expect((await tool.execute("1", {})).details).toMatchObject({ status: "failed" });
  });
});

describe("resolveInboundDirs", () => {
  it("covers the media store, turn inputs, sandboxes and every workspace", async () => {
    for (const dir of ["media/turn-input-1", "media/outbound", "sandboxes/s1", "workspace", "workspace-b", "agents"]) {
      await mkdir(path.join(root, dir), { recursive: true });
    }
    const dirs = await resolveInboundDirs(
      {
        state: { resolveStateDir: () => root },
        agent: {
          resolveAgentWorkspaceDir: (_cfg, id) => {
            if (id === "bad") throw new Error("unknown agent");
            return path.join(root, "custom", id);
          },
        },
      },
      { agents: { list: [{ id: "one" }, { id: "bad" }], entries: { two: {} } } },
    );
    const rel = dirs.map((dir) => path.relative(root, dir).replaceAll("\\", "/")).sort();
    expect(rel).toEqual(
      [
        "media/inbound",
        "media/turn-input-1/media/inbound",
        "sandboxes/s1/media/inbound",
        "workspace/media/inbound",
        "workspace-b/media/inbound",
        "custom/main/media/inbound",
        "custom/one/media/inbound",
        "custom/two/media/inbound",
      ].sort(),
    );
  });

  it("finds nothing on a host without a state dir helper", async () => {
    await expect(resolveInboundDirs({}, {})).resolves.toEqual([]);
  });
});

describe("config", () => {
  it("resolves channel-wide with defaults, 0 meaning forever", () => {
    expect(resolveMediaCleanup({})).toEqual(MEDIA_CLEANUP_DEFAULTS);
    const cfg = { channels: { snowluma: { wsUrl: "ws://x", mediaCleanup: { imageHours: 0, voiceHours: -1 } } } };
    expect(resolveMediaCleanup(cfg)).toEqual({ imageHours: 0, voiceHours: 24 });
    expect(resolveSnowLumaAccount(cfg).config).not.toHaveProperty("mediaCleanup");
  });
});

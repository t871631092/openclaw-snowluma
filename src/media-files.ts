/**
 * Naming and retention of the files this plugin causes to land on disk.
 *
 * WHY THIS EXISTS. Every inbound picture ends up on disk TWICE: once in the
 * host's media store (`<state>/media/inbound`, written by `saveMediaBuffer`) and
 * once more where the host stages it for the turn — inside the agent workspace
 * (`<workspace>/media/inbound/openclaw-staged-<uuid>/`, openclaw 2026.8.1) or
 * under `<state>/media/turn-input-<uuid>/` (2026.12.20). Neither copy is ever
 * removed by default: the host's own sweep only runs when `attachments.ttlHours`
 * is set, covers every channel at once, and never touches a workspace.
 *
 * WHY A FILE-NAME TAG and not a directory of our own. The host resolves inbound
 * attachments (`media://inbound/<id>`, previews, history) through `inbound/`
 * specifically, and its staged copies go wherever it likes — but it keeps the
 * original file name in both. A name we chose is therefore the one thing that
 * identifies our files everywhere, and it is what makes a delete by rule
 * safe: anything without the tag (other channels, the user's own files, files
 * from before this version) is never touched.
 */

import { promises as fs } from "node:fs";
import path from "node:path";
import type { ResolvedMediaCleanupConfig } from "./types.js";

export type MediaKind = "image" | "voice";

const TAG = "snowluma";

/**
 * `<our tag>-<kind>-<original name>` for `saveMediaBuffer`. The tag leads
 * because the host truncates the name to 60 characters from the end; separators
 * are folded because the host keeps only the last path component.
 */
export function taggedFileName(kind: MediaKind, name: string | undefined): string {
  return `${TAG}-${kind}-${(name?.trim() || kind).replace(/[\\/:]+/g, "_")}`;
}

/** `[input-]snowluma-<kind>-…---<uuid>[.ext]`: exactly what the host makes of a tagged name. */
const TAGGED_FILE_RE =
  /^(?:input-)?snowluma-(image|voice)-.*---[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}(?:\.[a-z0-9]{1,16})?$/i;

/** Which of our categories a file on disk belongs to, or `undefined` when it is not ours. */
export function mediaKindOf(fileName: string): MediaKind | undefined {
  return TAGGED_FILE_RE.exec(fileName)?.[1]?.toLowerCase() as MediaKind | undefined;
}

export interface SweepResult {
  /** Expired files per category: deleted, or with `dryRun` merely found. */
  image: number;
  voice: number;
  bytes: number;
  /** Our files that are still within their retention. */
  kept: number;
  /** One line per file or directory that could not be processed. */
  errors: string[];
}

const HOUR_MS = 3_600_000;
const STAGED_DIR_PREFIX = "openclaw-staged-";

function errorCode(err: unknown): string | undefined {
  return (err as { code?: string } | null)?.code;
}

async function listDir(dir: string) {
  try {
    return await fs.readdir(dir, { withFileTypes: true });
  } catch (err) {
    const code = errorCode(err);
    if (code === "ENOENT" || code === "ENOTDIR") return [];
    throw err;
  }
}

/** Removes `dir` only if it is empty; anything else is left exactly as it is. */
async function removeIfEmpty(dir: string): Promise<boolean> {
  return fs.rmdir(dir).then(
    () => true,
    () => false,
  );
}

/**
 * Delete expired tagged files under the given `media/inbound` directories, and
 * the per-turn staging folders that become empty as a result. A failure on one
 * file or directory is reported and never stops the rest.
 */
export async function sweepMedia(params: {
  inboundDirs: string[];
  cleanup: ResolvedMediaCleanupConfig;
  now: number;
  /** Report what would be deleted without touching anything. */
  dryRun?: boolean;
}): Promise<SweepResult> {
  const { cleanup, now, dryRun } = params;
  const result: SweepResult = { image: 0, voice: 0, bytes: 0, kept: 0, errors: [] };
  const maxAgeMs = { image: cleanup.imageHours * HOUR_MS, voice: cleanup.voiceHours * HOUR_MS };

  /** Returns how many files it deleted directly inside `dir`. */
  const sweepFiles = async (dir: string, entries: Awaited<ReturnType<typeof listDir>>): Promise<number> => {
    let deleted = 0;
    for (const entry of entries) {
      // `isFile()` is false for a symlink, so a link is never followed or removed.
      const kind = entry.isFile() ? mediaKindOf(entry.name) : undefined;
      if (!kind) continue;
      const file = path.join(dir, entry.name);
      try {
        const stat = await fs.lstat(file);
        if (maxAgeMs[kind] <= 0 || now - stat.mtimeMs < maxAgeMs[kind]) {
          result.kept += 1;
          continue;
        }
        if (!dryRun) await fs.unlink(file);
        deleted += 1;
        result[kind] += 1;
        result.bytes += stat.size;
      } catch (err) {
        if (errorCode(err) !== "ENOENT") result.errors.push(`${file}: ${String(err)}`);
      }
    }
    return deleted;
  };

  for (const inbound of new Set(params.inboundDirs.map((dir) => path.resolve(dir)))) {
    try {
      const entries = await listDir(inbound);
      await sweepFiles(inbound, entries);
      for (const entry of entries) {
        if (!entry.isDirectory() || !entry.name.startsWith(STAGED_DIR_PREFIX)) continue;
        const staged = path.join(inbound, entry.name);
        if ((await sweepFiles(staged, await listDir(staged))) === 0 || dryRun) continue;
        // The host drops a `.gitignore` next to the staged inputs; once those
        // are gone it is the only thing keeping the folder alive.
        const left = await listDir(staged);
        if (left.length === 1 && left[0]!.name === ".gitignore" && left[0]!.isFile()) {
          await fs.unlink(path.join(staged, ".gitignore"));
        }
        if (!(await removeIfEmpty(staged))) continue;
        // `<media>/turn-input-<uuid>/media/inbound` exists for one turn only.
        const mediaDir = path.dirname(inbound);
        const turnRoot = path.dirname(mediaDir);
        if (!path.basename(turnRoot).startsWith("turn-input-")) continue;
        if ((await removeIfEmpty(inbound)) && (await removeIfEmpty(mediaDir))) await removeIfEmpty(turnRoot);
      }
    } catch (err) {
      result.errors.push(`${inbound}: ${String(err)}`);
    }
  }
  return result;
}

/** The slice of `PluginRuntime` needed to find the host's directories. */
export interface MediaDirsRuntimeLike {
  state?: { resolveStateDir?: (env?: NodeJS.ProcessEnv) => string };
  agent?: { resolveAgentWorkspaceDir?: (cfg: never, agentId: string) => string };
}

function configuredAgentIds(cfg: unknown): string[] {
  const agents = (cfg as { agents?: { list?: unknown; entries?: unknown } } | undefined)?.agents;
  const ids = ["main"];
  if (Array.isArray(agents?.list)) {
    for (const entry of agents.list) {
      const id = (entry as { id?: unknown } | null)?.id;
      if (typeof id === "string" && id) ids.push(id);
    }
  }
  if (agents?.entries && typeof agents.entries === "object") ids.push(...Object.keys(agents.entries));
  return ids;
}

/** Every `media/inbound` directory the host may have put one of our files in. */
export async function resolveInboundDirs(
  runtime: MediaDirsRuntimeLike | null | undefined,
  cfg: unknown,
): Promise<string[]> {
  const stateDir = runtime?.state?.resolveStateDir?.();
  if (!stateDir) return [];

  const roots = [stateDir];
  const addChildren = async (dir: string, matches: (name: string) => boolean) => {
    for (const entry of await listDir(dir)) {
      if (entry.isDirectory() && matches(entry.name)) roots.push(path.join(dir, entry.name));
    }
  };
  await addChildren(path.join(stateDir, "media"), (name) => name.startsWith("turn-input-"));
  await addChildren(path.join(stateDir, "sandboxes"), () => true);
  await addChildren(stateDir, (name) => name === "workspace" || name.startsWith("workspace-"));

  // A workspace may be configured to live anywhere, so ask the host as well.
  for (const id of configuredAgentIds(cfg)) {
    try {
      const dir = runtime?.agent?.resolveAgentWorkspaceDir?.(cfg as never, id);
      if (dir) roots.push(dir);
    } catch {
      // An id this host does not know simply has no workspace to clean.
    }
  }
  return roots.map((root) => path.join(root, "media", "inbound"));
}

// Disk persistence for network fence high-water marks, command tag records, stop barriers, and exit markers.
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { isFence, rulesDigest, TAG_RE } from "./rules.mjs";

/** Persist both the entry and its parent before acknowledging a barrier. */
export function syncTagsDirs(tagsDir, children = []) {
  for (const directory of [...children, tagsDir, join(tagsDir, "..")]) {
    const fd = openSync(directory, "r");
    try {
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  }
}

function parsePersistedFenceRecord(raw) {
  if (raw.startsWith("{")) {
    const record = JSON.parse(raw);
    if (
      typeof record.tag !== "string" ||
      !TAG_RE.test(record.tag) ||
      typeof record.authority !== "string" ||
      !/^[a-f0-9]{64}$/.test(record.authority)
    ) {
      throw new Error("Invalid persisted network fence binding.");
    }
    return { persisted: record.token, advancingTag: record };
  }
  const persisted = Number(raw);
  if (String(persisted) !== raw) throw new Error("Invalid persisted network fence.");
  return { persisted, advancingTag: null };
}

/** Loads the persisted fence and optional tag binding from disk if present. */
export function loadPersistedFence(fenceDir, fencePath, initialFence) {
  let fence = initialFence;
  let persisted = -1;
  let advancingTag = null;
  if (!fencePath) return { fence, persisted, advancingTag };
  try {
    const raw = readFileSync(fencePath, "utf8");
    const parsed = parsePersistedFenceRecord(raw);
    if (!isFence(parsed.persisted)) throw new Error("Invalid persisted network fence.");
    persisted = parsed.persisted;
    advancingTag = parsed.advancingTag;
    fence = Math.max(fence, persisted);
  } catch (e) {
    // Only a volume never initialized for fencing may lack the record.
    if (e.code !== "ENOENT" || existsSync(fenceDir)) throw e;
  }
  return { fence, persisted, advancingTag };
}

export function stageFenceFile(fenceDir, fencePath, token, persisted, binding) {
  if (!fencePath || token <= persisted) return undefined;
  mkdirSync(fenceDir, { recursive: true, mode: 0o700 });
  const temp = `${fencePath}.tmp`;
  writeFileSync(temp, JSON.stringify(binding ?? token), { mode: 0o600, flush: true });
  return temp;
}

export function commitFenceFile(tagsDir, fenceDir, fencePath, temp) {
  renameSync(temp, fencePath);
  // After rename we must never serve an older generation, even on a disk error.
  try {
    syncTagsDirs(tagsDir, [fenceDir]);
  } catch {
    process.exit(1);
  }
}

/** The time the command `tag` was first registered (the record on the volume), or null. */
export function readTagRecord(tagsDir, tag) {
  if (tagsDir === undefined) return null;
  try {
    const raw = readFileSync(join(tagsDir, tag), "utf8");
    // Older timestamp-only records still prove a launch, never a rule match.
    return raw.startsWith("{") ? JSON.parse(raw).startedAt : raw || null;
  } catch {
    return null;
  }
}

/**
 * The exit record of a background command, from the device's records volume (mounted read only
 * at `exitDir`, the sandbox user's own files): `{ code, timedOut? }`, or null when there is none.
 * It is readable while the sandbox is stopped.
 */
export function readExitRecord(exitDir, tag) {
  if (exitDir === undefined) return null;
  try {
    const { code, timedOut } = JSON.parse(readFileSync(join(exitDir, `${tag}.exit`), "utf8"));
    if (timedOut !== undefined) {
      return timedOut === true && code === null ? { code, timedOut } : null;
    }
    return code === null || Number.isSafeInteger(code) ? { code } : null;
  } catch {
    return null;
  }
}

/** The supervisor publishes this only after the child has started. */
export function readLaunchedFlag(exitDir, tag) {
  return exitDir !== undefined && existsSync(join(exitDir, `${tag}.ran`));
}

export function hasExitMarker(exitDir, tag) {
  return exitDir !== undefined && existsSync(join(exitDir, `${tag}.exit`));
}

export function isTagStopped(tagsDir, tag) {
  return !!tagsDir && existsSync(join(tagsDir, `${tag}.stopped`));
}

// Only the serialized apply that created this inode can roll it back. No launch
// has been acknowledged yet. Stop barriers and prior registrations stay intact.
export function rollbackTagFile(tagsDir, tag) {
  if (!tagsDir) return;
  rmSync(join(tagsDir, tag));
  syncTagsDirs(tagsDir);
}

function validateExistingTag(path, tag, token, fence, advancingTag, next, hosts) {
  const raw = readFileSync(path, "utf8");
  const prior = raw.startsWith("{") ? JSON.parse(raw) : null;
  if (
    !prior ||
    typeof prior.startedAt !== "string" ||
    !isFence(prior.token) ||
    prior.token > token
  ) {
    throw new Error("Invalid command registration.");
  }
  if (token === fence) {
    const binding =
      advancingTag?.token === token && advancingTag.tag === tag ? advancingTag : prior;
    if (binding.authority !== rulesDigest(binding.token, next, hosts)) {
      throw new Error("Stale network policy on a repeated command.");
    }
  }
  return { created: false, startedAt: prior.startedAt };
}

/** Writes the record of `tag` unless there is one: its time and whether this call wrote it. */
export function registerTagFile({
  tagsDir,
  tag,
  token,
  fence,
  advancingTag,
  authority,
  next,
  hosts,
}) {
  const now = new Date().toISOString();
  if (tagsDir === undefined) return { created: true, startedAt: now };
  mkdirSync(tagsDir, { recursive: true, mode: 0o700 });
  if (existsSync(join(tagsDir, `${tag}.stopped`))) {
    throw new Error("This command tag has already been stopped.");
  }
  const path = join(tagsDir, tag);
  let fd;
  try {
    fd = openSync(path, "wx", 0o600);
  } catch (e) {
    if (e?.code !== "EEXIST") throw e;
    return validateExistingTag(path, tag, token, fence, advancingTag, next, hosts);
  }
  try {
    try {
      writeFileSync(fd, JSON.stringify({ startedAt: now, token, authority }));
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    syncTagsDirs(tagsDir);
    return { created: true, startedAt: now };
  } catch (e) {
    rollbackTagFile(tagsDir, tag);
    throw e;
  }
}

export function writeStopBarriers(tagsDir, tags, onRetire) {
  if (
    !tagsDir ||
    !Array.isArray(tags) ||
    tags.length > 1000 ||
    tags.some((tag) => typeof tag !== "string" || !TAG_RE.test(tag))
  ) {
    throw new Error("Invalid stop request.");
  }
  mkdirSync(tagsDir, { recursive: true, mode: 0o700 });
  const stopped = [...new Set(tags)];
  for (const tag of stopped) {
    writeFileSync(join(tagsDir, `${tag}.stopped`), "", { mode: 0o600, flush: true });
    onRetire(tag);
  }
  syncTagsDirs(tagsDir);
  return stopped;
}

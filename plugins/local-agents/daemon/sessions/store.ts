// On-disk session journal store: `<state>/sessions/<conversation>/{meta.json,events.jsonl}`.

import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import {
  appendFile,
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
} from "node:fs/promises";
import { join } from "node:path";
import type { ExternalEvent } from "@capybara-hq/plugin-sdk";
import { MAX_CONVERSATION_ID, type SessionMeta, type SessionStoreHandle } from "./types.js";

async function syncDirectory(path: string) {
  const dir = await open(path, "r");
  try {
    await dir.sync();
  } finally {
    await dir.close();
  }
}

/** Called inside the live session's exclusive chain. Later turn writes reuse the same meta. */
export async function persistDriverIdentity(
  store: SessionStoreHandle,
  meta: SessionMeta,
  identity: Pick<SessionMeta, "driverSessionId" | "driverCwd" | "driverVersion">,
): Promise<void> {
  await store.write({ ...meta, ...identity });
  Object.assign(meta, identity);
}

/** The sessions on disk: `<state>/sessions/<conversation>/{meta.json,events.jsonl}`. */
export class SessionStore implements SessionStoreHandle {
  private readonly root: string;

  constructor(readonly stateDir: string) {
    this.root = join(stateDir, "sessions");
  }

  /** One directory per id: the id's bytes in base64url, so no two ids share one. */
  dir(conversationId: string): string {
    if (conversationId.length > MAX_CONVERSATION_ID)
      throw new Error("The conversation id is too long.");
    return join(this.root, Buffer.from(conversationId).toString("base64url"));
  }

  async write(meta: SessionMeta): Promise<void> {
    const dir = this.dir(meta.conversationId);
    for (const path of [this.root, dir]) {
      await mkdir(path, { recursive: true, mode: 0o700 });
      if (!(await lstat(path)).isDirectory()) throw Error("Unsafe session directory.");
    }
    // Retry both directory links even if a previous write created them but failed to sync.
    await syncDirectory(this.stateDir);
    await syncDirectory(this.root);
    const tmp = join(dir, `meta.${randomUUID()}.tmp`);
    const file = await open(tmp, "wx", 0o600);
    try {
      try {
        await file.writeFile(JSON.stringify(meta));
        await file.sync();
      } finally {
        await file.close();
      }
      await rename(tmp, join(dir, "meta.json"));
    } catch (error) {
      await rm(tmp, { force: true });
      throw error;
    }
    // A failure here leaves the replacement visible, but we must not acknowledge it.
    await syncDirectory(dir);
  }

  /** Only check a known, synced snapshot. A readable journal alone cannot establish recovery. */
  async matches(meta: SessionMeta): Promise<boolean> {
    const dir = this.dir(meta.conversationId);
    if ((await realpath(dir)) !== dir) return false;
    const expected = Buffer.from(JSON.stringify(meta));
    const path = join(dir, "meta.json");
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = await file.stat({ bigint: true });
      if (!stat.isFile() || stat.nlink !== 1n || stat.size !== BigInt(expected.length))
        return false;
      const buffer = Buffer.alloc(expected.length + 1);
      const { bytesRead } = await file.read(buffer);
      if (bytesRead !== expected.length || !expected.equals(buffer.subarray(0, bytesRead)))
        return false;
      // An atomic replacement leaves a readable handle to the previous session.
      const current = await lstat(path, { bigint: true });
      return (
        current.dev === stat.dev && current.ino === stat.ino && current.ctimeNs === stat.ctimeNs
      );
    } finally {
      await file.close();
    }
  }

  async read(conversationId: string): Promise<SessionMeta | undefined> {
    try {
      const meta = JSON.parse(
        await readFile(join(this.dir(conversationId), "meta.json"), "utf8"),
      ) as SessionMeta;
      // Protocol 8 persisted a CLI session ID without an owner binding. Only
      // recovery can close its outstanding work. Never adopt it for a new owner.
      if (!meta.orgId || !meta.accountId || !meta.deviceId)
        throw Error("This session has no owner binding. Start a new conversation.");
      return meta;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
      return undefined;
    }
  }

  async list(): Promise<SessionMeta[]> {
    let names: string[];
    try {
      names = await readdir(this.root);
    } catch {
      return [];
    }
    const metas: SessionMeta[] = [];
    for (const name of names) {
      try {
        metas.push(
          JSON.parse(await readFile(join(this.root, name, "meta.json"), "utf8")) as SessionMeta,
        );
      } catch {
        // a directory without a readable meta is not a session
      }
    }
    return metas;
  }

  async appendEvents(conversationId: string, events: ExternalEvent[]): Promise<void> {
    if (events.length === 0) return;
    const file = join(this.dir(conversationId), "events.jsonl");
    await appendFile(file, `${events.map((e) => JSON.stringify(e)).join("\n")}\n`, {
      mode: 0o600,
    });
  }

  async remove(conversationId: string): Promise<void> {
    await rm(this.dir(conversationId), { recursive: true, force: true });
  }
}

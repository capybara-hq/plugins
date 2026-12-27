// On-disk session journal store: `<state>/sessions/<conversation>/{meta.json,events.jsonl}`.

import { appendFile, mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { ExternalEvent } from "@capybara-hq/plugin-sdk";
import { MAX_CONVERSATION_ID, type SessionMeta, type SessionStoreHandle } from "./types.js";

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
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const tmp = join(dir, "meta.json.tmp");
    await writeFile(tmp, JSON.stringify(meta), { mode: 0o600 });
    await rename(tmp, join(dir, "meta.json"));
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

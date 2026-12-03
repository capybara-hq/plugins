import type { ExtensionContext, ExtensionTransaction } from "@capybara-hq/plugin-sdk";
import type { Kysely } from "kysely";
import type { CollabDatabase } from "./types.js";

export type EffectContext = Pick<
  ExtensionContext,
  "agents" | "inbox" | "log" | "outbox" | "people" | "triggers"
>;

const effectContext = Symbol("collab effect context");
const writeScope = Symbol("collab write scope");

/** A Kysely handle typed with the plugin's tables. */
export type CollabDb = Kysely<CollabDatabase> & {
  [effectContext]?: EffectContext;
  [writeScope]?: WriteScope;
};

interface WriteScope {
  ctx: EffectContext;
  /** The original handle issued by the kernel, used to stage effects. */
  tx: ExtensionTransaction;
  afterCommit: (() => Promise<void>)[];
}

/** Add Collab's write capabilities without modifying the database handle issued by the kernel. */
export function collabDb(db: ExtensionContext["db"] | CollabDb, effects?: EffectContext): CollabDb {
  const typed = db as CollabDb;
  return effects ? withProperty(typed, effectContext, effects) : typed;
}

function withProperty<K extends typeof effectContext | typeof writeScope>(
  db: CollabDb,
  key: K,
  value: CollabDb[K],
): CollabDb {
  return new Proxy(db, {
    get(target, property) {
      if (property === key) return value;
      const member = Reflect.get(target, property, target);
      return typeof member === "function" ? member.bind(target) : member;
    },
  });
}

/** A domain write and its effects commit together. Only legacy inbox ID resolution follows commit. */
export async function mutate<T>(db: CollabDb, write: (tx: CollabDb) => Promise<T>): Promise<T> {
  const ctx = db[effectContext];
  if (!ctx) throw new Error("Collab writes require an effect context");
  const afterCommit: WriteScope["afterCommit"] = [];
  const result = await db.transaction().execute((tx) =>
    write(
      withProperty(tx, writeScope, {
        ctx,
        tx: tx as unknown as ExtensionTransaction,
        afterCommit,
      }),
    ),
  );
  for (const resolve of afterCommit) await resolve();
  return result;
}

export function effectsOf(db: CollabDb): WriteScope {
  const scope = db[writeScope];
  if (!scope) throw new Error("Collab effects require a live mutation");
  return scope;
}

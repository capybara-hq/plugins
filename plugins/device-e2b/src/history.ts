import { createHash } from "node:crypto";
import type { ExtensionContext } from "@capybara-hq/plugin-sdk";

type Db = ExtensionContext["db"];

export class MissingBindingError extends Error {}

/**
 * A short row lock serializes first delivery and cancellation across replicas. The lock is
 * released before envd I/O. A VM-side stop marker closes the interval between admission
 * and the wrapper's first instruction. Never expire a tag while its file system exists.
 */
export function commandHistory(db: () => Db, apiUrl: string) {
  const endpoint = createHash("sha256").update(new URL(apiUrl).href).digest("hex");
  const key = (sandbox_id: string) => ({ endpoint, sandbox_id });
  const locked = <T>(
    id: string,
    work: (tx: Db, binding: { org_id: string; device_name: string }) => Promise<T>,
  ) =>
    db()
      .transaction()
      .execute(async (tx) => {
        const binding = await tx
          .selectFrom("instances")
          .select(["org_id", "device_name"])
          .where("endpoint", "=", endpoint)
          .where("sandbox_id", "=", id)
          .forUpdate()
          .executeTakeFirst();
        if (!binding) throw new MissingBindingError("No command history binding for this device.");
        return work(tx, { org_id: binding.org_id, device_name: binding.device_name });
      });
  const rows = (tx: Db, id: string) =>
    tx
      .selectFrom("commands")
      .selectAll()
      .where("endpoint", "=", endpoint)
      .where("sandbox_id", "=", id);
  return {
    async bind(id: string, name: string) {
      const inserted = await db()
        .insertInto("instances")
        .values({ ...key(id), device_name: name })
        .onConflict((c) => c.columns(["endpoint", "sandbox_id"]).doNothing())
        .returning("device_name")
        .executeTakeFirst();
      if (!inserted)
        await db()
          .selectFrom("instances")
          .select("device_name")
          .where("endpoint", "=", endpoint)
          .where("sandbox_id", "=", id)
          .where("device_name", "=", name)
          .executeTakeFirstOrThrow();
    },
    async remove(id: string) {
      await db()
        .deleteFrom("instances")
        .where("endpoint", "=", endpoint)
        .where("sandbox_id", "=", id)
        .execute();
    },
    admit(id: string, tag: string, background: boolean) {
      return locked(id, async (tx, binding) => {
        const existing = await rows(tx, id).where("tag", "=", tag).executeTakeFirst();
        if (existing) {
          if (existing.disposition !== "admitted")
            throw new Error("This command tag has been stopped.");
          if (!background || !existing.background) throw new Error("This command tag already ran.");
          return { created: false, startedAt: String(existing.started_at) };
        }
        const startedAt = new Date().toISOString();
        await tx
          .insertInto("commands")
          .values({
            ...key(id),
            ...binding,
            tag,
            background,
            started_at: startedAt,
            disposition: "admitted",
          })
          .execute();
        return { created: true, startedAt };
      });
    },
    async admitted(id: string, tag: string) {
      const row = await rows(db(), id).where("tag", "=", tag).executeTakeFirst();
      return row?.started_at != null;
    },
    cancel(id: string, tags: string[]) {
      return locked(id, async (tx, binding) => {
        const prior = await rows(tx, id).where("tag", "in", tags).execute();
        const existing = new Set(prior.map((row) => row.tag));
        const unseen = tags.filter((tag) => !existing.has(tag));
        if (unseen.length)
          await tx
            .insertInto("commands")
            .values(
              unseen.map((tag) => ({
                ...key(id),
                ...binding,
                tag,
                background: false,
                started_at: null,
                disposition: "stopped",
              })),
            )
            .execute();
        await tx
          .updateTable("commands")
          .set({ disposition: "pending" })
          .where("endpoint", "=", endpoint)
          .where("sandbox_id", "=", id)
          .where("tag", "in", tags)
          .where("disposition", "=", "admitted")
          .execute();
        return new Set(
          prior.filter((row) => row.disposition !== "stopped").map((row) => String(row.tag)),
        );
      });
    },
    async pending(id: string) {
      const pending = await rows(db(), id)
        .where("disposition", "=", "pending")
        .limit(1000)
        .execute();
      return pending.map((r) => String(r.tag));
    },
    async complete(id: string, tags: string[]) {
      if (!tags.length) return;
      await db()
        .updateTable("commands")
        .set({ disposition: "stopped" })
        .where("endpoint", "=", endpoint)
        .where("sandbox_id", "=", id)
        .where("tag", "in", tags)
        .where("disposition", "=", "pending")
        .execute();
    },
  };
}

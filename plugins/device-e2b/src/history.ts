import { createHash, randomUUID } from "node:crypto";
import {
  CLOCK_SKEW_MS,
  DeviceRequestNotSentError,
  deviceExecTagTime,
  type ExecRequest,
  type ExtensionContext,
} from "@capybara-hq/plugin-sdk";

type Db = ExtensionContext["db"];
export class MissingBindingError extends Error {}
/**
 * Another call's network update (or its owed sweep) is in flight on the VM. Nothing was recorded
 * or sent: the caller may wait for it to settle and try again with the same rules.
 */
export class NetworkBusyError extends DeviceRequestNotSentError {}
// A sweep has a shorter local deadline. Allow two skew windows before
// recovering one whose replica vanished while it still held the claim.
export const CLEANUP_TIMEOUT_MS = 90_000;
const cleanupDeadline = () => Date.now() + CLEANUP_TIMEOUT_MS + 2 * CLOCK_SKEW_MS;
const KEEP_MS = 7 * 24 * 60 * 60 * 1000;
const hash = (text: string) => createHash("sha256").update(text).digest("hex");

interface Binding {
  device_name: string;
  org_id: string;
  lifecycle: string;
  cold_through_ms: string;
  watermark_ms: string;
  policy_ticket: string | null;
  policy_value: string | null;
  policy_writer: string | null;
  policy_cleanup: boolean;
  cleanup_until_ms: string | null;
}

/** Short transactions serialize the command journal. No VM I/O runs under the row lock. */
export function commandHistory(db: () => Db, apiUrl: string) {
  const url = new URL(apiUrl);
  url.pathname = url.pathname.replace(/\/+$/, "");
  const endpoint = hash(url.href);
  const key = (sandbox_id: string) => ({ endpoint, sandbox_id });
  const instance = (tx: Db, id: string) =>
    tx
      .selectFrom("instances")
      .selectAll()
      .where("endpoint", "=", endpoint)
      .where("sandbox_id", "=", id);
  const change = (tx: Db, id: string) =>
    tx.updateTable("instances").where("endpoint", "=", endpoint).where("sandbox_id", "=", id);
  const rows = (tx: Db, id: string) =>
    tx
      .selectFrom("commands")
      .selectAll()
      .where("endpoint", "=", endpoint)
      .where("sandbox_id", "=", id);
  const update = (tx: Db, id: string) =>
    tx.updateTable("commands").where("endpoint", "=", endpoint).where("sandbox_id", "=", id);
  const locked = <T>(id: string, work: (tx: Db, b: Binding) => Promise<T>, active = true) =>
    db()
      .transaction()
      .execute(async (tx) => {
        const b = await instance(tx, id).forUpdate().executeTakeFirst();
        if (!b || (active && b.lifecycle !== "active"))
          throw new MissingBindingError("No active command history binding for this device.");
        return work(tx, b as Binding);
      });
  const get = async (id: string): Promise<Binding | undefined> =>
    instance(db(), id).executeTakeFirst() as Promise<Binding | undefined>;
  const reserve = async (id: string, name: string, lifecycle: string) => {
    await db()
      .insertInto("instances")
      .values({ ...key(id), device_name: name, lifecycle })
      .onConflict((c) => c.columns(["endpoint", "sandbox_id"]).doNothing())
      .execute();
    // A hidden row wins the conflict too. Never mutate the VM unless the claim is visible.
    const row = await get(id);
    if (!row || (name && row.device_name !== name))
      throw new Error("E2B device binding is unavailable in this scope.");
    return row;
  };
  // Advance only over records we can evict, never over a future retention deadline or
  // unresolved admission. A retained live record always takes priority over the watermark.
  const prune = async (tx: Db, id: string, b: Binding, now: number) => {
    const cutoff = now - KEEP_MS;
    const candidates = await rows(tx, id)
      .where("issued_ms", "<=", cutoff)
      .where("retain_until_ms", "<=", now)
      .where((q) =>
        q.or([
          q("disposition", "=", "stopped"),
          q.and([q("finished", "=", true), q("disposition", "=", "admitted")]),
        ]),
      )
      .orderBy("issued_ms")
      .limit(256)
      .execute();
    let watermark = Number(b.watermark_ms);
    if (candidates.length) {
      watermark = Math.max(watermark, ...candidates.map((r) => Number(r.issued_ms)));
      await change(tx, id).set({ watermark_ms: watermark }).execute();
      const stopped = candidates.filter((row) => row.disposition === "stopped");
      if (stopped.length)
        await tx
          .insertInto("stop_receipts")
          .values(stopped.map(({ tag }) => ({ ...key(id), tag })))
          .execute();
      await tx
        .deleteFrom("commands")
        .where("endpoint", "=", endpoint)
        .where("sandbox_id", "=", id)
        .where(
          "tag",
          "in",
          candidates.map((r) => r.tag),
        )
        .where("disposition", "!=", "pending")
        .execute();
    }
    return watermark;
  };
  const reservePolicy = async (tx: Db, b: Binding, id: string, policy: string) => {
    if (
      b.policy_writer &&
      !(b.policy_cleanup && b.cleanup_until_ms !== null && Number(b.cleanup_until_ms) <= Date.now())
    )
      throw new NetworkBusyError(
        "E2B network update is unconfirmed. Retry once the writer has settled.",
      );
    const ticket = randomUUID();
    const value = hash(policy);
    await change(tx, id)
      .set({ policy_ticket: ticket, policy_value: value, policy_writer: null })
      .execute();
    return { ticket, value, cleanup: b.policy_cleanup };
  };
  return {
    get,
    bind: (id: string, name: string) => reserve(id, name, "active"),
    reserveRetirement: (id: string) => reserve(id, "", "retiring"),
    async transition(id: string, from: string, to: string) {
      const row = await change(db(), id)
        .set({
          lifecycle: to,
          ...(to === "retired" ? { cold_through_ms: Date.now() + CLOCK_SKEW_MS } : {}),
        })
        .where("lifecycle", "=", from)
        .returning("lifecycle")
        .executeTakeFirst();
      if (!row) throw new DeviceRequestNotSentError("E2B device is restarting. Retry shortly.");
    },
    activate: (id: string, name: string) =>
      locked(
        id,
        async (tx, b) => {
          if (b.lifecycle === "active") {
            if (b.device_name !== name)
              throw new Error("E2B device name does not match the binding.");
            return;
          }
          if (b.lifecycle !== "retired") throw new Error("E2B cold stop is unconfirmed.");
          const through = Math.max(Date.now() + CLOCK_SKEW_MS, Number(b.cold_through_ms));
          await change(tx, id)
            .set({
              device_name: name,
              lifecycle: "active",
              cold_through_ms: through,
              watermark_ms: Math.max(through, Number(b.watermark_ms)),
            })
            .execute();
        },
        false,
      ),
    async remove(id: string) {
      await db()
        .deleteFrom("instances")
        .where("endpoint", "=", endpoint)
        .where("sandbox_id", "=", id)
        .execute();
    },
    // Every rule-bearing call reserves its order before VM I/O. A pending PUT cannot be
    // fenced by E2B, so later calls fail closed until the writer receives a definite reply.
    order: (id: string, value: string) => locked(id, (tx, b) => reservePolicy(tx, b, id, value)),
    checkOrder: (id: string, order: { ticket: string; value: string }, write: boolean) =>
      locked(id, async (tx, b) => {
        if (b.policy_writer || b.policy_cleanup)
          throw new NetworkBusyError("E2B network rules are still changing.");
        if (b.policy_ticket !== order.ticket && b.policy_value !== order.value)
          throw new DeviceRequestNotSentError("E2B network rules were superseded.");
        if (write) await change(tx, id).set({ policy_writer: order.ticket }).execute();
      }),
    // Either transition this writer from a successful PUT, or claim an owed
    // sweep on a fresh policy ticket. Neither path may displace an active owner.
    claimCleanup: (id: string, ticket: string, retry: boolean) =>
      locked(id, async (tx, b) => {
        const canClaim = retry
          ? b.policy_cleanup && !b.policy_writer && b.policy_ticket === ticket
          : !b.policy_cleanup && b.policy_writer === ticket;
        if (!canClaim) throw new DeviceRequestNotSentError("E2B network cleanup was superseded.");
        await change(tx, id)
          .set({
            policy_cleanup: true,
            policy_writer: ticket,
            cleanup_until_ms: cleanupDeadline(),
          })
          .execute();
      }),
    async settle(id: string, ticket: string, cleanupOwed = false) {
      const row = await change(db(), id)
        .set({ policy_writer: null, policy_cleanup: cleanupOwed, cleanup_until_ms: null })
        .where("policy_writer", "=", ticket)
        .returning("sandbox_id")
        .executeTakeFirst();
      if (!row) throw new DeviceRequestNotSentError("E2B network writer was superseded.");
    },
    admit: (id: string, req: ExecRequest, background: boolean, policy: string) =>
      locked(id, async (tx, b) => {
        const { tag } = req;
        const now = Date.now();
        const watermark = await prune(tx, id, b, now);
        const existing = await rows(tx, id).where("tag", "=", tag).executeTakeFirst();
        const digest = hash(JSON.stringify(req));
        const issued = deviceExecTagTime(tag);
        const owner = randomUUID();
        const lease = { launch_owner: owner, launch_until_ms: now + 60_000 };
        if (existing) {
          if (existing.disposition !== "admitted")
            throw new Error("This command tag has been stopped.");
          if (!background || !existing.background) throw new Error("This command tag already ran.");
          if (existing.launched_at) return { startedAt: String(existing.launched_at) };
          if (existing.request_hash !== digest)
            throw new Error("Background admission has different command details.");
          if (Number(existing.launch_until_ms) > now) return { waiting: true };
          await update(tx, id).set(lease).where("tag", "=", tag).execute();
        } else {
          if (issued === null || issued <= watermark)
            throw new DeviceRequestNotSentError(
              "This command tag is too old to start. Retry with a fresh command after the restart.",
            );
          if (req.background && req.background.retainUntilMs <= now)
            throw new Error("Background output retention has expired.");
          await tx
            .insertInto("commands")
            .values({
              ...key(id),
              org_id: b.org_id,
              device_name: b.device_name,
              tag,
              background,
              started_at: new Date(now).toISOString(),
              issued_ms: issued,
              request_hash: digest,
              disposition: "admitted",
              retain_until_ms: req.background?.retainUntilMs ?? 0,
              ...lease,
            })
            .execute();
        }
        return { owner, order: await reservePolicy(tx, b, id, policy) };
      }),
    async release(id: string, tag: string, owner: string) {
      await update(db(), id)
        .set({ launch_owner: null, launch_until_ms: null })
        .where("tag", "=", tag)
        .where("launch_owner", "=", owner)
        .execute();
    },
    async launched(id: string, tag: string, owner: string, startedAt: string) {
      const accepted = await update(db(), id)
        .set({ launched_at: startedAt, launch_owner: null, launch_until_ms: null })
        .where("tag", "=", tag)
        .where("launch_owner", "=", owner)
        .where("disposition", "=", "admitted")
        .returning("tag")
        .executeTakeFirst();
      if (!accepted) throw new Error("This command admission expired or was stopped.");
    },
    async finish(id: string, tag: string) {
      const row = await update(db(), id)
        .set({ finished: true })
        .where("tag", "=", tag)
        .returning("disposition")
        .executeTakeFirst();
      return row?.disposition === "pending" || row?.disposition === "stopped";
    },
    state: (id: string, tag: string) =>
      locked(id, async (tx, b) => {
        const row = await rows(tx, id).where("tag", "=", tag).executeTakeFirst();
        if (!row || (row.disposition === "stopped" && row.started_at === null))
          return (deviceExecTagTime(tag) ?? Infinity) <= Number(b.watermark_ms)
            ? "too_old"
            : "unknown";
        if (row.disposition === "stopped") return "stopped";
        return row.finished ? "finished" : row.launched_at ? "launched" : "pending";
      }),
    cancel: (id: string, tags: string[]) =>
      locked(id, async (tx, b) => {
        const prior = await rows(tx, id).where("tag", "in", tags).execute();
        const existing = new Set(prior.map((row) => row.tag));
        const pending = new Set(
          prior.filter((row) => row.disposition !== "stopped").map((row) => String(row.tag)),
        );
        const missing = tags.filter((tag) => !existing.has(tag));
        const receipts =
          missing.length && Number(b.watermark_ms) >= 0
            ? await tx
                .selectFrom("stop_receipts")
                .select("tag")
                .where("endpoint", "=", endpoint)
                .where("sandbox_id", "=", id)
                .where("tag", "in", missing)
                .execute()
            : [];
        const acknowledged = new Set(receipts.map((r) => r.tag));
        const unseen = missing.filter((tag) => !acknowledged.has(tag));
        if (unseen.length)
          await tx
            .insertInto("commands")
            .values(
              unseen.map((tag) => {
                const issued = deviceExecTagTime(tag);
                // A verified cold boundary proves earlier work ended. An eviction alone does not.
                const uncertain =
                  issued !== null &&
                  issued <= Number(b.watermark_ms) &&
                  issued > Number(b.cold_through_ms);
                if (uncertain) pending.add(tag);
                return {
                  ...key(id),
                  org_id: b.org_id,
                  device_name: b.device_name,
                  tag,
                  background: false,
                  started_at: null,
                  issued_ms: issued,
                  disposition: uncertain ? "pending" : "stopped",
                };
              }),
            )
            .execute();
        await update(tx, id)
          .set({ disposition: "pending" })
          .where("tag", "in", tags)
          .where("disposition", "=", "admitted")
          .execute();
        return pending;
      }),
    async pending(id: string) {
      return (await rows(db(), id).where("disposition", "=", "pending").limit(1000).execute()).map(
        (r) => String(r.tag),
      );
    },
    async complete(id: string, tags: string[]) {
      if (tags.length)
        await update(db(), id)
          .set({ disposition: "stopped" })
          .where("tag", "in", tags)
          .where("disposition", "=", "pending")
          .execute();
    },
  };
}

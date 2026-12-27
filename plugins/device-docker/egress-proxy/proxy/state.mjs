// Mutable per-process egress state: policy, connection registry, tag reports, fence, and apply chain.
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { deniedList, inDenied } from "./address.mjs";
import { defaultLog } from "./resolve.mjs";
import {
  allowDigest,
  hostAllowed,
  isFence,
  MODES,
  normalizeHost,
  parseAllowConfig,
  parsePrivateHosts,
  privateAdmits,
  rulesDigest,
  TAG_RE,
} from "./rules.mjs";
import {
  commitFenceFile,
  hasExitMarker,
  isTagStopped,
  loadPersistedFence,
  readExitRecord,
  readLaunchedFlag,
  readTagRecord,
  registerTagFile,
  rollbackTagFile,
  stageFenceFile,
  writeStopBarriers,
} from "./tag-store.mjs";

/** The most commands whose private-network reports a proxy keeps (the oldest goes first). */
const MAX_TAGS = 1024;
/** The most hosts each list of a command's report holds. */
const MAX_REPORT_HOSTS = 20;

function makePolicy(mode, hosts, deniedCidrs) {
  const lowerHosts = hosts.map((h) => h.toLowerCase());
  return Object.freeze({
    mode,
    allowHosts: Object.freeze(lowerHosts),
    deniedCidrs: Object.freeze([...deniedCidrs]),
    denied: deniedList(deniedCidrs),
    digest: allowDigest({ mode, hosts: lowerHosts, deniedCidrs }),
  });
}

function getTagRecord(tags, tag, create) {
  const had = tags.get(tag);
  if (had !== undefined) {
    tags.delete(tag);
    tags.set(tag, had);
    return had;
  }
  if (!create) return undefined;
  while (tags.size >= MAX_TAGS) tags.delete(tags.keys().next().value);
  const fresh = { hosts: [], asks: new Set(), access: new Set() };
  tags.set(tag, fresh);
  return fresh;
}

function revokeEntry(registry, entry) {
  entry.revoked = true;
  registry.delete(entry);
  // a reset drops what is still queued for sending (written under the old rules)
  for (const s of entry.sockets) {
    try {
      if (typeof s.resetAndDestroy === "function" && !s.destroyed && !s.connecting) {
        s.resetAndDestroy();
      } else {
        s.destroy();
      }
    } catch {
      s.destroy();
    }
  }
}

function retireTag(ctx, tag) {
  const record = getTagRecord(ctx.tags, tag, false);
  if (record) record.hosts = [];
  for (const entry of [...ctx.registry]) {
    if (entry.tag === tag) revokeEntry(ctx.registry, entry);
  }
}

function privateHostsOfTag(ctx, tag) {
  if (tag === null) return ctx.instanceHosts;
  const record = getTagRecord(ctx.tags, tag, false);
  if (record?.hosts.length && hasExitMarker(ctx.exitDir, tag)) retireTag(ctx, tag);
  return record?.hosts ?? [];
}

function policyCovers(ctx, entry, p) {
  // pinned test names are exempt from the address checks, as at admission
  // (the closed classes were checked at admission and do not change; the denied ranges can)
  if (entry.ip !== null && !entry.pinned && inDenied(entry.ip, p.denied)) return false;
  if (entry.private)
    return privateAdmits(privateHostsOfTag(ctx, entry.tag), entry.host, entry.port);
  return !(p.mode === "allowlist" && !hostAllowed(entry.host, p.allowHosts));
}

function checkFenceToken(ctx, token) {
  if (!isFence(token)) throw new Error("Invalid network fence.");
  if (token < ctx.fence) {
    throw Object.assign(new Error("Stale network fence."), { current: ctx.fence });
  }
}

function checkTicketOrder(ctx, token, ticket) {
  if (
    ticket?.token !== token ||
    ticket.epoch !== ctx.epoch ||
    !Number.isSafeInteger(ticket.sequence) ||
    ticket.sequence < 1 ||
    ticket.sequence > ctx.issued
  ) {
    throw new Error("Stale network policy ticket.");
  }
}

function validateApplyInputs(ctx, token, raw, privateHosts, tag, ticket) {
  checkFenceToken(ctx, token);
  const next = parseAllowConfig(raw);
  // without `privateHosts` the instance's hosts stay (a file call carries no private hosts
  // of its own to give); a command's tag without them has none
  const hosts = privateHosts === undefined ? undefined : parsePrivateHosts(privateHosts);
  if (tag !== null && (typeof tag !== "string" || !TAG_RE.test(tag))) {
    throw new Error("The command tag must be 1 to 64 lowercase letters, digits or hyphens.");
  }
  // Recovery reserves sequence 1 even when this proxy has already applied
  // later tickets. Only kernel rules decide whether a ticket is superseded.
  if (ticket !== undefined) checkTicketOrder(ctx, token, ticket);
  const overlap = token === ctx.fence && ticket !== undefined && ticket.sequence <= ctx.applied;
  const currentRules = { mode: ctx.policy.mode, hosts: ctx.policy.allowHosts };
  if (overlap) {
    // Commands carry their own private grants. File calls leave the
    // instance grants alone. Only an explicit instance update replaces them.
    const instanceUpdate = tag === null && hosts !== undefined;
    const nextDigest = rulesDigest(token, next, instanceUpdate ? hosts : []);
    const curDigest = rulesDigest(token, currentRules, instanceUpdate ? ctx.instanceHosts : []);
    if (nextDigest !== curDigest) throw new Error("Stale network policy ticket.");
  }
  return { next, hosts, overlap, currentRules };
}

function mergeRetainedDenied(policy, next, overlap, replay) {
  if (!overlap && !replay) return undefined;
  // Neither a late ticket nor a repeated launch may reopen an address.
  // A fresh publication can replace this union with its current denials.
  const current = new Set(next.deniedCidrs);
  const extra = policy.deniedCidrs.filter((cidr) => !current.has(cidr));
  if (extra.length === 0) return undefined;
  // Keep the reply below the provider's 128 KiB control limit.
  // On overflow close both families until a fresh publication.
  const retained =
    Buffer.byteLength(JSON.stringify(extra)) > 64 * 1024 ? ["0.0.0.0/0", "::/0"] : extra;
  next.deniedCidrs.push(...retained);
  return retained;
}

function formatPolicyChangeLog(next) {
  const publicDesc =
    next.mode === "open-public" ? "any public host" : next.hosts.join(", ") || "(no public host)";
  const deniedDesc = next.deniedCidrs.join(", ") || "(none)";
  return `egress network changed: ${publicDesc}; extra denied: ${deniedDesc}`;
}

function commitApply(
  ctx,
  { token, tag, next, hosts, ticket, previous, temp, binding, registered },
) {
  const digest = allowDigest(next);
  let replacement;
  try {
    replacement =
      digest === ctx.policy.digest
        ? ctx.policy
        : makePolicy(next.mode, next.hosts, next.deniedCidrs);
    if (temp) {
      commitFenceFile(ctx.tagsDir, ctx.fenceDir, ctx.fencePath, temp);
      ctx.persisted = token;
      ctx.advancingTag = binding;
    }
    ctx.fence = token;
  } catch (e) {
    if (registered?.created) rollbackTagFile(ctx.tagsDir, tag);
    throw e;
  }
  ctx.recoveryBaseline = false;
  if (tag === null) {
    ctx.instanceHosts = hosts ?? ctx.instanceHosts;
  } else if (registered.created) {
    getTagRecord(ctx.tags, tag, true).hosts = hosts ?? [];
  }
  ctx.applied = Math.max(previous, ticket?.sequence ?? ++ctx.issued);
  if (digest !== ctx.policy.digest) {
    ctx.policy = replacement;
    ctx.log(formatPolicyChangeLog(next));
  }
  for (const entry of [...ctx.registry]) {
    if (!policyCovers(ctx, entry, ctx.policy)) revokeEntry(ctx.registry, entry);
  }
  return digest;
}

function applyRules(ctx, token, raw, privateHosts, tag, ticket) {
  const { next, hosts, overlap, currentRules } = validateApplyInputs(
    ctx,
    token,
    raw,
    privateHosts,
    tag,
    ticket,
  );
  const previous = token === ctx.fence ? ctx.applied : 0;
  const binding = tag === null ? null : { token, tag, authority: rulesDigest(token, next, hosts) };
  const temp = stageFenceFile(ctx.fenceDir, ctx.fencePath, token, ctx.persisted, binding);
  const registered =
    binding &&
    registerTagFile({
      tagsDir: ctx.tagsDir,
      tag,
      token,
      fence: ctx.fence,
      advancingTag: ctx.advancingTag,
      authority: binding.authority,
      next,
      hosts,
    });
  const replay = registered?.created === false && token === ctx.fence;
  if (
    replay &&
    !ctx.recoveryBaseline &&
    !overlap &&
    rulesDigest(token, next) !== rulesDigest(token, currentRules)
  ) {
    throw new Error("Stale network policy on a repeated command.");
  }
  const retainedDeniedCidrs = mergeRetainedDenied(ctx.policy, next, overlap, replay);
  if (replay && ctx.recoveryBaseline) {
    // After restart, acknowledge the retained tag with all grants closed.
    ctx.policy = makePolicy("allowlist", [], next.deniedCidrs);
    ctx.applied = Math.max(ctx.applied, ticket?.sequence ?? ++ctx.issued);
    return {
      ...registered,
      closedReplay: true,
      digest: ctx.policy.digest,
      ...(retainedDeniedCidrs && { retainedDeniedCidrs }),
    };
  }
  const digest = commitApply(ctx, {
    token,
    tag,
    next,
    hosts,
    ticket,
    previous,
    temp,
    binding,
    registered,
  });
  return { digest, ...registered, ...(retainedDeniedCidrs && { retainedDeniedCidrs }) };
}

function recordTagHost(ctx, tag, host, field) {
  if (tag === null) return;
  const r = getTagRecord(ctx.tags, tag, true);
  if (r[field].size < MAX_REPORT_HOSTS) r[field].add(normalizeHost(host));
}

function buildStateContext(cfg) {
  // fail closed: without a mode nothing public is reachable until the first apply
  const mode = cfg.mode ?? "allowlist";
  if (cfg.fence !== undefined && !isFence(cfg.fence)) {
    throw new Error("The start fence must be a non-negative safe integer.");
  }
  if (!MODES.includes(mode)) throw new Error(`Unknown egress proxy mode ${JSON.stringify(mode)}.`);
  // Docker gives one proxy the device name. Only that process writes this volume.
  // Never restore policy from disk. A restarted proxy is closed even at an equal fence.
  const fenceDir = cfg.tagsDir && join(cfg.tagsDir, ".network-fence");
  const fencePath = fenceDir && join(fenceDir, "current");
  const loaded = loadPersistedFence(fenceDir, fencePath, cfg.fence ?? 0);
  const policy = makePolicy(
    mode,
    mode === "open-public" ? [] : (cfg.allowHosts ?? []),
    cfg.deniedCidrs ?? [],
  );
  const instanceHosts = parsePrivateHosts(cfg.privateHosts ?? []);
  // Recovery remembers admission, never the old public or private grants.
  const recoveryBaseline =
    loaded.persisted === loaded.fence &&
    policy.mode === "allowlist" &&
    policy.allowHosts.length === 0 &&
    instanceHosts.length === 0;
  return {
    tagsDir: cfg.tagsDir,
    exitDir: cfg.exitDir,
    fenceDir,
    fencePath,
    fence: loaded.fence,
    persisted: loaded.persisted,
    advancingTag: loaded.advancingTag,
    testHosts: cfg.testHosts ?? {},
    log: cfg.log ?? defaultLog,
    policy,
    instanceHosts,
    tags: new Map(),
    registry: new Set(),
    chain: Promise.resolve(),
    epoch: randomUUID(),
    // Recovery always uses the first slot, even when it reaches the proxy
    // after ordinary reservations. Only unchanged rules can reuse that slot.
    issued: 1,
    applied: 0,
    recoveryBaseline,
  };
}

/**
 * The proxy's mutable state, shared by the HTTP and SOCKS listeners and the control socket of one
 * process: the public network in force (`policy`, replaced as a whole, so a check sees the old or
 * the new, never a mix), the private hosts of the instance and of each command, and the registry
 * of admitted connections.
 * @param {{ mode?: "open-public" | "allowlist"; allowHosts?: string[]; deniedCidrs?: string[]; privateHosts?: string[]; fence?: number; testHosts?: Record<string, string>; tagsDir?: string; exitDir?: string; log?: (msg: string) => void }} cfg
 */
export function createEgressState(cfg = {}) {
  const ctx = buildStateContext(cfg);
  return {
    validate(token, ticket) {
      checkFenceToken(ctx, token);
      checkTicketOrder(ctx, token, ticket);
      if (token === ctx.fence && ticket.sequence <= ctx.applied) {
        throw new Error("Stale network policy ticket.");
      }
    },
    reserve(token, initial = false) {
      checkFenceToken(ctx, token);
      return { token, epoch: ctx.epoch, sequence: initial ? 1 : ++ctx.issued };
    },
    retire(tag) {
      retireTag(ctx, tag);
    },
    live(tag) {
      return readLaunchedFlag(ctx.exitDir, tag) && !hasExitMarker(ctx.exitDir, tag);
    },
    isStopped(tag) {
      return isTagStopped(ctx.tagsDir, tag);
    },
    // The same event loop admits starts and writes their stop barriers. The sandbox mounts
    // this volume read-only. Its supervisor holds the registration lock across launch.
    stop(tags) {
      return writeStopBarriers(ctx.tagsDir, tags, (tag) => retireTag(ctx, tag));
    },
    get policy() {
      return ctx.policy;
    },
    /** The current network high-water mark. */
    get fence() {
      return ctx.fence;
    },
    testHosts: ctx.testHosts,
    /** Admitted connections not yet closed (tests). */
    get connections() {
      return ctx.registry.size;
    },
    /** The private hosts the command `tag` (or, null, the instance) may reach. */
    privateHostsOf(tag) {
      return privateHostsOfTag(ctx, tag);
    },
    recordAsk(tag, host) {
      recordTagHost(ctx, tag, host, "asks");
    },
    recordAccess(tag, host) {
      recordTagHost(ctx, tag, host, "access");
    },
    report(tag) {
      const exit = readExitRecord(ctx.exitDir, tag);
      if (exit !== null) retireTag(ctx, tag);
      const r = getTagRecord(ctx.tags, tag, false);
      return {
        asks: [...(r?.asks ?? [])],
        privateAccess: [...(r?.access ?? [])],
        startedAt: readTagRecord(ctx.tagsDir, tag),
        exit,
        launched: readLaunchedFlag(ctx.exitDir, tag),
      };
    },
    admit(host, client, closed = client, from = {}) {
      const h = normalizeHost(host);
      const entry = {
        host: h,
        port: from.port,
        tag: from.tag ?? null,
        pinned: Object.hasOwn(ctx.testHosts, h),
        private: false,
        ip: null,
        revoked: false,
        sockets: new Set([client]),
      };
      ctx.registry.add(entry);
      closed.once("close", () => ctx.registry.delete(entry));
      return entry;
    },
    keep(entry, up) {
      entry.ip = up.remoteAddress ?? null;
      if (entry.revoked || !ctx.registry.has(entry) || !policyCovers(ctx, entry, ctx.policy)) {
        // the caller drops `up` and refuses; the client side stays to receive the refusal
        ctx.registry.delete(entry);
        return false;
      }
      entry.sockets.add(up);
      return true;
    },
    apply(token, raw, privateHosts = undefined, tag = null, ticket = undefined) {
      const run = ctx.chain.then(() => applyRules(ctx, token, raw, privateHosts, tag, ticket));
      ctx.chain = run.catch(() => undefined);
      return run;
    },
  };
}

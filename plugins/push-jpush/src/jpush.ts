import { createHash } from "node:crypto";
import {
  type BrokeredPushProvider,
  PUSH_TOKEN_PLACEHOLDER,
  PushError,
  type PushErrorKind,
  type PushMessage,
  type PushProvider,
  type PushResult,
} from "@capybara-hq/plugin-sdk";
import { JPUSH_API, JPushDeployment, type JPushDeploymentConfig } from "./config.js";

/**
 * JPush REST API v3 (https://docs.jiguang.cn/jpush/server/push/rest_api_v3_push, read
 * 2026-11-21). `POST /v3/push`, which the kernel's push broker sends with HTTP Basic
 * `appKey:masterSecret`; one registration id per request, so a request-level "no such target"
 * answer is about that one id. No retries here: the kernel's queue retries.
 */

// Grouping: JPush offers no thread / group field for Android or any vendor channel (only iOS
// `thread-id`, rest_api_v3_push read 2026-11-21), so `threadId` travels only in `extras`.

/** Opens the app's launcher activity; the app routes to `extras.path` itself. */
const HOME_INTENT = "intent:#Intent;action=android.intent.action.MAIN;end";

/**
 * The class of a JPush error code: `invalid` (1003 parameter value invalid: a dead registration id
 * only when JPush's message names the target, see `outcomeOf`), `dead` (1011 no matching target),
 * `auth` (1004 verification failed, 1008 bad app_key, 2003 app blocked, 2004 source IP not
 * allowed), `rate` (2002 API rate / HTTP 429, 1012 vendor quota or push limit, 2005 volume, 2008
 * broadcast), else undefined (2009 / 2010 content or VIP restrictions are transient).
 */
function classOf(code: number | undefined): "invalid" | "dead" | "auth" | "rate" | undefined {
  switch (code) {
    case 1003:
      return "invalid";
    case 1011:
      return "dead";
    case 1004:
    case 1008:
    case 2003:
    case 2004:
      return "auth";
    case 1012:
    case 2002:
    case 2005:
    case 2008:
      return "rate";
    default:
      return undefined;
  }
}

/** A 1003 message about the target (inspected only, never echoed). */
const NAMES_TARGET = /registration|audience/i;

/**
 * The vendor notification id for a collapse id: the same positive 31-bit integer for every resend
 * of one event, so Huawei, Honor, Xiaomi, OPPO and vivo replace the notification instead of
 * showing it twice (`third_party_channel.<vendor>.notify_id`). JPush itself documents no collapse
 * field for Android; the collapse id also travels in `extras.collapseId` for the app.
 */
export function notifyIdOf(collapseId: string): number {
  const n = createHash("sha256").update(collapseId).digest().readUInt32BE(0) & 0x7fffffff;
  return n === 0 ? 1 : n;
}

/** The vendor channel fields of the deployment config (all `pushBody` reads). */
export type JPushVendorConfig = Pick<JPushDeploymentConfig, "xiaomi" | "oppo" | "vivo" | "huawei">;

/** The `/v3/push` body for one registration id. */
export function pushBody(
  cfg: JPushVendorConfig,
  registrationId: string,
  m: PushMessage,
): Record<string, unknown> {
  const notifyId = notifyIdOf(m.collapseId);
  const template = { title: m.title, body: m.body };
  const xiaomi: Record<string, unknown> = { notify_id: notifyId };
  if (cfg.xiaomi?.channelId) xiaomi.channel_id = cfg.xiaomi.channelId;
  if (cfg.xiaomi?.templateId) {
    xiaomi.mi_template_id = cfg.xiaomi.templateId;
    xiaomi.mi_template_param = JSON.stringify(template);
  }
  const oppo: Record<string, unknown> = { notify_id: notifyId };
  if (cfg.oppo?.channelId) oppo.channel_id = cfg.oppo.channelId;
  if (cfg.oppo?.category) oppo.category = cfg.oppo.category;
  if (cfg.oppo?.notifyLevel !== undefined) oppo.notify_level = cfg.oppo.notifyLevel;
  const vivo: Record<string, unknown> = { notify_id: notifyId };
  if (cfg.vivo?.category) vivo.category = cfg.vivo.category;
  if (cfg.vivo?.templateId) {
    vivo.vivo_push_type = 4;
    vivo.vivo_template_id = cfg.vivo.templateId;
    vivo.vivo_template_param = template;
  }
  const huawei: Record<string, unknown> = { importance: "NORMAL", notify_id: notifyId };
  if (cfg.huawei?.category) huawei.category = cfg.huawei.category;
  return {
    platform: ["android"],
    audience: { registration_id: [registrationId] },
    notification: {
      android: {
        alert: m.body,
        title: m.title,
        intent: { url: HOME_INTENT },
        extras: {
          path: m.path,
          origin: m.origin,
          threadId: m.threadId,
          collapseId: m.collapseId,
        },
      },
    },
    options: {
      // 1 = system (service) message: highest priority, overrides the vendors' own fields
      classification: 1,
      third_party_channel: {
        huawei,
        honor: { importance: "NORMAL", notify_id: notifyId },
        xiaomi,
        oppo,
        vivo,
      },
    },
  };
}

/** The JPush error code and message of an answer body, when there is one. */
function errorOf(text: string): { code?: number; message: string } {
  try {
    const e = (JSON.parse(text) as { error?: { code?: unknown; message?: unknown } } | null)?.error;
    return {
      ...(typeof e?.code === "number" && { code: e.code }),
      message: typeof e?.message === "string" ? e.message : "",
    };
  } catch {
    return { message: "" };
  }
}
const errorCodeOf = (text: string) => errorOf(text).code;

/** Retry-After (seconds), else JPush's X-Rate-Limit-Reset (seconds to the window reset). */
function retryAfterMsOf(h: Headers): number | undefined {
  for (const name of ["retry-after", "x-rate-limit-reset"]) {
    const v = h.get(name);
    if (v !== null && /^\d+$/.test(v.trim())) return Number(v.trim()) * 1000;
  }
  return undefined;
}

type Outcome =
  | { status: "delivered" | "unregistered" }
  | { status: "failed"; kind: PushErrorKind; message: string; retryAfterMs?: number };

const failed = (kind: PushErrorKind, message: string, retryAfterMs?: number): Outcome => ({
  status: "failed",
  kind,
  message,
  ...(retryAfterMs !== undefined && { retryAfterMs }),
});

/** An outcome plus whether it concerns the whole app key (the rest of the call is skipped). */
type Mapped = { outcome: Outcome; appWide: boolean };

/**
 * Maps one JPush answer (never quoting JPush's message text, which may name the target). 1003
 * also answers a refused parameter, which may be a deployer's vendor field: it is a dead id only
 * when JPush's message names the registration id or the audience, else transient, so a bad vendor
 * field never deletes registrations. App-wide: auth and the API rate limit (2002 / a bare 429);
 * a vendor quota (1012) concerns one vendor, so the other registrations are still tried.
 */
export function outcomeOf(status: number, headers: Headers, text: string): Mapped {
  const { code, message } = errorOf(text);
  const one = (outcome: Outcome, appWide = false): Mapped => ({ outcome, appWide });
  if (status >= 200 && status < 300 && code === undefined) return one({ status: "delivered" });
  const what = code === undefined ? `HTTP ${status}` : `code ${code}, HTTP ${status}`;
  const cls = classOf(code);
  if (cls === "dead") return one({ status: "unregistered" });
  if (cls === "invalid") {
    return NAMES_TARGET.test(message)
      ? one({ status: "unregistered" })
      : one(
          failed(
            "transient",
            `a JPush parameter was refused (${what}); check the vendor channel fields in the deployment config`,
          ),
        );
  }
  if (cls === "auth" || (code === undefined && (status === 401 || status === 403))) {
    return one(failed("auth", `JPush rejected the app key or master secret (${what})`), true);
  }
  if (cls === "rate" || (code === undefined && status === 429)) {
    const appWide = code === 2002 || (code === undefined && status === 429);
    return one(
      failed("rate_limited", `JPush limited the push (${what})`, retryAfterMsOf(headers)),
      appWide,
    );
  }
  return one(failed("transient", `JPush could not take the push (${what})`));
}

const VendorConfig = JPushDeployment.pick({ xiaomi: true, oppo: true, vivo: true, huawei: true });

/** The vendor fields from the kernel's projection, whose public leaves are keyed by dotted path. */
function vendorConfig(publicConfig: Readonly<Record<string, unknown>>): JPushVendorConfig {
  const nested: Record<string, Record<string, unknown>> = {};
  for (const [path, value] of Object.entries(publicConfig)) {
    const [vendor, field, ...rest] = path.split(".");
    if (vendor === undefined || field === undefined || rest.length > 0) continue;
    if (!["xiaomi", "oppo", "vivo", "huawei"].includes(vendor)) continue;
    nested[vendor] ??= {};
    nested[vendor][field] = value;
  }
  const parsed = VendorConfig.safeParse(nested);
  if (!parsed.success) {
    throw new PushError(
      "push-jpush: the vendor channel fields of the deployment config are invalid",
      {
        kind: "auth",
      },
    );
  }
  return parsed.data;
}

/**
 * The brokered provider. It never sees the master secret or a registration id: `template` returns
 * the `/v3/push` body for the reviewed endpoint `push` with the token placeholder at
 * `/audience/registration_id/0`, and the kernel adds HTTP Basic `appKey:masterSecret`, places the
 * id and sends. `classify` maps the sanitized answer (each delivery is its own job, so an app-wide
 * answer stops nothing here).
 */
export function createJPushBrokered(): BrokeredPushProvider {
  return {
    apps: ({ publicConfig }) => publicApplicationIds(publicConfig),
    async template({ message, config }) {
      return {
        endpointId: "push",
        origin: JPUSH_API,
        method: "POST",
        path: "/v3/push",
        body: pushBody(vendorConfig(config.publicConfig), PUSH_TOKEN_PLACEHOLDER, message),
      };
    },
    classify: ({ registration, response }) =>
      ({
        registrationId: registration.id,
        ...outcomeOf(
          response.status,
          new Headers(response.headers.map(([name, value]) => [name, value])),
          response.body,
        ).outcome,
      }) as PushResult,
  };
}

/** Why `send` refuses: delivery goes only through the kernel's push broker. */
export const BROKER_ONLY =
  "push-jpush delivers only through the kernel's push broker; upgrade the platform to a version that brokers push delivery for extensions running in process";

/** The public application ids of a deployment config; never fails on a missing or partial config. */
export function publicApplicationIds(config: unknown): readonly string[] {
  const ids =
    config !== null && typeof config === "object"
      ? (config as Record<string, unknown>).applicationIds
      : undefined;
  return Array.isArray(ids) ? ids.filter((id): id is string => typeof id === "string") : [];
}

/**
 * The `push-provider@1` provider for JPush. Delivery is brokered only (`brokered`): the kernel adds
 * HTTP Basic `appKey:masterSecret`, places the registration id and sends, so this extension never
 * reads the master secret. `apps()` reads the public application ids. `send` is the SDK's required
 * trusted path and refuses: a kernel that calls it does not broker push for this revision (a plain
 * error, so the kernel retries the job rather than failing it).
 */
export function createJPushProvider(config: unknown): PushProvider {
  const apps = Object.freeze([...publicApplicationIds(config)]);
  return {
    apps: () => apps,
    brokered: createJPushBrokered(),
    async send() {
      throw new Error(BROKER_ONLY);
    },
  };
}

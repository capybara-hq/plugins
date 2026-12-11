import {
  type BrokeredPushProvider,
  PUSH_LIMITS,
  PUSH_TOKEN_PLACEHOLDER,
  PushError,
  type PushErrorKind,
  type PushMessage,
  type PushProvider,
  type PushResult,
} from "@capybara-hq/plugin-sdk";
import { z } from "zod";
import { ApnsEnvironment } from "./config.js";

/** Apple's APNs hosts (HTTP/2 over TLS). */
export const APPLE_ORIGINS: Readonly<Record<ApnsEnvironment, string>> = Object.freeze({
  production: "https://api.push.apple.com",
  sandbox: "https://api.sandbox.push.apple.com",
});

/** A notification's lifetime at APNs when the device is offline. */
const EXPIRATION_SECONDS = 86_400;

/** The answer of one APNs request. */
export interface ApnsAnswer {
  status: number;
  /** The `reason` of the JSON body, when there is one. */
  reason: string | undefined;
  /** The `retry-after` header, when there is one. */
  retryAfter: string | undefined;
}

type ResultBody =
  | { status: "delivered" }
  | { status: "unregistered" }
  | { status: "failed"; kind: PushErrorKind; message: string; retryAfterMs?: number };

/** An APNs reason code as it may appear in a message (anything else is replaced). */
const reasonCode = (reason: string | undefined) =>
  reason !== undefined && /^[A-Za-z]{1,64}$/.test(reason) ? reason : undefined;

const failed = (kind: PushErrorKind, message: string, retryAfterMs?: number): ResultBody => ({
  status: "failed",
  kind,
  message,
  ...(retryAfterMs !== undefined && { retryAfterMs }),
});

/**
 * Maps an APNs answer to a result. The message names the status and the reason code only. The
 * kernel owns the provider token cache, so an `ExpiredProviderToken` is transient here.
 */
export function mapApnsAnswer(a: ApnsAnswer): ResultBody {
  const code = reasonCode(a.reason);
  const message = `push-apns: APNs answered ${a.status}${code === undefined ? "" : ` ${code}`}`;
  if (a.status === 200) return { status: "delivered" };
  if (
    a.status === 410 ||
    (a.status === 400 && (code === "BadDeviceToken" || code === "Unregistered"))
  ) {
    return { status: "unregistered" };
  }
  if (a.status === 403 && code === "ExpiredProviderToken") {
    // the kernel re-signs; a token signed seconds ago that APNs calls expired means the platform's
    // clock is off, and every re-sign then fails the same way, so the message says where to look
    const hint = `${message}: the provider token is re-signed; if this repeats, check the server clock (NTP)`;
    return failed("transient", hint);
  }
  if (a.status === 403) return failed("auth", message);
  if (
    a.status === 400 &&
    (code === "DeviceTokenNotForTopic" ||
      code === "TopicDisallowed" ||
      code === "BadTopic" ||
      code === "MissingTopic")
  ) {
    return failed("auth", message);
  }
  if (a.status === 429) {
    const seconds = a.retryAfter !== undefined ? Number(a.retryAfter) : Number.NaN;
    const retryAfterMs =
      Number.isFinite(seconds) && seconds > 0 ? Math.min(seconds, 3600) * 1000 : undefined;
    return failed("rate_limited", message, retryAfterMs);
  }
  return failed("transient", message);
}

/**
 * The notification headers of one request, in order, without credentials: the kernel adds the
 * provider token and `content-type`.
 */
export function apnsNotificationHeaders(opts: {
  bundleId: string;
  collapseId: string;
  nowMs: number;
}): [string, string][] {
  const headers: [string, string][] = [
    ["apns-topic", opts.bundleId],
    ["apns-push-type", "alert"],
    ["apns-priority", "10"],
    ["apns-expiration", String(Math.floor(opts.nowMs / 1000) + EXPIRATION_SECONDS)],
  ];
  // APNs refuses a collapse id over 64 bytes (BadCollapseId); the kernel's ids are shorter.
  if (
    opts.collapseId.length > 0 &&
    Buffer.byteLength(opts.collapseId) <= PUSH_LIMITS.collapseIdChars
  ) {
    headers.push(["apns-collapse-id", opts.collapseId]);
  }
  return headers;
}

/** The JSON payload of one notification. */
export function apnsPayload(m: PushMessage): string {
  return JSON.stringify({
    aps: {
      alert: { title: m.title, body: m.body },
      "thread-id": m.threadId,
      sound: "default",
      ...(m.badge !== undefined && { badge: m.badge }),
    },
    path: m.path,
    origin: m.origin,
  });
}

/** The `reason` of an APNs JSON answer body, when there is one. */
function answerReason(body: string): string | undefined {
  try {
    const parsed = JSON.parse(body) as { reason?: unknown } | null;
    return typeof parsed?.reason === "string" ? parsed.reason : undefined;
  } catch {
    // no JSON body (200 has none; a redacted body is not JSON)
    return undefined;
  }
}

/** The bundles of the reviewed public config (`bundles`), as the kernel projects it. */
const PublicBundles = z.array(
  z.object({
    bundleId: z.string().min(1).max(PUSH_LIMITS.appIdChars),
    environment: ApnsEnvironment,
  }),
);

/** Bundle id → environment; the first entry of a bundle wins. */
function environments(publicConfig: Readonly<Record<string, unknown>>) {
  const parsed = PublicBundles.safeParse(publicConfig.bundles);
  const envOf = new Map<string, ApnsEnvironment>();
  for (const b of parsed.success ? parsed.data : []) {
    if (!envOf.has(b.bundleId)) envOf.set(b.bundleId, b.environment);
  }
  return envOf;
}

/**
 * The brokered provider of an isolated revision. It never sees the signing key or a device token:
 * `template` names the reviewed endpoint of the bundle's environment (`permissions.pushDelivery`
 * ids `production` / `sandbox`) with the token placeholder in the path, and the kernel signs the
 * provider token, places the token and sends. `classify` maps the sanitized answer
 ({@link mapApnsAnswer}).
 */
export function createApnsBrokered(opts: { now?: () => number } = {}): BrokeredPushProvider {
  const now = opts.now ?? Date.now;
  return {
    apps: ({ publicConfig }) => [...environments(publicConfig).keys()],
    async template({ registration, message, config }) {
      const env = environments(config.publicConfig).get(registration.appId);
      if (env === undefined) {
        throw new PushError(
          `push-apns: no bundle in the deployment config covers the app id ${registration.appId}`,
          { kind: "auth" },
        );
      }
      return {
        endpointId: env,
        origin: APPLE_ORIGINS[env],
        method: "POST",
        path: `/3/device/${PUSH_TOKEN_PLACEHOLDER}`,
        headers: apnsNotificationHeaders({
          bundleId: registration.appId,
          collapseId: message.collapseId,
          nowMs: now(),
        }),
        body: JSON.parse(apnsPayload(message)),
      };
    },
    classify({ registration, response }) {
      const retryAfter = response.headers.find(
        ([name]) => name.toLowerCase() === "retry-after",
      )?.[1];
      const result = mapApnsAnswer({
        status: response.status,
        reason: answerReason(response.body),
        retryAfter,
      });
      return { registrationId: registration.id, ...result } as PushResult;
    },
  };
}

/** Why `send` refuses: delivery goes only through the kernel's push broker. */
export const BROKER_ONLY =
  "push-apns delivers only through the kernel's push broker; upgrade the platform to a version that brokers push delivery for extensions running in process";

/**
 * The `push-provider@1` provider. Delivery is brokered only (`brokered`): the kernel signs the
 * provider token from the reviewed `.p8` key, places the device token and sends, so this extension
 * never reads the signing key. `apps()` reads the public `bundles` of the deployment config. `send`
 * is the SDK's required trusted path and refuses: a kernel that calls it does not broker push for
 * this revision (a plain error, so the kernel retries the job rather than failing it).
 */
export function createApnsProvider(opts: { config: unknown; now?: () => number }): PushProvider {
  const apps: readonly string[] = Object.freeze([
    ...environments((opts.config ?? {}) as Readonly<Record<string, unknown>>).keys(),
  ]);
  return {
    apps: () => apps,
    brokered: createApnsBrokered(opts.now === undefined ? {} : { now: opts.now }),
    async send() {
      throw new Error(BROKER_ONLY);
    },
  };
}

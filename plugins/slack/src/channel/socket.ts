import type { Channel, ChannelBroker, InboundEvent } from "@capybara-hq/plugin-sdk";
import { toSlackCommand } from "./commands.js";
import { toSlackEvent } from "./inbound.js";
import { rememberBotUser } from "./profiles.js";
import { type SlackRuntime, SOCKET_MODE_NEEDS_APP_TOKEN } from "./schema.js";
import { authority, createSlackWebClient, describeSlackError } from "./web-api.js";

/**
 * A connection lasting less than this is considered short-lived; hitting the consecutive limit
 * ends the loop (throwing so the kernel records last_error and backs off).
 */
const SHORT_LIVED_MS = 10_000;
const MAX_SHORT_LIVED = 5;
const MAX_RECONNECT_DELAY_MS = 30_000;

interface SocketEnvelope {
  ack: (response?: Record<string, unknown>) => Promise<void>;
  type: string;
  body: unknown;
}

type ParsedSocketFrame =
  | { kind: "disconnect"; reason: string | undefined }
  | { kind: "envelope"; id: string; type: string; body: unknown };

/** Abortable delay used only inside the active connection loop, stopping with `signal`. */
function pause(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise<void>((resolve) => {
    const s = AbortSignal.any([signal, AbortSignal.timeout(ms)]);
    if (s.aborted) resolve();
    else s.addEventListener("abort", () => resolve(), { once: true });
  });
}

function parseSocketFrame(raw: unknown): ParsedSocketFrame | null {
  if (typeof raw !== "string") return null;
  let frame: Record<string, unknown>;
  try {
    frame = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!frame || typeof frame.type !== "string") return null;
  if (frame.type === "disconnect") {
    return {
      kind: "disconnect",
      reason: typeof frame.reason === "string" ? frame.reason : undefined,
    };
  }
  const id = frame.envelope_id;
  if (typeof id !== "string" || !id) return null;
  return { kind: "envelope", id, type: frame.type, body: frame.payload };
}

async function resolveSocketBotUserId(
  runtime: SlackRuntime,
  broker: ChannelBroker,
  signal: AbortSignal,
): Promise<string | undefined> {
  try {
    const r = (await createSlackWebClient(broker, signal, runtime.timeoutMs).apiCall(
      "auth.test",
    )) as { user_id?: string };
    if (!r.user_id) throw new Error("no bot user");
    return r.user_id;
  } catch (e) {
    if (signal.aborted) return undefined;
    throw describeSlackError(e, "auth.test");
  }
}

async function handleSocketEnvelope(
  runtime: SlackRuntime,
  broker: ChannelBroker,
  connectionId: string,
  botUserId: string,
  onEvent: Parameters<Channel["connect"]>[0]["onEvent"],
  signal: AbortSignal,
  { ack, type, body }: SocketEnvelope,
): Promise<void> {
  let event: InboundEvent | null = null;
  let response: Record<string, unknown> | undefined;
  try {
    if (type === "events_api" || type === "interactive") {
      event = await toSlackEvent(runtime, broker, botUserId, { type, body }, signal);
    } else if (type === "slash_commands") {
      ({ event, response } = await toSlackCommand(runtime, broker, connectionId, body, signal));
    }
  } catch (e) {
    runtime.log.warn("slack: could not read an event; acknowledging and skipping it", {
      connectionId,
      type,
      error: e instanceof Error ? e.message : String(e),
    });
  }
  if (event) {
    try {
      await onEvent(event);
    } catch (e) {
      runtime.log.warn("slack: event not accepted; leaving it unacknowledged so Slack redelivers", {
        connectionId,
        error: e instanceof Error ? e.message : String(e),
      });
      return;
    }
  }
  await ack(response).catch((e: unknown) => {
    runtime.log.warn("slack: acknowledging an event failed; Slack will redeliver it", {
      connectionId,
      error: e instanceof Error ? e.message : String(e),
    });
  });
}

async function readSocketSession(
  opened: Awaited<ReturnType<ChannelBroker["openSocket"]>>,
  signal: AbortSignal,
  onEnvelope: (envelope: SocketEnvelope) => Promise<void>,
): Promise<string | undefined> {
  const { socket } = opened;
  let disconnectReason: string | undefined;
  try {
    if (opened.platform !== "slack") throw new Error("Unexpected socket provider");
    if (signal.aborted) return undefined;
    for await (const raw of socket) {
      if (signal.aborted) return undefined;
      const frame = parseSocketFrame(raw);
      if (!frame) continue;
      if (frame.kind === "disconnect") {
        disconnectReason = frame.reason;
        break;
      }
      const { id, type, body } = frame;
      await onEnvelope({
        type,
        body,
        async ack(payload = {}) {
          if (!signal.aborted) socket.send(JSON.stringify({ envelope_id: id, payload }));
        },
      });
    }
  } finally {
    socket.close();
  }
  return disconnectReason;
}

/**
 * Reconnect immediately after a healthy session; for short-lived sessions apply exponential
 * backoff `base * 2^(n-1)` capped at `MAX_RECONNECT_DELAY_MS`, jittered by 0.5–1.0.
 */
function nextReconnectDelay(shortLived: number, reconnectBaseMs: number): number {
  if (shortLived === 0) return 0;
  return (
    Math.min(MAX_RECONNECT_DELAY_MS, reconnectBaseMs * 2 ** (shortLived - 1)) *
    (0.5 + Math.random() / 2)
  );
}

export async function connectSlackSocket(
  runtime: SlackRuntime,
  { connectionId, broker, onEvent, signal }: Parameters<Channel["connect"]>[0],
): Promise<void> {
  const c = authority(broker);
  // A plain Error: the supervisor records it as last_error and backs off
  if (!c.credentialPresent.appToken) throw new Error(SOCKET_MODE_NEEDS_APP_TOKEN);
  const botUserId = await resolveSocketBotUserId(runtime, c, signal);
  if (botUserId === undefined) return;
  await rememberBotUser(runtime, connectionId, c, botUserId);

  const onEnvelope = (envelope: SocketEnvelope) =>
    handleSocketEnvelope(runtime, c, connectionId, botUserId, onEvent, signal, envelope);

  let shortLived = 0;
  while (!signal.aborted) {
    const startedAt = Date.now();
    const opened = await c.openSocket(signal).catch((e) => {
      if (signal.aborted) return;
      throw describeSlackError(e, "Socket Mode connection");
    });
    if (!opened) return;
    const disconnectReason = await readSocketSession(opened, signal, onEnvelope);
    if (signal.aborted) return;
    if (disconnectReason === "link_disabled") {
      throw new Error(
        "Slack closed the Socket Mode connection: link_disabled (Socket Mode is off)",
      );
    }
    shortLived = Date.now() - startedAt < SHORT_LIVED_MS ? shortLived + 1 : 0;
    if (shortLived >= MAX_SHORT_LIVED) {
      throw new Error(
        `Slack Socket Mode connection keeps closing (${shortLived} times within ` +
          `${SHORT_LIVED_MS / 1000}s each${disconnectReason ? `, last reason ${disconnectReason}` : ""})`,
      );
    }
    runtime.log.info("slack: Socket Mode connection closed; reconnecting", {
      connectionId,
      reason: disconnectReason ?? "closed",
    });
    const delay = nextReconnectDelay(shortLived, runtime.reconnectBaseMs);
    if (delay > 0) await pause(Math.round(delay), signal);
  }
}

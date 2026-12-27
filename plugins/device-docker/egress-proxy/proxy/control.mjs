// Control Unix socket server, client request helper, and `control` CLI subcommand.
import { connect, createServer as createNetServer } from "node:net";
import { TAG_RE } from "./rules.mjs";

export const DEFAULT_CONTROL_SOCKET = "/run/egress/control.sock";

/** The longest control request line. */
const CONTROL_MAX_BYTES = 1024 * 1024;
/** A control exchange must finish within this time. */
const CONTROL_DEADLINE_MS = 30_000;

function handleReserve(state, req, reply) {
  try {
    if (req.ticket !== undefined) {
      state.validate(req.token, req.ticket);
      reply({ ok: true, validated: true });
    } else {
      reply({ ok: true, ticket: state.reserve(req.token, req.initial) });
    }
  } catch (e) {
    reply({ ok: false, error: e.message, current: e.current });
  }
}

function handleStatus(state, reply) {
  const p = state.policy;
  reply({
    ok: true,
    mode: p.mode,
    hosts: [...p.allowHosts],
    digest: p.digest,
    fence: state.fence,
    connections: state.connections,
  });
}

function handleReport(state, req, reply) {
  if (typeof req.tag !== "string" || !TAG_RE.test(req.tag)) {
    reply({ ok: false, error: "The report request carries no valid tag." });
    return;
  }
  reply({
    ok: true,
    ...state.report(req.tag),
    ...(state.isStopped(req.tag) && { stopped: true }),
  });
}

function handleStop(state, req, reply) {
  try {
    const live =
      Array.isArray(req.tags) && req.tags.length <= 1000
        ? req.tags.filter(
            (t) => typeof t === "string" && TAG_RE.test(t) && !state.isStopped(t) && state.live(t),
          )
        : [];
    reply({ ok: true, stopped: state.stop(req.tags), ...(live.length && { live }) });
  } catch (e) {
    reply({ ok: false, error: String(e?.message ?? e) });
  }
}

async function handleApply(state, req, reply) {
  try {
    reply({
      ok: true,
      ...(await state.apply(req.token, req.config, req.privateHosts, req.tag ?? null, req.ticket)),
    });
  } catch (e) {
    reply({ ok: false, error: String(e?.message ?? e), current: e?.current });
  }
}

async function dispatchControlLine(state, line, reply) {
  let req;
  try {
    req = JSON.parse(line);
  } catch {
    reply({ ok: false, error: "The control request is not JSON." });
    return;
  }
  switch (req?.op) {
    case "reserve":
      handleReserve(state, req, reply);
      return;
    case "status":
      handleStatus(state, reply);
      return;
    case "report":
      handleReport(state, req, reply);
      return;
    case "stop":
      handleStop(state, req, reply);
      return;
    case "apply":
      await handleApply(state, req, reply);
      return;
    default:
      reply({ ok: false, error: "Unknown control operation." });
  }
}

function attachControlSocket(state, sock) {
  let buf = "";
  let done = false;
  const deadline = AbortSignal.timeout(CONTROL_DEADLINE_MS);
  const onDeadline = () => sock.destroy();
  deadline.addEventListener("abort", onDeadline, { once: true });
  sock.once("close", () => deadline.removeEventListener("abort", onDeadline));
  sock.on("error", () => sock.destroy());
  sock.setEncoding("utf8");
  const reply = (body) => sock.end(`${JSON.stringify(body)}\n`);
  sock.on("data", (chunk) => {
    if (done) return;
    buf += chunk;
    const nl = buf.indexOf("\n");
    if (nl >= 0) {
      done = true;
      void dispatchControlLine(state, buf.slice(0, nl), reply);
    } else if (buf.length > CONTROL_MAX_BYTES) {
      done = true;
      reply({ ok: false, error: "The control request is too long." });
    }
  });
}

/**
 * The control listener (not listening): one JSON request line per connection,
 * `{"op":"apply","token":N,"ticket":{...},"config":{...},"privateHosts":[...],"tag":T}`, `{"op":"status"}` or
 * `{"op":"report","tag":T}`, answered with one JSON line `{"ok":true,"digest":...}` (status adds
 * `mode`, `hosts` and `fence`; report answers `{"ok":true,"asks":[...],"privateAccess":[...]}`) or
 * `{"ok":false,"error":...}`.
 * @param {ReturnType<import("./state.mjs").createEgressState>} state
 */
export function createControlServer(state) {
  return createNetServer((sock) => attachControlSocket(state, sock));
}

/**
 * Sends one control request to the socket at `path` and resolves with the parsed reply.
 * @param {string} path
 * @param {unknown} request
 */
export function controlRequest(path, request) {
  return new Promise((resolve, reject) => {
    const s = connect(path);
    let buf = "";
    const deadline = AbortSignal.timeout(CONTROL_DEADLINE_MS);
    const onDeadline = () => s.destroy(new Error("The egress proxy control request timed out."));
    deadline.addEventListener("abort", onDeadline, { once: true });
    s.setEncoding("utf8");
    s.on("data", (c) => {
      buf += c;
    });
    s.on("error", (e) => {
      deadline.removeEventListener("abort", onDeadline);
      reject(e);
    });
    s.on("end", () => {
      deadline.removeEventListener("abort", onDeadline);
      try {
        resolve(JSON.parse(buf));
      } catch {
        reject(new Error("The egress proxy sent no valid control reply."));
      }
    });
    s.write(`${JSON.stringify(request)}\n`);
  });
}

/** Reads one line from a stream (at most CONTROL_MAX_BYTES). */
function readLine(stream) {
  return new Promise((resolve, reject) => {
    let buf = "";
    stream.setEncoding("utf8");
    const onData = (c) => {
      buf += c;
      const nl = buf.indexOf("\n");
      if (nl >= 0 || buf.length > CONTROL_MAX_BYTES) {
        stream.off("data", onData);
        stream.pause();
        if (nl < 0) reject(new Error("The control input is too long."));
        else resolve(buf.slice(0, nl));
      }
    };
    stream.on("data", onData);
    stream.once("end", () => resolve(buf));
    stream.once("error", reject);
  });
}

// capybara:allow-module-state read-only constant table (egress proxy container, not the kernel)
const CONTROL_OPS = new Set(["reserve", "apply", "status", "report", "stop"]);

/**
 * The control client (`node proxy.mjs control apply|status|report`): `apply` reads
 * `{ config, privateHosts, tag }`, `report` `{ tag }` as one JSON line on stdin. Prints the reply as
 * one JSON line; exit code 0 only when the proxy answered ok.
 * @param {string[]} args
 * @param {Record<string, string | undefined>} env
 */
export async function controlMain(args, env) {
  const path = env.CONTROL_SOCKET || DEFAULT_CONTROL_SOCKET;
  const op = args[0];
  try {
    if (!CONTROL_OPS.has(op)) throw new Error("usage: control apply|status|report");
    const request = op === "status" ? { op } : { op, ...JSON.parse(await readLine(process.stdin)) };
    const reply = await controlRequest(path, request);
    process.stdout.write(`${JSON.stringify(reply)}\n`);
    process.exitCode = reply?.ok === true ? 0 : 1;
  } catch (e) {
    process.stderr.write(`egress control failed: ${e?.message ?? e}\n`);
    process.exitCode = 1;
  }
  process.stdin.destroy();
}

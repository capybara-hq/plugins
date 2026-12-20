import { execFile, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { TEST_LABEL } from "./docker-env.js";

/**
 * The client side of the image contract v2 (core spec 2026-12-19 docker production transport §2.4)
 * as the tests drive it: the request frame, the framed stdout, the agent tree digest and the test
 * containers. The kernel's own client lives in core; this one exists to test the image.
 */

const run = promisify(execFile);

/** The agent's sources in the build context, installed at /opt/cap by image/Dockerfile. */
export const AGENT_SOURCE_DIR = fileURLToPath(new URL("../image/cap/", import.meta.url));

/** The largest request frame body the agent reads (8 MiB + 64 KiB). */
export const FRAME_MAX = 8 * 1024 * 1024 + 64 * 1024;

/** The frame version every request carries as `v`. */
export const FRAME_V = 2;

/** The contract version `version` answers. */
export const CONTRACT = 2;

/** The files installed executable (0755); every other file is 0644 and every directory 0755. */
const EXECUTABLES = new Set(["supervisor", "init"]);

/** JSON with every object's keys sorted and no whitespace: the canonical form the agent requires. */
export function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  if (v !== null && typeof v === "object") {
    const o = v as Record<string, unknown>;
    return `{${Object.keys(o)
      .filter((k) => o[k] !== undefined)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonical(o[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(v);
}

/** One request frame: a 4-byte big-endian length, then the body. */
export function frameOf(body: Buffer | string): Buffer {
  const b = typeof body === "string" ? Buffer.from(body, "utf8") : body;
  const head = Buffer.alloc(4);
  head.writeUInt32BE(b.length);
  return Buffer.concat([head, b]);
}

export interface OutFrame {
  t: "out" | "err" | "result";
  [k: string]: unknown;
}

/** Splits framed stdout; throws on a partial frame or a body that is not a JSON object. */
export function parseFrames(buf: Buffer): OutFrame[] {
  const frames: OutFrame[] = [];
  let i = 0;
  while (i < buf.length) {
    if (i + 4 > buf.length) throw new Error("partial frame header");
    const n = buf.readUInt32BE(i);
    if (i + 4 + n > buf.length) throw new Error("partial frame body");
    const body = buf.subarray(i + 4, i + 4 + n).toString("utf8");
    const f = JSON.parse(body) as OutFrame;
    if (canonical(f) !== body) throw new Error("output frame is not canonical JSON");
    frames.push(f);
    i += 4 + n;
  }
  return frames;
}

/**
 * The sha256 of an agent tree as the agent computes it (`treeSha256`): every entry in byte order
 * of its path relative to the root ("." for the root), a directory as `d <mode> <path>\0` and a
 * file as `f <mode> <sha256 of the bytes> <path>\0`, the mode as four octal digits.
 */
export async function agentTreeDigest(dir = AGENT_SOURCE_DIR): Promise<string> {
  const entries: { rel: string; line: Buffer }[] = [{ rel: ".", line: Buffer.from("d 0755 .\0") }];
  for (const e of await readdir(dir, { recursive: true, withFileTypes: true })) {
    const full = join(e.parentPath, e.name);
    const rel = relative(dir, full);
    if (e.isDirectory()) entries.push({ rel, line: Buffer.from(`d 0755 ${rel}\0`) });
    else if (e.isFile()) {
      const sum = createHash("sha256")
        .update(await readFile(full))
        .digest("hex");
      const mode = EXECUTABLES.has(rel) ? "0755" : "0644";
      entries.push({ rel, line: Buffer.from(`f ${mode} ${sum} ${rel}\0`) });
    } else throw new Error(`unexpected entry in the agent sources: ${rel}`);
  }
  entries.sort((a, b) => Buffer.compare(Buffer.from(a.rel), Buffer.from(b.rel)));
  const h = createHash("sha256");
  for (const e of entries) h.update(e.line);
  return h.digest("hex");
}

export interface AgentReply {
  frames: OutFrame[];
  result: OutFrame;
  exitCode: number | null;
  stderr: string;
}

/** `{ ok: false, error: { code } }`'s code, or undefined for a success. */
export const codeOf = (r: AgentReply) =>
  r.result.ok === true ? undefined : (r.result.error as { code: string }).code;

/** The value of a successful reply; throws with the refusal otherwise. */
export function okValue<T = Record<string, unknown>>(r: AgentReply): T {
  if (r.result.ok !== true) {
    throw new Error(`agent refused: ${JSON.stringify(r.result.error)} ${r.stderr.slice(0, 500)}`);
  }
  return r.result.value as T;
}

/**
 * Runs `/opt/cap/supervisor <sub> <ids…>` in `container` as `user` (by name), writing `stdin`
 * (a raw buffer, or an object sent as one canonical request frame with `v` added), with `env`
 * set in the `docker exec` environment.
 */
export function agent(
  container: string,
  user: string,
  sub: string,
  ids: string[],
  stdin: Record<string, unknown> | Buffer,
  env: Record<string, string> = {},
): Promise<AgentReply> {
  const input = Buffer.isBuffer(stdin) ? stdin : frameOf(canonical({ v: FRAME_V, ...stdin }));
  return new Promise((resolve, reject) => {
    const p = spawn("docker", [
      "exec",
      "-i",
      ...Object.entries(env).flatMap(([k, v]) => ["-e", `${k}=${v}`]),
      "--user",
      user,
      container,
      "/opt/cap/supervisor",
      sub,
      ...ids,
    ]);
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    p.stdout.on("data", (b: Buffer) => out.push(b));
    p.stderr.on("data", (b: Buffer) => err.push(b));
    p.on("error", reject);
    p.stdin.on("error", () => undefined);
    p.on("close", (exitCode) => {
      try {
        const frames = parseFrames(Buffer.concat(out));
        const results = frames.filter((f) => f.t === "result");
        if (results.length !== 1 || frames.at(-1)?.t !== "result") {
          throw new Error(`expected exactly one final result frame, got ${JSON.stringify(frames)}`);
        }
        resolve({
          frames,
          result: results[0] as OutFrame,
          exitCode,
          stderr: Buffer.concat(err).toString("utf8"),
        });
      } catch (e) {
        reject(
          new Error(`${(e as Error).message}; stderr: ${Buffer.concat(err).toString("utf8")}`),
        );
      }
    });
    p.stdin.end(input);
  });
}

/** `docker exec` of a plain command (test setup and checks), its stdout. */
export async function sh(container: string, user: string, script: string): Promise<string> {
  return (
    await run("docker", ["exec", "--user", user, container, "/bin/sh", "-c", script], {
      maxBuffer: 16 * 1024 * 1024,
    })
  ).stdout;
}

/** Like {@link sh}, resolving with the exit code instead of throwing. */
export async function shStatus(
  container: string,
  user: string,
  script: string,
): Promise<{ code: number; stdout: string; stderr: string }> {
  try {
    const r = await run("docker", ["exec", "--user", user, container, "/bin/sh", "-c", script]);
    return { code: 0, stdout: r.stdout, stderr: r.stderr };
  } catch (e) {
    const x = e as { code?: number; stdout?: string; stderr?: string };
    return { code: x.code ?? -1, stdout: x.stdout ?? "", stderr: x.stderr ?? "" };
  }
}

export interface AgentContainerOptions {
  /** The kernel profile's read-only root file system (default true). */
  readOnly?: boolean;
  /** Mount the same skills volume privately and at its public, read-only path. */
  skills?: boolean;
  /** `no-new-privileges` (default true). */
  noNewPrivileges?: boolean;
}

/**
 * A container shaped like the kernel profile: `Init: true` in front of `/opt/cap/init` run as
 * root, the root file system read only, `/run/cap` a root tmpfs at 0755, `/tmp` a tmpfs, the
 * state and the workspace on (labelled) volumes. Every resource carries `TEST_LABEL=<runId>`.
 */
export async function startAgentContainer(
  image: string,
  runId: string,
  o: AgentContainerOptions = {},
): Promise<string> {
  const id = randomUUID().slice(0, 8);
  const state = `cap-agent-test-${runId}-${id}-state`;
  const ws = `cap-agent-test-${runId}-${id}-ws`;
  const skills = `${state}-skills`;
  for (const v of o.skills ? [state, ws, skills] : [state, ws]) {
    await run("docker", ["volume", "create", "--label", `${TEST_LABEL}=${runId}`, v]);
  }
  const args = [
    "run",
    "-d",
    "--init",
    "--label",
    `${TEST_LABEL}=${runId}`,
    "--user",
    "root",
    "--tmpfs",
    "/tmp:mode=1777",
    "--tmpfs",
    "/run/cap:mode=0755,uid=0,gid=0",
    "-v",
    `${state}:/var/lib/capybara`,
    "-v",
    `${ws}:/workspace`,
    "--entrypoint",
    "/opt/cap/init",
  ];
  if (o.skills) args.push("-v", `${skills}:/skills:ro`, "-v", `${skills}:/opt/capybara/skills`);
  if (o.readOnly !== false) args.push("--read-only");
  if (o.noNewPrivileges !== false) {
    args.push("--security-opt", "no-new-privileges", "--cap-drop=ALL");
    for (const cap of ["CHOWN", "KILL", "SETGID", "SETUID"]) args.push(`--cap-add=${cap}`);
  }
  args.push(image);
  return (await run("docker", args)).stdout.trim();
}

/**
 * Builds `FROM <base>` plus `script` run as root, tagged by content and labelled; returns the tag.
 * The caller removes it.
 */
export async function buildDerivedImage(
  base: string,
  name: string,
  script: string,
  runId: string,
): Promise<string> {
  const dockerfile = `FROM ${base}\nUSER root\nRUN ${script}\nUSER 1000:1000\n`;
  const sum = createHash("sha256").update(dockerfile).digest("hex").slice(0, 12);
  const tag = `capybara-sandbox-violation:${name}-${sum}`;
  await new Promise<void>((resolve, reject) => {
    const p = spawn("docker", ["build", "-q", "--label", `${TEST_LABEL}=${runId}`, "-t", tag, "-"]);
    const err: Buffer[] = [];
    p.stderr.on("data", (b: Buffer) => err.push(b));
    p.on("error", reject);
    p.on("close", (code) =>
      code === 0
        ? resolve()
        : reject(new Error(`build ${name} failed: ${Buffer.concat(err).toString()}`)),
    );
    p.stdin.end(dockerfile);
  });
  return tag;
}

/** The live (non-zombie) processes in `container` whose real uid is one of `uids`: `pid args`. */
export async function processesOf(container: string, uids: number[]): Promise<string[]> {
  const out = await sh(container, "root", "ps -e -o ruid=,stat=,pid=,args=");
  return out
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l !== "")
    .map((l) => l.split(/\s+/))
    .filter(([uid, st]) => uids.includes(Number(uid)) && !st?.startsWith("Z"))
    .map(([, , pid, ...args]) => `${pid} ${args.join(" ")}`);
}

/** Polls `cond` until it holds (a wait condition, never a fixed sleep). */
export async function waitFor(cond: () => Promise<boolean>, ms = 30_000): Promise<void> {
  const end = Date.now() + ms;
  while (!(await cond())) {
    if (Date.now() > end) throw new Error("condition not met in time");
    await new Promise((r) => setTimeout(r, 50));
  }
}

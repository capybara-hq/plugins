// Shared parts of the fake agent CLIs (claude.mjs, codex.mjs, agy.mjs): small Node scripts that
// speak each CLI's protocol, so the drivers are tested without the real binaries. Controls:
//   FAKE_STATE_DIR      sessions the fake knows (so a resume can fail), the argv log
//   FAKE_LOGGED_OUT=1   the CLI behaves as not logged in
//   FAKE_CHILD_PID_FILE the CLI starts a long-lived child and writes its pid there
//   FAKE_VERSION        what `claude --version` reports
//   FAKE_AGY_MODES      the modes the fake agy advertises (comma list)
//   FAKE_GARBAGE=1      the CLI writes lines that are not protocol objects (null, numbers, lists…)
// What a turn does follows its text: `hold` waits for an interrupt, `ask` asks for permission,
// anything else is echoed.

import { spawn } from "node:child_process";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const stateDir = process.env.FAKE_STATE_DIR;

// A local default applies only when the driver leaves the choice to the CLI.
export function configuredMode() {
  if (!stateDir) return;
  const settings = join(stateDir, "settings.json");
  if (existsSync(settings)) return JSON.parse(readFileSync(settings, "utf8")).mode;
}

export function recordMode(mode) {
  if (stateDir && configuredMode()) writeFileSync(join(stateDir, "effective-mode"), mode);
}

/** Records how the CLI was started (argv, working directory, Capybara variables it got). */
export function logStart(name) {
  if (stateDir === undefined) return;
  appendFileSync(
    join(stateDir, "starts.jsonl"),
    `${JSON.stringify({
      name,
      argv: process.argv.slice(2),
      cwd: process.cwd(),
      capybaraEnv: Object.keys(process.env).filter((k) => k.startsWith("CAPYBARA_")),
    })}\n`,
  );
}

export const loggedOut = process.env.FAKE_LOGGED_OUT === "1";

const sessionsFile = () => (stateDir === undefined ? undefined : join(stateDir, "sessions.json"));

export function knownSessions() {
  const f = sessionsFile();
  if (f === undefined || !existsSync(f)) return [];
  return JSON.parse(readFileSync(f, "utf8"));
}

export function rememberSession(id) {
  const f = sessionsFile();
  if (f === undefined) return;
  writeFileSync(f, JSON.stringify([...knownSessions(), id]));
}

/** Starts a child that outlives nothing: the driver's process-tree kill must end it. */
export function startChild() {
  const file = process.env.FAKE_CHILD_PID_FILE;
  if (file === undefined) return;
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
    stdio: "ignore",
  });
  writeFileSync(file, String(child.pid));
}

/** Calls `onMessage` with every JSON line on stdin; `onEnd` when stdin closes. */
export function readJsonLines(onMessage, onEnd = () => process.exit(0)) {
  let buf = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk) => {
    buf += chunk;
    for (;;) {
      const nl = buf.indexOf("\n");
      if (nl < 0) break;
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      if (line.trim() !== "") onMessage(JSON.parse(line));
    }
  });
  process.stdin.on("end", onEnd);
}

export const send = (m) => process.stdout.write(`${JSON.stringify(m)}\n`);

/** A promise and the function that settles it. */
export function deferred() {
  let resolve;
  const promise = new Promise((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

/** Lines a broken CLI could write: none is a protocol object. */
export function garbage() {
  if (process.env.FAKE_GARBAGE !== "1") return;
  for (const line of ["null", "42", '"text"', "[]", "not json", '{"type":null}', '{"id":null}'])
    process.stdout.write(`${line}\n`);
  process.stdout.write(`${JSON.stringify({ method: "x", params: null })}\n`);
}

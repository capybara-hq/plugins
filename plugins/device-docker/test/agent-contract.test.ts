import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import {
  CLOCK_SKEW_MS,
  DEVICE_BACKGROUND_TAIL_MAX_BYTES,
  DEVICE_BACKGROUND_TAIL_MIN_BYTES,
  DEVICE_SCAN_SKIPPED_BASE_DIRS,
  DEVICE_SCAN_SKIPPED_DIRS,
  deviceExecTag,
  deviceServiceFilesDigest,
  MAX_DEVICE_LIST_ENTRIES,
  MAX_DEVICE_SCAN_DEPTH,
  MAX_DEVICE_SCAN_DIRS,
  MAX_DEVICE_SCAN_RESULTS,
} from "@capybara-hq/plugin-sdk";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  AGENT_SOURCE_DIR,
  agent,
  agentTreeDigest,
  buildDerivedImage,
  CONTRACT,
  canonical,
  codeOf,
  FRAME_MAX,
  frameOf,
  okValue,
  processesOf,
  sh,
  shStatus,
  startAgentContainer,
  waitFor,
} from "./agent-contract.js";
import { buildTestImages, cleanupTestResources, docker, dockerAvailable } from "./docker-env.js";

/**
 * The image contract v2 (core spec 2026-12-19 docker production transport §2.4, §7 "Plugins"):
 * every subcommand of /opt/cap/supervisor under the real sandbox image, as its named user, in a
 * container shaped like the kernel profile. Skipped without Docker, except the constant checks.
 */

const RUN = `agent-${randomUUID().slice(0, 8)}`;
const SANDBOX_UID = 1000;
const SVC_UID = 1100;
const BAD_DIGEST = "0".repeat(64);
const newTag = () => deviceExecTag(Date.now(), randomUUID());
const tagAt = (ms: number) => deviceExecTag(ms, randomUUID());
const tagTime = (tag: string) => Number.parseInt(tag.slice(0, 8) + tag.slice(9, 13), 16);
/** A test-only helper, added only by a derived test image, never by the production image. */
/** The supervisor's base PATH for commands: the image's documented tool directories. */
const BASE_PATH =
  "/workspace/.cache/npm-global/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";
const DUMPABLE_TARGET = "/usr/local/libexec/capybara-test/dumpable-target";

describe("agent contract constants", () => {
  it("the supervisor's copies of the SDK constants match the SDK", async () => {
    const src = await readFile(`${AGENT_SOURCE_DIR}supervisor`, "utf8");
    const constant = (name: string) => {
      const m = src.match(new RegExp(`^${name} = ([^#\n]+?)\\s*(#.*)?$`, "m"));
      if (!m) throw new Error(`no ${name} in the supervisor`);
      return JSON.parse((m[1] as string).replace(/(\d)_(\d)/g, "$1$2"));
    };
    expect(constant("CLOCK_SKEW_MS")).toBe(CLOCK_SKEW_MS);
    expect(constant("TAIL_MAX_BYTES")).toBe(DEVICE_BACKGROUND_TAIL_MAX_BYTES);
    expect(constant("TAIL_MIN_BYTES")).toBe(DEVICE_BACKGROUND_TAIL_MIN_BYTES);
    expect(constant("MAX_LIST_ENTRIES")).toBe(MAX_DEVICE_LIST_ENTRIES);
    expect(constant("MAX_SCAN_DEPTH")).toBe(MAX_DEVICE_SCAN_DEPTH);
    expect(constant("MAX_SCAN_DIRS")).toBe(MAX_DEVICE_SCAN_DIRS);
    expect(constant("MAX_SCAN_RESULTS")).toBe(MAX_DEVICE_SCAN_RESULTS);
    expect(constant("SCAN_SKIPPED_DIRS")).toEqual([...DEVICE_SCAN_SKIPPED_DIRS]);
    expect(constant("SCAN_SKIPPED_BASE_DIRS")).toEqual([...DEVICE_SCAN_SKIPPED_BASE_DIRS]);
    expect(constant("FRAME_MAX")).toBe(FRAME_MAX);
  });
});

describe.skipIf(!dockerAvailable)("agent contract v2", { timeout: 180_000 }, () => {
  let image: string;
  let digest: string;
  const derived: string[] = [];

  /** A fresh kernel-profile container, settled and hardened. */
  const incarnations = new Map<string, string>();
  const ready = async (img = image, skills = false) => {
    const c = await startAgentContainer(img, RUN, { skills });
    const settled = okValue<{ incarnation: string }>(
      await agent(c, "root", "settle", [], { agentDigest: digest, now: Date.now(), live: [] }),
    );
    incarnations.set(c, settled.incarnation);
    okValue(await agent(c, "root", "harden", [], { agentDigest: digest }));
    return c;
  };

  const execFrame = (command: string, over: Record<string, unknown> = {}) => ({
    agentDigest: digest,
    runAs: "sandbox",
    command,
    cwd: "/workspace",
    env: {},
    timeoutMs: 60_000,
    maxOutputBytes: 1024 * 1024,
    ...over,
  });

  /** A sandbox-work subcommand: started as root, digest-pinned like every other. */
  const sv = (c: string, sub: string, ids: string[], frame: Record<string, unknown>) =>
    agent(c, "root", sub, ids, {
      agentDigest: digest,
      ...(sub.startsWith("service.") && { incarnation: incarnations.get(c) }),
      ...frame,
    });

  const statusOf = async (c: string, tag: string) =>
    okValue<{ state: string; exitCode?: number | null; timedOut?: boolean }>(
      await sv(c, "status", [tag], {}),
    );

  const waitExited = async (c: string, tag: string) => {
    let s: Awaited<ReturnType<typeof statusOf>> | undefined;
    await waitFor(async () => {
      s = await statusOf(c, tag);
      return s.state === "exited";
    });
    return s as NonNullable<typeof s>;
  };

  const tailAll = async (c: string, tag: string, maxBytes = 65_536) => {
    let offset = 0;
    const text = { stdout: "", stderr: "" };
    let truncated = false;
    for (;;) {
      const v = okValue<{
        chunks: { stream: "stdout" | "stderr"; text: string }[];
        next: number;
        done: boolean;
        truncated: boolean;
      }>(await sv(c, "tail", [tag], { offset, maxBytes }));
      for (const ch of v.chunks) text[ch.stream] += ch.text;
      truncated ||= v.truncated;
      if (v.next === offset) return { ...text, truncated, done: v.done };
      offset = v.next;
    }
  };

  describe("shared service verbs", () => {
    const name = "demo.echo";
    const generation = randomUUID();
    const source = `
const net=require("node:net"), fs=require("node:fs");
const path=process.env.CAPYBARA_SERVICE_SOCKET;
fs.writeFileSync("socket",path);
fs.writeFileSync("identity",JSON.stringify([process.getuid(),process.getgid(),process.getgroups()]));
const server=net.createServer(s=>{
 fs.appendFileSync("connections","X");
 s.on("error",()=>{});s.on("close",()=>fs.appendFileSync("ended","X"));
 let buf=Buffer.alloc(0), kind;
 s.on("data",d=>{
  buf=Buffer.concat([buf,d]);
  while(buf.length>=4 && buf.length>=buf.readUInt32BE()+4){
   const n=buf.readUInt32BE()+4, msg=buf.subarray(0,n);buf=buf.subarray(n);
   if(!kind){kind=JSON.parse(msg.subarray(4)).kind;continue;}
   if(kind==="request")s.end(msg);else if(kind==="stream")s.write(msg);else s.destroy();
  }
 });
});
server.listen(path,()=>fs.chmodSync(path,0o600));
`;
    function launch(code = source) {
      const files = { "main.js": Buffer.from(code) };
      return {
        spec: {
          name,
          runtime: "node",
          args: [],
          entry: "main.js",
          files: { "main.js": files["main.js"].toString("base64") },
        },
        filesDigest: deviceServiceFilesDigest(files),
      };
    }
    const start = async (c: string, code = source, tag = newTag()) =>
      okValue<{ stateDir: string; codeDir: string; filesDigest: string; startedAt: string }>(
        await sv(c, "service.ensure", [tag], launch(code)),
      );
    const open = async (c: string, kind = "stream", id = randomUUID()) => {
      expect(
        okValue(
          await sv(c, "service.open", [id], {
            name,
            generation,
            kind,
            lifetimeMs: 60000,
            maxBytes: 1000000,
          }),
        ),
      ).toEqual({ id, generation, incarnation: incarnations.get(c), ready: true });
      return id;
    };
    const send = (c: string, id: string, seq: number, data: Buffer, end = true) =>
      sv(c, "service.send", [id], { generation, seq, bytes: data.toString("base64"), end });
    const poll = (c: string, id: string, seq: number, waitMs = 1000) =>
      sv(c, "service.poll", [id], { generation, seq, waitMs });
    const close = (c: string, id: string, g = generation) =>
      sv(c, "service.close", [id], { generation: g });
    const echo = async (c: string, id: string) => {
      const bytes = Buffer.from([0, 1, 2, 255]);
      expect(okValue(await send(c, id, 0, bytes))).toEqual({
        id,
        generation,
        incarnation: incarnations.get(c),
        seq: 0,
      });
      expect(okValue(await poll(c, id, 0))).toEqual({
        id,
        generation,
        incarnation: incarnations.get(c),
        seq: 0,
        chunk: { bytes: bytes.toString("base64"), end: true },
      });
    };
    it("keeps sandbox out of service paths and denies code replacement by either uid", async () => {
      const c = await ready();
      const host = JSON.parse(await docker("inspect", "--format", "{{json .HostConfig}}", c));
      expect(host.CapDrop).toEqual(["ALL"]);
      expect(host.CapAdd.map((cap: string) => cap.replace(/^CAP_/, ""))).toEqual([
        "CHOWN",
        "KILL",
        "SETGID",
        "SETUID",
      ]);
      expect((await sh(c, "root", "id -G sandbox")).trim().split(" ")).not.toContain("1110");
      const { stateDir, codeDir } = await start(c);
      const parent = codeDir.slice(0, codeDir.lastIndexOf("/"));
      const socket = await sh(c, "capybara-svc-0", `cat ${stateDir}/socket`);
      expect(
        (
          await sh(
            c,
            "root",
            `stat -c '%u:%g:%a' ${parent} ${stateDir} ${socket.slice(0, socket.lastIndexOf("/"))}`,
          )
        )
          .trim()
          .split("\n"),
      ).toEqual(["0:1110:710", "1110:1110:700", "1110:1110:700"]);
      expect(JSON.parse(await sh(c, "capybara-svc-0", `cat ${stateDir}/identity`))).toEqual([
        1110,
        1110,
        [1110],
      ]);
      const denied = `python3 -I - <<'PY'
import os,socket
def denied(fn):
    try: fn()
    except PermissionError: return
    raise Exception("unexpected access")
denied(lambda:os.chdir("${parent}"))
denied(lambda:socket.socket(socket.AF_UNIX).connect("${socket}"))
denied(lambda:open("${socket}","rb"))
denied(lambda:os.unlink("${socket}"))
denied(lambda:open("${stateDir}/bad","wb"))
denied(lambda:open("${codeDir}/main.js","wb"))
PY`;
      const tag = newTag();
      okValue(await sv(c, "exec", [tag], execFrame(denied)));
      expect(await waitExited(c, tag)).toMatchObject({ exitCode: 0 });
      const other = launch();
      const sibling = okValue<{ codeDir: string }>(
        await sv(c, "service.ensure", [newTag()], {
          ...other,
          spec: { ...other.spec, name: "demo.other" },
        }),
      );
      await sh(
        c,
        "capybara-svc-0",
        `python3 -I - <<'PY'
import ctypes, errno, os
# RENAME_EXCHANGE works on non-empty siblings, so ENOTEMPTY cannot mask a permission failure.
exchange=ctypes.CDLL(None, use_errno=True).renameat2
for d,src in [("${codeDir}", "${stateDir}"), ("${parent}", os.path.dirname("${sibling.codeDir}"))]:
    assert exchange(-100,src.encode(),-100,d.encode(),2)==-1
    assert ctypes.get_errno() in (errno.EACCES, errno.EPERM)
    for op in [lambda:os.rename(d,d+".bad"),lambda:os.symlink("/tmp",d+".bad"),lambda:open(d+"/bad","w")]:
        try: op()
        except PermissionError: continue
        raise Exception("unexpected mutation")
assert not os.path.exists("${stateDir}/bad")
assert not os.path.exists("${stateDir}/connections")
PY`,
      );
      await echo(c, await open(c, "request"));
    });
    it("refuses sandbox membership in the service group at harden", async () => {
      const img = await buildDerivedImage(
        image,
        "service-member",
        "usermod -aG capybara-svc-0 sandbox",
        RUN,
      );
      derived.push(img);
      const c = await startAgentContainer(img, RUN);
      okValue(await sv(c, "settle", [], { now: Date.now(), live: [] }));
      expect(codeOf(await sv(c, "harden", [], {}))).toBe("service_group");
    });
    it("reaps relays on replacement and never lets stale frames touch a successor", async () => {
      const c = await ready();
      const first = await start(c);
      expect(await start(c)).toEqual(first);
      const old = await open(c);
      await echo(c, old);
      const next = await start(c, `${source}\n// second launch`);
      expect(next.filesDigest).not.toEqual(first.filesDigest);
      const active = await open(c);
      expect(codeOf(await send(c, old, 1, Buffer.from("old")))).toBeDefined();
      okValue(await close(c, old));
      expect(codeOf(await close(c, active, randomUUID()))).toBeDefined();
      await echo(c, active);
      expect(okValue(await sv(c, "service.stop", [], { name }))).toEqual({ name, stopped: true });
      expect(codeOf(await poll(c, active, 1))).toBeDefined();
      expect(okValue(await sv(c, "service.status", [], { name }))).toMatchObject({
        name,
        state: "stopped",
        startedAt: null,
      });
      okValue(await sv(c, "service.stop", [], { name }));
    });
    it("bounds chunks, errors, sequences and long polls and carries a split message", async () => {
      const c = await ready();
      await start(c);
      const id = await open(c);
      const first = Buffer.alloc(65536, 42);
      okValue(await send(c, id, 0, first, false));
      okValue(await send(c, id, 1, Buffer.of(1)));
      expect(okValue(await poll(c, id, 0))).toMatchObject({
        chunk: { bytes: first.toString("base64"), end: false },
      });
      expect(okValue(await poll(c, id, 1))).toMatchObject({ chunk: { bytes: "AQ==", end: true } });
      expect(okValue(await poll(c, id, 2, 0))).toMatchObject({ chunk: null });
      expect(codeOf(await poll(c, id, 2, 1001))).toBeDefined();
      expect(codeOf(await send(c, await open(c), 0, Buffer.alloc(65537)))).toBeDefined();
      expect(codeOf(await send(c, await open(c), 1, Buffer.of(1)))).toBeDefined();
      const bad = await open(c);
      expect(
        codeOf(
          await sv(c, "service.send", [bad], { generation, seq: 0, bytes: "AB==", end: true }),
        ),
      ).toBeDefined();
      okValue(await close(c, id));
      okValue(await close(c, id));
    });
    it("rejects replaced socket modes, links and a peer outside the launch before sending bytes", async () => {
      const c = await ready();
      const { stateDir } = await start(c);
      const socket = await sh(c, "capybara-svc-0", `cat ${stateDir}/socket`);
      const refuse = async () =>
        expect(
          codeOf(
            await sv(c, "service.open", [randomUUID()], {
              name,
              generation,
              kind: "request",
              lifetimeMs: 30000,
              maxBytes: 512,
            }),
          ),
        ).toBe("launch_failed");
      await sh(c, "capybara-svc-0", `chmod 0666 ${socket}`);
      await refuse();
      await sh(
        c,
        "capybara-svc-0",
        `chmod 0600 ${socket}; mv ${socket} ${socket}.ok; ln -s ${socket}.ok ${socket}`,
      );
      await refuse();
      // A different process of the same uid listening at the right path is not the launch.
      await docker(
        "exec",
        "-d",
        "--user",
        "capybara-svc-0",
        c,
        "python3",
        "-I",
        "-c",
        `
import os,socket
p="${socket}"
os.unlink(p)
s=socket.socket(socket.AF_UNIX)
s.bind(p)
os.chmod(p,0o600)
s.listen(1)
open("${stateDir}/listening","w").close()
client,_=s.accept()
open("${stateDir}/result","w").write("empty" if not client.recv(1) else "data")
`,
      );
      await waitFor(
        async () =>
          (await shStatus(c, "capybara-svc-0", `test -e ${stateDir}/listening`)).code === 0,
      );
      await refuse();
      await waitFor(
        async () => (await shStatus(c, "capybara-svc-0", `test -s ${stateDir}/result`)).code === 0,
      );
      expect(await sh(c, "capybara-svc-0", `cat ${stateDir}/result`)).toBe("empty");
    });
    it("rejects malformed replacement specs before stopping the reviewed launch", async () => {
      const c = await ready(),
        first = await start(c);
      const valid = launch(`${source}\n// invalid replacement`);
      for (const spec of [
        { ...valid.spec, host: true },
        { ...valid.spec, entry: "../outside" },
        { ...valid.spec, env: { NODE_OPTIONS: "--inspect" } },
        { ...valid.spec, files: { "main.js": "AQ==" } },
      ]) {
        expect(codeOf(await sv(c, "service.ensure", [newTag()], { ...valid, spec }))).toBeDefined();
      }
      expect(okValue(await sv(c, "service.status", [], { name }))).toEqual(first);
      await echo(c, await open(c));
    });
    it("refuses stale incarnations even on close without touching the live relay", async () => {
      const c = await ready();
      await start(c);
      const id = await open(c);
      for (const [verb, ids, frame] of [
        ["service.close", [id], { generation }],
        ["service.stop", [], { name }],
      ] as const)
        expect(
          codeOf(await sv(c, verb, [...ids], { ...frame, incarnation: randomUUID() })),
        ).toBeDefined();
      await echo(c, id);
      expect(okValue(await close(c, id))).toEqual({
        id,
        generation,
        incarnation: incarnations.get(c),
        closed: true,
      });
    });
    it("replaces a launch when reviewed arguments change with identical files", async () => {
      const c = await ready();
      await start(c);
      const id = await open(c);
      const next = launch();
      okValue(
        await sv(c, "service.ensure", [newTag()], {
          ...next,
          spec: { ...next.spec, args: ["changed"] },
        }),
      );
      expect(codeOf(await poll(c, id, 0, 0))).toBeDefined();
      await echo(c, await open(c));
    });
    it("never reopens a used relay id on a replacement", async () => {
      const c = await ready();
      await start(c);
      const old = await open(c);
      await start(c, `${source}\n// replacement`);
      expect(
        codeOf(
          await sv(c, "service.open", [old], {
            name,
            generation,
            kind: "stream",
            maxBytes: 100,
            lifetimeMs: 30000,
          }),
        ),
      ).toBeDefined();
    });
    describe("review guards", () => {
      const named = async (c: string, n: string, code = source) => {
        const req = launch(code);
        return sv(c, "service.ensure", [newTag()], { ...req, spec: { ...req.spec, name: n } });
      };
      const python = (c: string, script: string, user = "root") =>
        sh(
          c,
          user,
          `python3 -I - <<'PY'
import os,sys,time,signal,socket,struct,glob,runpy,json,subprocess
${script}
PY`,
        );
      it("rejects a foreign socket owner even with mode 0600", async () => {
        const c = await ready();
        await python(
          c,
          `
s=socket.socket(socket.AF_UNIX)
s.bind("/tmp/foreign")
os.chmod("/tmp/foreign",0o600)
`,
        );
        await python(
          c,
          `
m=runpy.run_path("/opt/cap/supervisor")
try:
    m["checked_socket"]("/tmp/foreign")
except m["Refusal"] as e:
    assert e.code=="invalid_frame" and str(e)=="Invalid field: service socket"
else:
    raise AssertionError("foreign owner accepted")
`,
          "capybara-svc-0",
        );
      });
      it("rejects an in-tree socket when the peer changes effective uid", async () => {
        const c = await ready();
        await python(
          c,
          `
m=runpy.run_path("/opt/cap/supervisor")
# Stand in for the launch supervisor. All credentials and ancestry come from the kernel.
m["verify_peer"].__globals__["service_live"]=lambda rec,inc: True
rec={"pid":os.getpid(),"runAs":"capybara-svc-0"}
slot=m["uid_of"](rec["runAs"])
root,worker=socket.socketpair(socket.AF_UNIX,socket.SOCK_SEQPACKET)
pid=os.fork()
if pid==0:
    root.close()
    os.seteuid(slot)
    conn,other=socket.socketpair()
    os.seteuid(0)
    assert m["peer"](conn)[:2]==(os.getpid(),slot) and os.geteuid()!=slot
    socket.send_fds(worker,[b"peer"],[conn.fileno()])
    if worker.recv(8):
        worker.sendall(b"ready")
        os._exit(1)
    os._exit(0)
worker.close()
try:
    root.settimeout(4)
    m["verify_peer"](root,rec,"test")
except m["Refusal"] as e:
    assert e.code=="invalid_frame" and str(e)=="Invalid field: service peer"
else:
    raise AssertionError("changed peer accepted")
finally:
    root.close()
    assert os.waitpid(pid,0)==(pid,0)
`,
        );
      });
      it.each(["busy", "closing", "dead"])("kill.all survives a %s relay", async (mode) => {
        const c = await ready();
        await start(c);
        const id = await open(c);
        await python(
          c,
          `
path,=glob.glob("/run/cap/relays/relay-*${id}")
client=socket.socket(socket.AF_UNIX,socket.SOCK_SEQPACKET)
client.connect(path)
pid,uid,_=struct.unpack("3i",client.getsockopt(socket.SOL_SOCKET,socket.SO_PEERCRED,12))
assert pid>1 and uid==0
os.kill(pid,signal.SIGKILL if "${mode}"=="dead" else signal.SIGSTOP)
if "${mode}"=="closing": os.unlink(path)
`,
        );
        expect(okValue(await sv(c, "kill.all", [], {}))).toMatchObject({ remaining: 0 });
        expect(codeOf(await poll(c, id, 0))).toBeDefined();
        expect(okValue(await sv(c, "service.status", [], { name }))).toMatchObject({
          state: "stopped",
        });
        expect(await sh(c, "root", "find /run/cap/relays -type s")).toBe("");
        await python(
          c,
          `
for f in glob.glob("/proc/[0-9]*/cmdline"):
 try: args=open(f,"rb").read().split(b"\\0")
 except FileNotFoundError: continue
 assert b"${id}" not in args
`,
        );
      });
      it("releases the lifecycle lock and RPC pipes on dispatcher loss during socket wait", async () => {
        const c = await ready(),
          tag = newTag();
        const frame = frameOf(
          canonical({
            v: 2,
            agentDigest: digest,
            incarnation: incarnations.get(c),
            ...launch('require("fs").writeFileSync("/tmp/pending","yes");setInterval(()=>{},1000)'),
          }),
        );
        await python(
          c,
          `
import base64,fcntl,select
p=subprocess.Popen(["/opt/cap/supervisor","service.ensure","${tag}"],stdin=subprocess.PIPE,stdout=subprocess.PIPE)
p.stdin.write(base64.b64decode("${frame.toString("base64")}"))
p.stdin.close()
end=time.monotonic()+4
while time.monotonic()<end:
 children=open(f"/proc/{p.pid}/task/{p.pid}/children").read().split()
 if children and os.path.exists("/tmp/pending"): break
 time.sleep(.01)
else: raise Exception("waiter not reached")
p.kill();p.wait()
assert select.select([p.stdout],[],[],1)[0] and p.stdout.read()==b""
with open("/var/lib/capybara/root/service.lock","rb") as lock:fcntl.flock(lock,fcntl.LOCK_EX|fcntl.LOCK_NB)
`,
        );
        okValue(await sv(c, "kill.all", [], {}));
        await start(c);
      });
      it("pumps full duplex when a service writes before consuming the body", async () => {
        const c = await ready();
        await start(
          c,
          source.replace(
            "kind=JSON.parse(msg.subarray(4)).kind;continue;",
            `kind=JSON.parse(msg.subarray(4)).kind;s.pause();const out=Buffer.alloc(524292,17);out.writeUInt32BE(524288);s.write(out,()=>s.resume());continue;`,
          ),
        );
        const id = randomUUID();
        okValue(
          await sv(c, "service.open", [id], {
            generation,
            name,
            kind: "stream",
            lifetimeMs: 60000,
            maxBytes: 3000000,
          }),
        );
        for (let i = 0; i < 8; i++) okValue(await send(c, id, i, Buffer.alloc(65536, 43), i === 7));
        for (let i = 0; i < 16; i++) {
          const reply = okValue<{ chunk: { bytes: string; end: boolean } }>(await poll(c, id, i));
          expect(reply.chunk.bytes).toEqual(
            Buffer.alloc(65536, i < 8 ? 17 : 43).toString("base64"),
          );
          expect(reply.chunk.end).toBe(i % 8 === 7);
        }
      });
      it("separates services by uid, filesystem, peer identity and process environment", async () => {
        const c = await ready();
        const first = await start(c);
        const second = okValue<{ stateDir: string }>(
          await named(c, "demo.other", `${source}\nfs.writeFileSync("pid",String(process.pid))`),
        );
        const uid = async (dir: string) => (await sh(c, "root", `stat -c %u ${dir}`)).trim();
        const a = await uid(first.stateDir),
          b = await uid(second.stateDir);
        expect.soft(a).not.toEqual(b);
        const path = await sh(c, b, `cat ${second.stateDir}/socket`);
        const pid = await sh(c, b, `cat ${second.stateDir}/pid`);
        await python(
          c,
          `
for op in [lambda:os.chdir(os.path.dirname("${second.stateDir}")),lambda:os.unlink("${path}"),lambda:socket.socket(socket.AF_UNIX).bind("${path}"),lambda:open("/proc/${pid}/environ","rb")]:
 try: op()
 except PermissionError: continue
 raise Exception("cross-service access")
`,
          a,
        );
        const id = randomUUID();
        okValue(
          await sv(c, "service.open", [id], {
            generation,
            name: "demo.other",
            kind: "request",
            lifetimeMs: 30000,
            maxBytes: 64,
          }),
        );
        await echo(c, id);
      });
      it("reserves slots for persistent state and refuses exhaustion", async () => {
        const c = await ready();
        for (let i = 0; i < 16; i++) {
          const n = `demo.test${i}`;
          okValue(await named(c, n));
          okValue(await sv(c, "service.stop", [], { name: n }));
        }
        expect(codeOf(await named(c, "demo.extra"))).toBe("service_slots_full");
        okValue(await named(c, "demo.test0"));
      });
      it("ignores a planted HOME module and forbids runtime path overrides", async () => {
        const c = await ready();
        const { stateDir } = await start(
          c,
          source +
            '\nfs.mkdirSync(".node_modules");fs.writeFileSync(".node_modules/planted.js","module.exports=1");',
        );
        await start(
          c,
          source +
            `\nfs.writeFileSync("loaded",String((()=>{try{return require("planted")}catch{return 0}})()));fs.writeFileSync("home",process.env.HOME);`,
        );
        const user = (await sh(c, "root", `stat -c %u ${stateDir}`)).trim();
        expect.soft(await sh(c, user, `cat ${stateDir}/loaded`)).toBe("0");
        expect
          .soft((await sh(c, user, `stat -c '%u:%a' "$(cat ${stateDir}/home)"`)).trim())
          .toBe("0:555");
        for (const key of ["HOME", "NODE_PATH", "OPENSSL_MODULES", "GCONV_PATH", "LOCPATH"]) {
          const r = launch();
          expect
            .soft(
              codeOf(
                await sv(c, "service.ensure", [newTag()], {
                  ...r,
                  spec: { ...r.spec, env: { [key]: "/tmp" } },
                }),
              ),
              key,
            )
            .toBeDefined();
        }
      });
      it("rejects sandbox membership via a duplicate gid", async () => {
        const img = await buildDerivedImage(
          image,
          "duplicate-slot",
          "echo 'other:x:1111:sandbox' >>/etc/group",
          RUN,
        );
        derived.push(img);
        const c = await startAgentContainer(img, RUN);
        okValue(await sv(c, "settle", [], { now: Date.now(), live: [] }));
        expect(codeOf(await sv(c, "harden", [], {}))).toBe("service_group");
      });
      it("bounds relay count and recycles used id shards only on settle", async () => {
        const c = await ready(),
          tag = newTag();
        await start(c, source, tag);
        for (let i = 0; i < 16; i++) await open(c);
        expect(
          codeOf(
            await sv(c, "service.open", [randomUUID()], {
              name,
              generation,
              kind: "stream",
              lifetimeMs: 60000,
              maxBytes: 128,
            }),
          ),
        ).toBe("relay_capacity");
        okValue(await sv(c, "settle", [], { now: Date.now(), live: [tag] }));
        expect(await sh(c, "root", "find /run/cap/relays -name 'used-*'")).toBe("");
        await echo(c, await open(c));
      });
      it("keeps a renewed lease past ten seconds but never past lifetimeMs", async () => {
        const c = await ready();
        await start(c);
        const short = randomUUID();
        okValue(
          await sv(c, "service.open", [short], {
            name,
            generation,
            kind: "stream",
            lifetimeMs: 1500,
            maxBytes: 256,
          }),
        );
        await waitFor(
          async () =>
            (
              await shStatus(
                c,
                "root",
                `test -z "$(find /run/cap/relays -type s -name '*${short}')"`,
              )
            ).code === 0,
          5000,
        );
        expect(codeOf(await poll(c, short, 0))).toBeDefined();
        const id = await open(c),
          writer = await open(c),
          t = performance.now();
        let seq = 0;
        while (performance.now() - t < 11000) {
          okValue(await poll(c, id, 0));
          okValue(await send(c, writer, seq++, Buffer.of(17), false));
        }
        okValue(await send(c, writer, seq, Buffer.of(17)));
        expect(okValue(await poll(c, writer, 0))).toMatchObject({
          chunk: { bytes: Buffer.alloc(seq + 1, 17).toString("base64"), end: true },
        });
        await echo(c, id);
      });
      it("refuses relay steps when the launch exits on its own", async () => {
        const c = await ready();
        await start(c, source.replace("s.write(msg)", "process.exit(0)"));
        const id = await open(c);
        okValue(await send(c, id, 0, Buffer.of(1)));
        await waitFor(
          async () =>
            okValue<{ state: string }>(await sv(c, "service.status", [], { name })).state ===
            "stopped",
        );
        expect(codeOf(await poll(c, id, 0))).toBeDefined();
      });
      it("rejects untrusted connector receipts and noncanonical or oversized chunks", async () => {
        const c = await ready();
        await python(
          c,
          `
m=runpy.run_path("/opt/cap/supervisor")
check=m["connector_reply"]
for action,reply in [("send",{"generation":"x"}),("poll",{"chunk":None,"id":"x"}),("poll",{"chunk":{"bytes":"AB==","end":True}}),("poll",{"chunk":{"bytes":"AAAA"*21846,"end":True}}),("poll",{"chunk":{"closed":1}}),("poll",{"chunk":{"bytes":"","end":False}})]:
 try: check(action,reply)
 except m["Refusal"]: continue
 raise Exception("invalid receipt")
`,
        );
      });
      it("refuses duplicated connector receipt keys", async () => {
        const c = await ready();
        await python(
          c,
          `
m=runpy.run_path("/opt/cap/supervisor")
a,b=socket.socketpair(socket.AF_UNIX,socket.SOCK_SEQPACKET)
a.send(b'{"chunk":null,"chunk":null}')
try: m["packet"](b)
except m["Refusal"]: pass
else: raise Exception("duplicate key accepted")
`,
        );
      });
      it("never acknowledges an already expired open", async () => {
        const c = await ready();
        await python(
          c,
          `
m=runpy.run_path("/opt/cap/supervisor")
ctx=m["Ctx"]()
ctx.frame={"generation":"g","maxBytes":8}
ctx.incarnation="one"
rd,wr=os.pipe()
try: m["relay_loop"](None,None,None,ctx,wr,time.monotonic()-1)
except m["Refusal"]: os.close(wr)
assert not os.read(rd,1)
`,
        );
      });
      it("reaps a failed detached starter before returning failure", async () => {
        const c = await ready();
        await python(
          c,
          `
m=runpy.run_path("/opt/cap/supervisor")
def fail(fd):
 open("/tmp/starter","w").write(str(os.getpid()))
 os.close(fd)
 signal.pause()
with open("/tmp/lock","w") as f:
 try: m["detach"](f.fileno(),fail)
 except m["Refusal"]: pass
 else: raise Exception("unexpected success")
 pid=int(open("/tmp/starter").read())
 assert not os.path.exists(f"/proc/{pid}") or open(f"/proc/{pid}/stat").read().split()[2]=="Z"
`,
        );
      });
    });
    it("does not retire an open relay on invalid sweep frames", async () => {
      const c = await ready();
      await start(c);
      const id = await open(c);
      for (const verb of ["settle", "kill.all"])
        expect(codeOf(await sv(c, verb, [], { bad: true }))).toBeDefined();
      await echo(c, id);
    });
    it("counts both directions against the same byte cap", async () => {
      const c = await ready();
      await start(c);
      const id = randomUUID();
      okValue(
        await sv(c, "service.open", [id], {
          name,
          generation,
          kind: "stream",
          lifetimeMs: 60000,
          maxBytes: 7,
        }),
      );
      okValue(await send(c, id, 0, Buffer.alloc(4)));
      expect(codeOf(await poll(c, id, 0))).toBeDefined();
      await waitFor(
        async () =>
          (await shStatus(c, "root", `test -z "$(find /run/cap/relays -type s -name '*${id}')"`))
            .code === 0,
      );
    });
    it("reaps after a lost host stops renewing the ten-second lease", async () => {
      const c = await ready();
      const { stateDir } = await start(c);
      const id = await open(c);
      const t = performance.now();
      await waitFor(
        async () => (await shStatus(c, "capybara-svc-0", `test -s ${stateDir}/ended`)).code === 0,
      );
      expect(performance.now() - t).toBeGreaterThan(9000);
      expect(codeOf(await poll(c, id, 0))).toBeDefined();
    });
    it.each(["settle", "kill.all", "kill"])("retires relay processes on %s", async (verb) => {
      const c = await ready(),
        tag = newTag();
      await start(c, source, tag);
      const id = await open(c);
      await echo(c, id);
      okValue(
        await sv(
          c,
          verb,
          verb === "kill" ? [tag] : [],
          verb === "kill"
            ? { tags: [tag] }
            : verb === "settle"
              ? { now: Date.now(), live: [tag] }
              : {},
        ),
      );
      expect(codeOf(await poll(c, id, 1))).toBeDefined();
      expect(okValue(await sv(c, "service.status", [], { name }))).toMatchObject({
        state: verb === "settle" ? "running" : "stopped",
      });
    });
  });

  describe("P2", () => {
    it("decodes bounded chunks only on writable events and wipes them on EOF and EPIPE", async () => {
      const c = await ready();
      await sh(
        c,
        "root",
        `python3 -I - <<'PY'
import base64, binascii, os, runpy, selectors
ns = runpy.run_path("/opt/cap/supervisor")
decode = binascii.a2b_base64
calls = []
def tracked(chunk, *, strict_mode):
    assert strict_mode and len(chunk) <= 65536
    calls.append(len(chunk))
    return decode(chunk, strict_mode=strict_mode)
binascii.a2b_base64 = tracked
for length in [0, 1, 2, 3, 1024, 65537]:
    for broken in (False, True):
        data = os.urandom(length)
        r, w = os.pipe()
        if broken:
            os.close(r)
        with selectors.DefaultSelector() as sel:
            pipe = os.fdopen(w, "wb")
            calls.clear()
            writer = ns["CommandInput"](sel, pipe, base64.b64encode(data).decode())
            assert not calls and not writer.buffer and not os.get_blocking(w)
            buffers = []
            got = bytearray()
            while not pipe.closed:
                writer.pump()
                if writer.buffer:
                    buffers.append(writer.buffer)
                if not broken:
                    got.extend(os.read(r, 65536))
            assert not sel.get_map() and all(not any(buf) for buf in buffers)
            if length:
                assert calls
            if length == 65537 and not broken:
                assert len(calls) > 1
            if not broken:
                assert got == data and os.read(r, 1) == b""
                os.close(r)
PY`,
      );
    });

    it.each(["exec", "background.start"])(
      "%s rejects malformed stdin before launch",
      async (sub) => {
        const c = await ready();
        for (const stdin of ["YWF=", null, 1, "YQ", "YQ===", "YQ==\n", "_w==", "YR==", "!!!!"]) {
          const tag = newTag();
          const reply = await sv(c, sub, [tag], execFrame("true", { stdin }));
          expect(codeOf(reply)).toBe("invalid_frame");
          expect(await sh(c, "root", `test ! -e /var/lib/capybara/cmd/${tag}.rec`)).toBe("");
        }
      },
    );
    it.each(["exec", "background.start"])(
      "%s delivers binary stdin while pumping output and closes it",
      async (sub) => {
        const c = await ready();
        const stdin = Buffer.alloc(524288, 255).toString("base64");
        for (const [input, command] of [
          [{}, "test -c /dev/stdin"],
          [{ stdin: "" }, "test -p /dev/stdin && ! read -r line"],
          [
            { stdin },
            "head -c 262144 /dev/zero; python3 -c 'import sys; assert sys.stdin.buffer.read()==bytes([255])*524288'",
          ],
          [{ stdin }, "exec 0<&-; sleep .1"],
          [{ stdin }, "exit 0"],
        ] as const) {
          const tag = newTag();
          okValue(
            await sv(
              c,
              sub,
              [tag],
              execFrame(command, { ...input, timeoutMs: 5000, maxOutputBytes: 32 }),
            ),
          );
          expect(await waitExited(c, tag)).toMatchObject({ exitCode: 0 });
          expect(await tailAll(c, tag)).toMatchObject({
            stderr: "",
            stdout: command.startsWith("head") ? "\0".repeat(32) : "",
          });
        }
      },
    );
    it("keeps background input out of process metadata, records and replies", async () => {
      const c = await ready(),
        tag = newTag(),
        secret = randomUUID(),
        stdin = Buffer.from(secret).toString("base64");
      const start = await sv(
        c,
        "background.start",
        [tag],
        execFrame("test $(wc -c) = 36 && touch /workspace/read && sleep 30", { stdin }),
      );
      okValue(start);
      await waitFor(
        async () => (await sh(c, "root", "test ! -e /workspace/read || echo yes")).trim() === "yes",
      );
      const status = await sv(c, "status", [tag], {});
      expect(okValue(status)).toMatchObject({ state: "running" });
      const evidence = JSON.stringify([
        start,
        status,
        await sv(c, "tail", [tag], { offset: 0, maxBytes: 4096 }),
        await sh(
          c,
          "root",
          "cat /proc/[0-9]*/cmdline /proc/[0-9]*/environ /var/lib/capybara/cmd/*.* /var/lib/capybara/cmd/spool/* 2>/dev/null || true",
        ),
      ]);
      for (const value of [secret, stdin]) expect(evidence).not.toContain(value);
    });
    it.each(["file.write", "file.commit", "skills.sync"])(
      "%s refuses hardlinks before truncating an outside file",
      async (sub) => {
        const skills = sub === "skills.sync";
        const c = await ready(image, skills);
        const root = skills ? "/opt/capybara/skills" : "/workspace";
        const path = skills ? "/skills/proj/x" : "/workspace/proj/x";
        await sh(
          c,
          skills ? "root" : "sandbox",
          `cd ${root} && mkdir proj && printf original > outside && ln outside proj/x`,
        );
        const id = randomUUID();
        const staging = `/var/lib/capybara/root/staging/${id}`;
        if (sub === "file.commit") await sh(c, "root", `printf replacement > ${staging}`);
        const reply =
          sub === "file.commit"
            ? await sv(c, sub, [id], { target: path })
            : await sv(c, sub, [], { path, bytes: Buffer.from("replacement").toString("base64") });
        expect([codeOf(reply), await sh(c, "root", `cat ${root}/outside`)]).toEqual([
          "link_refused",
          "original",
        ]);
        if (sub === "file.commit") await sh(c, "root", `test ! -e ${staging}`);
        await sh(c, skills ? "root" : "sandbox", `rm ${root}/proj/x`);
        expect(
          okValue(
            await sv(c, skills ? "skills.sync" : "file.write", [], {
              path: `${skills ? "/skills" : "/workspace"}/outside`,
              bytes: "YQ==",
            }),
          ),
        ).toEqual({ written: 1 });
        expect(await sh(c, "root", `cat ${root}/outside`)).toBe("a");
      },
    );
    it("refuses a symlink at the textual write root", async () => {
      const c = await ready();
      await sh(c, "sandbox", "mkdir /workspace/outside; ln -s outside /workspace/allowed");
      expect(
        codeOf(await sv(c, "file.write", [], { path: "/workspace/allowed/x", bytes: "YQ==" })),
      ).toBe("link_refused");
      await sh(c, "sandbox", "test ! -e /workspace/outside/x");
    });
    it("rejects skills.sync when the two paths name different directories", async () => {
      const c = await ready();
      expect(codeOf(await sv(c, "skills.sync", [], { path: "/skills/demo", bytes: "" }))).toBe(
        "invalid_state",
      );
    });
    it("limits skills.sync to the skills volume and refuses links", async () => {
      const c = await ready(image, true);
      const sync = (path: string) => sv(c, "skills.sync", [], { path, bytes: "YQ==" });
      expect(okValue(await sync("/skills/demo/SKILL.md"))).toEqual({ written: 1 });
      expect(await sh(c, "sandbox", "cat /skills/demo/SKILL.md")).toBe("a");
      expect(
        codeOf(await sv(c, "skills.sync", [], { path: "/skills/demo/SKILL.md", bytes: "YR==" })),
      ).toBe("invalid_frame");
      for (const path of [
        "/skills",
        "/skills-other/x",
        "/workspace/x",
        "/skills/../x",
        "/skills/%2e%2e/x",
      ])
        expect(codeOf(await sync(path))).toBe("invalid_argument");
      await sh(c, "root", "cd /opt/capybara/skills; ln -s /tmp link; ln -s /tmp/x leaf");
      for (const path of ["/skills/link/x", "/skills/leaf"])
        expect(codeOf(await sync(path))).toBe("link_refused");
      await sh(c, "root", "test ! -e /tmp/x");
    });
  });

  beforeAll(async () => {
    image = (await buildTestImages()).sandboxImage;
    digest = await agentTreeDigest();
  });

  afterAll(async () => {
    await cleanupTestResources(RUN);
    if (derived.length > 0) await docker("rmi", "-f", ...derived).catch(() => undefined);
  });

  describe("framing and users", () => {
    let c: string;
    beforeAll(async () => {
      c = await ready();
    });

    it("runs sandbox commands without privileges under the four-capability agent profile", async () => {
      const tag = newTag();
      okValue(await sv(c, "exec", [tag], execFrame("cat /proc/self/status")));
      expect(await waitExited(c, tag)).toMatchObject({ exitCode: 0 });
      const { stdout } = await tailAll(c, tag);
      for (const field of ["CapEff", "CapPrm", "CapInh", "CapAmb"]) {
        expect(stdout).toMatch(new RegExp(`^${field}:\\s+0+$`, "m"));
      }
      expect(stdout).toMatch(/^NoNewPrivs:\s+1$/m);
      expect(stdout).toMatch(/^CapBnd:\s+0*e1$/m);
      const host = JSON.parse(await docker("inspect", "--format", "{{json .HostConfig}}", c));
      expect(host.CapDrop).toEqual(["ALL"]);
      expect(host.CapAdd.map((cap: string) => cap.replace(/^CAP_/, ""))).toEqual([
        "CHOWN",
        "KILL",
        "SETGID",
        "SETUID",
      ]);
    });

    it("version answers the contract and the tree digest the kernel pins", async () => {
      const r = await agent(c, "root", "version", [], { agentDigest: digest });
      const v = okValue<{ ptraceScope: unknown }>(r);
      expect(v).toMatchObject({ contract: CONTRACT, treeSha256: digest, workspaceChecked: true });
      expect(Object.keys(v).sort()).toEqual([
        "contract",
        "ptraceScope",
        "treeSha256",
        "workspaceChecked",
      ]);
      // Docker Desktop has no Yama: reported as "absent", not refused for that alone
      expect(v.ptraceScope === "absent" || Number.isInteger(v.ptraceScope)).toBe(true);
      expect(r.exitCode).toBe(0);
    });

    it("reports the running kernel identity only for an explicit version probe", async () => {
      const probe = (kernelIdentity: unknown) =>
        agent(c, "root", "version", [], { agentDigest: digest, kernelIdentity });
      expect(okValue(await probe(true))).toMatchObject({
        kernelRelease: (await sh(c, "root", "uname -r")).trim(),
        kernelVersion: (await sh(c, "root", "uname -v")).trim(),
      });
      for (const invalid of ["true", false, 1, null])
        expect(codeOf(await probe(invalid))).toBe("invalid_frame");
    });

    it("every subcommand refuses any user but root (sandbox work drops inside)", async () => {
      const tag = newTag();
      const table: [string, string[], string[]][] = [
        ["version", [], ["sandbox", "capybara-svc"]],
        ["settle", [], ["sandbox", "capybara-svc"]],
        ["harden", [], ["sandbox", "capybara-svc"]],
        ["kill", [tag], ["sandbox", "capybara-svc"]],
        ["kill.all", [], ["sandbox", "capybara-svc"]],
        ["proc.verify", [tag], ["sandbox", "capybara-svc"]],
        ["file.commit", [randomUUID()], ["sandbox", "capybara-svc"]],
        ["exec", [tag], ["sandbox", "capybara-svc"]],
        ["background.start", [tag], ["sandbox", "capybara-svc"]],
        ["status", [tag], ["sandbox", "capybara-svc"]],
        ["tail", [tag], ["sandbox", "capybara-svc"]],
        ["file.read", [], ["sandbox", "capybara-svc"]],
        ["skills.sync", [], ["sandbox", "capybara-svc"]],
        ["file.write", [], ["sandbox", "capybara-svc"]],
        ["file.stat", [], ["sandbox", "capybara-svc"]],
        ["list", [], ["sandbox", "capybara-svc"]],
        ["scan", [], ["sandbox", "capybara-svc"]],
      ];
      for (const [sub, ids, wrong] of table) {
        for (const user of wrong) {
          const r = await agent(c, user, sub, ids, { agentDigest: digest });
          expect([sub, user, codeOf(r)]).toEqual([sub, user, "wrong_user"]);
          expect(r.exitCode).not.toBe(0);
        }
      }
    });

    it("an unknown subcommand and stray argv are refused", async () => {
      expect(codeOf(await agent(c, "sandbox", "nope", [], {}))).toBe("unknown_subcommand");
      expect(codeOf(await sv(c, "file.stat", ["x"], { path: "/workspace" }))).toBe(
        "invalid_argument",
      );
    });

    it("refuses a frame longer than 8 MiB + 64 KiB before reading it", async () => {
      const head = Buffer.alloc(4);
      head.writeUInt32BE(FRAME_MAX + 1);
      const r = await agent(c, "root", "file.stat", [], head);
      expect(codeOf(r)).toBe("frame_too_large");
    });

    it("accepts a frame of exactly the cap", async () => {
      const base = JSON.stringify({
        agentDigest: digest,
        bytes: "",
        path: "/workspace/cap.bin",
        v: 2,
      });
      // base64 of n bytes is 4 * ceil(n / 3) characters; fill the rest of the cap exactly
      const room = FRAME_MAX - base.length;
      const n = Math.floor(room / 4) * 3;
      const bytes = Buffer.alloc(n, 0x61).toString("base64");
      const body = JSON.stringify({ agentDigest: digest, bytes, path: "/workspace/cap.bin", v: 2 });
      expect(body.length).toBeLessThanOrEqual(FRAME_MAX);
      expect(body.length).toBeGreaterThan(FRAME_MAX - 4);
      const r = await agent(c, "root", "file.write", [], frameOf(body));
      expect(okValue(r)).toEqual({ written: n });
    });

    it("refuses a truncated frame and non-canonical JSON", async () => {
      const head = Buffer.alloc(4);
      head.writeUInt32BE(100);
      expect(
        codeOf(await agent(c, "root", "file.stat", [], Buffer.concat([head, Buffer.from("{")]))),
      ).toBe("invalid_frame");
      const d = `"agentDigest":"${digest}"`;
      for (const body of [
        `{ ${d},"path":"/workspace","v":2}`,
        `{"v":2,${d},"path":"/workspace"}`,
        `{${d},"path":"/workspace","path":"/x","v":2}`,
        `{${d},"path":"/workspace"}`,
        `{${d},"path":"/workspace","v":1}`,
        "[]",
      ]) {
        const r = await agent(c, "root", "file.stat", [], frameOf(body));
        expect([body, codeOf(r)]).toEqual([body, "invalid_frame"]);
      }
      expect(codeOf(await sv(c, "file.stat", [], { path: "/workspace", extra: 1 }))).toBe(
        "invalid_frame",
      );
    });

    it("every subcommand refuses a wrong agentDigest before parsing anything else", async () => {
      const junk = { agentDigest: BAD_DIGEST, v: 999, tags: "nope", target: 7, now: "x" };
      for (const [sub, ids] of [
        ["version", []],
        ["settle", []],
        ["harden", []],
        ["kill", ["NOT A TAG"]],
        ["kill.all", []],
        ["exec", ["NOT A TAG"]],
        ["background.start", ["NOT A TAG"]],
        ["proc.verify", ["NOT A TAG"]],
        ["file.commit", ["not-a-uuid/up/etc/passwd"]],
        ["status", ["NOT A TAG"]],
        ["tail", ["NOT A TAG"]],
        ["file.read", []],
        ["skills.sync", []],
        ["file.write", []],
        ["file.stat", []],
        ["list", []],
        ["scan", []],
      ] as [string, string[]][]) {
        const r = await agent(c, "root", sub, ids, frameOf(canonical(junk)));
        expect([sub, codeOf(r)]).toEqual([sub, "agent_digest_mismatch"]);
        const missing = await agent(c, "root", sub, ids, frameOf('{"v":999}'));
        expect([sub, codeOf(missing)]).toEqual([sub, "agent_digest_mismatch"]);
      }
    });
  });

  describe("incarnation and hardening", () => {
    it("only settle creates the incarnation, and non-root calls refuse without it", async () => {
      const c = await startAgentContainer(image, RUN);
      const exists = async () =>
        (await shStatus(c, "root", "test -e /run/cap/incarnation")).code === 0;
      const tag = newTag();
      expect(codeOf(await sv(c, "status", [tag], {}))).toBe("no_incarnation");
      expect(codeOf(await agent(c, "root", "exec", [tag], execFrame("true")))).toBe(
        "no_incarnation",
      );
      expect(
        codeOf(await agent(c, "root", "settle", [], { agentDigest: BAD_DIGEST, now: 1, live: [] })),
      ).toBe("agent_digest_mismatch");
      expect(await exists()).toBe(false);
      expect(codeOf(await agent(c, "root", "harden", [], { agentDigest: digest }))).toBe(
        "no_incarnation",
      );

      const first = okValue<{ incarnation: string }>(
        await agent(c, "root", "settle", [], { agentDigest: digest, now: Date.now(), live: [] }),
      );
      expect(first.incarnation).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-/);
      expect((await sh(c, "root", "stat -c '%U %a' /run/cap /run/cap/incarnation")).trim()).toBe(
        "root 755\nroot 644",
      );
      const again = okValue<{ incarnation: string }>(
        await agent(c, "root", "settle", [], { agentDigest: digest, now: Date.now(), live: [] }),
      );
      expect(again.incarnation).toBe(first.incarnation);

      // settled but not hardened: every non-root run-as subcommand fails closed
      for (const sub of ["exec", "background.start"]) {
        expect([sub, codeOf(await agent(c, "root", sub, [tag], execFrame("true")))]).toEqual([
          sub,
          "not_hardened",
        ]);
      }
      for (const [sub, ids, frame] of [
        ["status", [tag], {}],
        ["tail", [tag], { offset: 0, maxBytes: 100 }],
        ["file.read", [], { path: "/workspace/x", maxBytes: 10 }],
        ["skills.sync", [], { path: "/skills/x", bytes: "" }],
        ["file.write", [], { path: "/workspace/x", bytes: "" }],
        ["file.stat", [], { path: "/workspace" }],
        ["list", [], { path: "/workspace", limit: 10 }],
        ["scan", [], { path: "/workspace" }],
      ] as [string, string[], Record<string, unknown>][]) {
        expect([sub, codeOf(await sv(c, sub, ids, frame))]).toEqual([sub, "not_hardened"]);
      }
      const h1 = await agent(c, "root", "harden", [], { agentDigest: digest });
      const h2 = await agent(c, "root", "harden", [], { agentDigest: digest });
      expect(okValue(h1)).toEqual(okValue(h2));
      expect(okValue(h1)).toEqual({ hardened: true, incarnation: first.incarnation });
      expect(await statusOf(c, tag)).toEqual({ state: "unknown" });
    });

    it("on the plain test image harden is a clean no-op on a read-only root", async () => {
      const c = await startAgentContainer(image, RUN);
      const files = "/etc/passwd /etc/shadow /etc/group /etc/gshadow /etc/pam.d/common-auth";
      const before = await sh(c, "root", `sha256sum ${files}`);
      okValue(await agent(c, "root", "version", [], { agentDigest: digest }));
      okValue(
        await agent(c, "root", "settle", [], { agentDigest: digest, now: Date.now(), live: [] }),
      );
      okValue(await agent(c, "root", "harden", [], { agentDigest: digest }));
      expect(await sh(c, "root", `sha256sum ${files}`)).toBe(before);
      okValue(await agent(c, "root", "version", [], { agentDigest: digest }));
    });

    it("an E2B-style sudo user fails version before harden and passes after it", async () => {
      const e2b = await buildDerivedImage(
        image,
        "e2b-user",
        [
          "apt-get update",
          "apt-get install -y --no-install-recommends sudo",
          "rm -rf /var/lib/apt/lists/*",
          "useradd --uid 1001 --create-home --shell /bin/bash user",
          "passwd -d user",
          "usermod -aG sudo user",
          "echo 'user ALL=(ALL:ALL) NOPASSWD: ALL' > /etc/sudoers.d/user",
          "chmod 0440 /etc/sudoers.d/user",
          "sed -i 's/pam_unix.so$/pam_unix.so nullok/; s/pam_unix.so \\[/pam_unix.so nullok [/' /etc/pam.d/common-auth",
          "grep -q nullok /etc/pam.d/common-auth || sed -i 's/pam_unix.so/pam_unix.so nullok/' /etc/pam.d/common-auth",
        ].join(" && "),
        RUN,
      );
      derived.push(e2b);
      // E2B: writable root, no no-new-privileges (so su and sudo really run setuid)
      const c = await startAgentContainer(e2b, RUN, { readOnly: false, noNewPrivileges: false });
      const toRoot = "su user -c 'sudo -n id -u' </dev/null";
      // the fixture really is the escalation chain the ruling describes
      expect((await shStatus(c, "sandbox", toRoot)).stdout.trim()).toBe("0");

      expect(codeOf(await agent(c, "root", "version", [], { agentDigest: digest }))).toBe(
        "escalation_possible",
      );
      okValue(
        await agent(c, "root", "settle", [], { agentDigest: digest, now: Date.now(), live: [] }),
      );
      const h1 = okValue(await agent(c, "root", "harden", [], { agentDigest: digest }));
      const state = await sh(
        c,
        "root",
        "sha256sum /etc/passwd /etc/shadow /etc/group /etc/sudoers.d/user /etc/pam.d/*",
      );
      const h2 = okValue(await agent(c, "root", "harden", [], { agentDigest: digest }));
      expect(h2).toEqual(h1);
      expect(
        await sh(
          c,
          "root",
          "sha256sum /etc/passwd /etc/shadow /etc/group /etc/sudoers.d/user /etc/pam.d/*",
        ),
      ).toBe(state);
      expect(okValue(await agent(c, "root", "version", [], { agentDigest: digest }))).toMatchObject(
        {
          contract: CONTRACT,
          treeSha256: digest,
        },
      );

      // the chain is closed: no way from the sandbox account to uid 0
      for (const attempt of [
        toRoot,
        "su user -c 'id -u' </dev/null",
        "su root -c 'id -u' </dev/null",
        "sudo -n id -u </dev/null",
      ]) {
        const r = await shStatus(c, "sandbox", attempt);
        expect([attempt, r.stdout.trim()]).not.toEqual([attempt, "0"]);
        expect([attempt, r.code]).not.toEqual([attempt, 0]);
      }
      expect((await sh(c, "root", "getent passwd user | cut -d: -f7")).trim()).toMatch(/nologin$/);
      expect((await sh(c, "root", "getent group sudo | cut -d: -f4")).trim()).toBe("");
      expect((await sh(c, "root", "getent passwd root | cut -d: -f7")).trim()).toBe("/bin/bash");
    });

    it("sandbox in the sudo group fails version before harden and passes after it", async () => {
      const img = await buildDerivedImage(image, "sandbox-sudo", "usermod -aG sudo sandbox", RUN);
      derived.push(img);
      const c = await startAgentContainer(img, RUN, { readOnly: false });
      expect(codeOf(await agent(c, "root", "version", [], { agentDigest: digest }))).toBe(
        "escalation_possible",
      );
      okValue(
        await agent(c, "root", "settle", [], { agentDigest: digest, now: Date.now(), live: [] }),
      );
      okValue(await agent(c, "root", "harden", [], { agentDigest: digest }));
      okValue(await agent(c, "root", "version", [], { agentDigest: digest }));
      expect((await sh(c, "root", "id -nG sandbox")).trim()).toBe("sandbox");
      expect((await sh(c, "root", "getent passwd sandbox | cut -d: -f7")).trim()).toBe("/bin/bash");
    });
  });

  describe("version refuses a violating image", () => {
    const cases: [string, string, string][] = [
      ["group-write", "chmod g+w /opt/cap/init", "agent_tree_invalid"],
      ["symlink", "ln -s /opt/cap/init /opt/cap/link", "agent_tree_invalid"],
      ["owner", "chown 1000 /opt/cap/init", "agent_tree_invalid"],
      ["root-dir", "chmod 0755 /var/lib/capybara/root", "escalation_possible"],
      [
        "sudoers",
        "mkdir -p /etc/sudoers.d && echo 'sandbox ALL=(ALL) ALL' > /etc/sudoers.d/sandbox",
        "escalation_possible",
      ],
      [
        "sudoers-group",
        "mkdir -p /etc/sudoers.d && echo '%sandbox ALL=(ALL) ALL' > /etc/sudoers.d/g",
        "escalation_possible",
      ],
      [
        "setuid",
        "cp /bin/true /usr/local/bin/x && chmod u+s /usr/local/bin/x",
        "escalation_possible",
      ],
      [
        "unlocked-root",
        "usermod -p '$6$salt$4bF5jYGw0uH8bG9k7q1eF0zP3yS9b9Cq0qL3C9hU7mM5.' root",
        "escalation_possible",
      ],
      ["wheel", "groupadd wheel && usermod -aG wheel capybara-svc", "escalation_possible"],
      // L7: every uid-0 account is locked, not only root
      [
        "uid0-alias",
        "useradd -o -u 0 -g 0 -M -s /bin/sh toor && usermod -p '$6$salt$4bF5jYGw0uH8bG9k7q1eF0zP3yS9b9Cq0qL3C9hU7mM5.' toor",
        "escalation_possible",
      ],
      // L7: a pam_permit that grants su on its own
      [
        "su-permit",
        "sed -i '1i auth sufficient pam_permit.so' /etc/pam.d/su",
        "escalation_possible",
      ],
      // L7: a relative @include resolves against the including file
      [
        "sudoers-relative-include",
        "mkdir -p /etc/sudoers.d /etc/sudo-extra && echo 'sandbox ALL=(ALL) ALL' > /etc/sudo-extra/b && echo '@include ../sudo-extra/b' > /etc/sudoers.d/a",
        "escalation_possible",
      ],
      // a jump over requisite pam_deny.so that is not the stock pam_unix shape
      [
        "pam-jump",
        "sed -i 's/success=1 default=ignore/success=2 default=ignore/' /etc/pam.d/common-auth",
        "escalation_possible",
      ],
      // without /etc/pam.d/su, PAM uses /etc/pam.d/other
      [
        "su-missing-other",
        "rm /etc/pam.d/su /etc/pam.d/su-l && printf 'auth sufficient pam_permit.so\\n' > /etc/pam.d/other",
        "escalation_possible",
      ],
      // only Debian's stock auth stack: no other sufficient / done / ok entry
      [
        "pam-succeed-if",
        "sed -i '1i auth sufficient pam_succeed_if.so uid >= 0' /etc/pam.d/su",
        "escalation_possible",
      ],
      [
        "pam-done",
        "sed -i '1i auth [success=done default=ignore] pam_succeed_if.so uid >= 0' /etc/pam.d/common-auth",
        "escalation_possible",
      ],
      // L7: an include that does not resolve fails closed
      [
        "sudoers-missing-include",
        "mkdir -p /etc/sudoers.d && echo '@include /etc/sudo-none' > /etc/sudoers.d/a",
        "escalation_possible",
      ],
    ];
    for (const [name, script, code] of cases) {
      it(name, async () => {
        const img = await buildDerivedImage(image, name, script, RUN);
        derived.push(img);
        const c = await startAgentContainer(img, RUN);
        expect(codeOf(await agent(c, "root", "version", [], { agentDigest: digest }))).toBe(code);
      });
    }

    it("hashes and checks the tree before it reads the frame (I8)", async () => {
      const img = await buildDerivedImage(image, "group-write", "chmod g+w /opt/cap/init", RUN);
      derived.push(img);
      const c = await startAgentContainer(img, RUN);
      const head = Buffer.alloc(4);
      head.writeUInt32BE(FRAME_MAX + 1);
      expect(codeOf(await agent(c, "root", "version", [], head))).toBe("agent_tree_invalid");
      expect(codeOf(await agent(c, "root", "settle", [], Buffer.alloc(0)))).toBe(
        "agent_tree_invalid",
      );
    });
  });

  describe("review fixes", () => {
    const tagMarkers = async (c: string, m: string[]) => {
      const ps = await processesOf(c, [SANDBOX_UID, SVC_UID]);
      return m.filter((x) => ps.some((p) => p.endsWith(x)));
    };
    const verify = (c: string, tag: string, r: Record<string, unknown>) =>
      agent(c, "root", "proc.verify", [tag], {
        agentDigest: digest,
        pid: r.pid,
        startTime: r.startTime,
        bootId: r.bootId,
        incarnation: r.incarnation,
      });

    it("H1: a command cannot stop or kill its root supervisor, and kill finds every escape", async () => {
      const c = await ready();
      const tag = newTag();
      const cmd =
        "kill -STOP $PPID; echo stop=$?; kill -9 $PPID; echo k9=$?; setsid -f sleep 1011; ( setsid sleep 1012 & ); sleep 1013";
      const r = okValue<Record<string, unknown>>(
        await agent(c, "root", "background.start", [tag], execFrame(cmd)),
      );
      const m = ["sleep 1011", "sleep 1012", "sleep 1013"];
      await waitFor(async () => (await tagMarkers(c, m)).length === 3);
      const sup = (await sh(c, "root", `ps -o ruid=,stat= -p ${r.pid}`)).trim().split(/\s+/);
      expect(sup[0]).toBe("0");
      expect(sup[1]?.startsWith("T")).toBe(false);
      const out = (await sv(c, "tail", [tag], { offset: 0, maxBytes: 4096 })).result;
      const text = JSON.stringify(out);
      expect(text).toContain("stop=1");
      expect(text).toContain("k9=1");
      expect(okValue(await verify(c, tag, r))).toEqual({ alive: true });
      const k = okValue(
        await agent(c, "root", "kill", [tag], { agentDigest: digest, tags: [tag] }),
      );
      expect(k).toEqual({ killed: [tag], stopped: [tag] });
      expect(await tagMarkers(c, m)).toEqual([]);
      expect(okValue(await verify(c, tag, r))).toMatchObject({ gone: true });
    });

    it("H1: proc.verify is never gone while an escaped process of the tag lives", async () => {
      const c = await ready();
      const tag = newTag();
      const r = okValue<Record<string, unknown>>(
        await agent(
          c,
          "root",
          "background.start",
          [tag],
          execFrame("setsid -f sleep 1014; exit 0"),
        ),
      );
      await waitFor(async () => (await tagMarkers(c, ["sleep 1014"])).length === 1);
      // the command itself has exited; its setsid escape is still the supervisor's
      expect(okValue(await verify(c, tag, r))).toEqual({ alive: true });
      expect(await statusOf(c, tag)).toMatchObject({ state: "running" });
    });

    it("H1: a supervisor started by the sandbox user refuses the root verbs and gains nothing", async () => {
      const c = await ready();
      for (const sub of ["exec", "background.start", "kill", "settle"]) {
        const r = await agent(
          c,
          "sandbox",
          sub,
          sub === "settle" ? [] : [newTag()],
          execFrame("sleep 1015"),
        );
        expect([sub, codeOf(r)]).toEqual([sub, "wrong_user"]);
      }
      expect(await tagMarkers(c, ["sleep 1015"])).toEqual([]);
    });

    it("H1: settle keeps only the kernel's live tags; other trees and look-alikes die", async () => {
      const c = await ready();
      const keep = newTag();
      const drop = newTag();
      okValue(await agent(c, "root", "background.start", [keep], execFrame("sleep 1021")));
      okValue(await agent(c, "root", "background.start", [drop], execFrame("sleep 1022")));
      // a sandbox process dressed as a supervisor of a live tag
      await docker(
        "exec",
        "-d",
        "--user",
        "sandbox",
        c,
        "perl",
        "-e",
        `$0 = "/usr/bin/python3 -I /opt/cap/supervisor background.start ${keep}"; sleep 1023`,
      );
      await waitFor(async () => (await tagMarkers(c, ["sleep 1021", "sleep 1022"])).length === 2);
      await waitFor(async () =>
        (await processesOf(c, [SANDBOX_UID])).some((p) => p.includes(keep)),
      );
      okValue(
        await agent(c, "root", "settle", [], {
          agentDigest: digest,
          now: Date.now(),
          live: [keep],
        }),
      );
      expect(await tagMarkers(c, ["sleep 1021", "sleep 1022"])).toEqual(["sleep 1021"]);
      expect(
        (await processesOf(c, [SANDBOX_UID])).some(
          (p) => p.includes("perl") || p.includes(`start ${keep}`),
        ),
      ).toBe(false);
      expect(await statusOf(c, drop)).toMatchObject({ state: "exited", exitCode: null });
    });

    it("M2: forged far-future records move no watermark and wipe no tombstone", async () => {
      const c = await ready();
      const stoppedTags = [newTag(), newTag()];
      okValue(
        await agent(c, "root", "kill", stoppedTags, { agentDigest: digest, tags: stoppedTags }),
      );
      expect((await shStatus(c, "sandbox", "touch /var/lib/capybara/cmd/x")).code).not.toBe(0);
      await sh(
        c,
        "sandbox",
        `python3 -I -c '
import os, uuid
t = int(__import__("time").time() * 1000) + 10 * 365 * 86400000
for d in ("/tmp/bg", "/workspace/.forged"):
    os.makedirs(d, exist_ok=True)
    for i in range(4097):
        h = "%012x" % (t + i)
        u = uuid.uuid4().hex
        tag = "%s-%s-7%s-8%s-%s" % (h[:8], h[8:], u[:3], u[3:6], u[6:18])
        open(os.path.join(d, tag + ".exit"), "w").write("{\\"code\\":0,\\"retainUntilMs\\":0}")
'`,
      );
      const tombs = await sh(c, "root", "ls /var/lib/capybara/stops");
      okValue(
        await agent(c, "root", "settle", [], { agentDigest: digest, now: Date.now(), live: [] }),
      );
      expect(
        (await shStatus(c, "root", "test -e /var/lib/capybara/stops/watermark")).code,
      ).not.toBe(0);
      expect(await sh(c, "root", "ls /var/lib/capybara/stops")).toBe(tombs);
      for (const t of stoppedTags) expect(await statusOf(c, t)).toMatchObject({ state: "exited" });
      const fresh = newTag();
      expect(okValue(await agent(c, "root", "exec", [fresh], execFrame("true")))).toMatchObject({
        accepted: true,
      });
    });

    it("L4: a symlinked spool directory is refused and nothing is written through it", async () => {
      const c = await ready();
      await sh(c, "sandbox", "mkdir -p /workspace/spoolx");
      await sh(
        c,
        "root",
        "rm -rf /var/lib/capybara/cmd/spool && ln -s /workspace/spoolx /var/lib/capybara/cmd/spool",
      );
      const r = await agent(c, "root", "exec", [newTag()], execFrame("echo through"));
      expect(codeOf(r)).toBe("invalid_state");
      expect((await sh(c, "root", "ls -A /workspace/spoolx")).trim()).toBe("");
    });

    it("L5: harden writes no record while escalation is possible", async () => {
      const img = await buildDerivedImage(
        image,
        "setuid",
        "cp /bin/true /usr/local/bin/x && chmod u+s /usr/local/bin/x",
        RUN,
      );
      derived.push(img);
      const c = await startAgentContainer(img, RUN);
      okValue(
        await agent(c, "root", "settle", [], { agentDigest: digest, now: Date.now(), live: [] }),
      );
      expect(codeOf(await agent(c, "root", "harden", [], { agentDigest: digest }))).toBe(
        "escalation_possible",
      );
      expect(
        (
          await shStatus(
            c,
            "root",
            "test -e /run/cap/hardened -o -e /var/lib/capybara/root/hardened",
          )
        ).code,
      ).not.toBe(0);
      expect(codeOf(await sv(c, "status", [newTag()], {}))).toBe("not_hardened");
    });

    const settleOn = (c: string) =>
      agent(c, "root", "settle", [], { agentDigest: digest, now: Date.now(), live: [] });
    const versionOf = (c: string) => agent(c, "root", "version", [], { agentDigest: digest });

    it("L6: version does not walk /workspace and still counts setuid files elsewhere", async () => {
      const c = await startAgentContainer(image, RUN, { readOnly: false });
      okValue(await settleOn(c));
      okValue(await agent(c, "root", "harden", [], { agentDigest: digest }));
      // a root setuid file on the workspace volume: settle's walk owns it, version skips it
      await sh(c, "sandbox", "cp /bin/true /workspace/rootsuid");
      await sh(c, "root", "chown root /workspace/rootsuid && chmod u+s /workspace/rootsuid");
      expect(okValue(await versionOf(c))).toMatchObject({ workspaceChecked: true });
      // a nosuid tmpfs is not walked
      await sh(c, "root", "cp /bin/true /tmp/rootsuid && chmod u+s /tmp/rootsuid");
      okValue(await versionOf(c));
      // the root file system allows setuid and stays walked on every version
      await sh(c, "root", "cp /bin/true /var/tmp/rootsuid && chmod u+s /var/tmp/rootsuid");
      expect(codeOf(await versionOf(c))).toBe("escalation_possible");
    });

    it("L6: settle refuses a root-owned setuid file in /workspace", async () => {
      const c = await startAgentContainer(image, RUN);
      await sh(c, "sandbox", "mkdir -p /workspace/d && cp /bin/true /workspace/d/s");
      await sh(c, "root", "chown root /workspace/d/s && chmod u+s /workspace/d/s");
      expect(codeOf(await settleOn(c))).toBe("escalation_possible");
      expect(codeOf(await agent(c, "root", "harden", [], { agentDigest: digest }))).toBe(
        "escalation_possible",
      );
      expect(okValue(await versionOf(c))).toMatchObject({ workspaceChecked: false });
      await sh(c, "sandbox", "rm /workspace/d/s");
      okValue(await settleOn(c));
      okValue(await agent(c, "root", "harden", [], { agentDigest: digest }));
      expect(okValue(await versionOf(c))).toMatchObject({ workspaceChecked: true });
    });

    it("L6: the workspace walk runs once per incarnation, not on every settle", async () => {
      const c = await ready();
      await sh(c, "sandbox", "cp /bin/true /workspace/later");
      await sh(c, "root", "chown root /workspace/later && chmod u+s /workspace/later");
      // the same incarnation was walked already
      okValue(await settleOn(c));
      expect(okValue(await versionOf(c))).toMatchObject({ workspaceChecked: true });
      // a restart is a new incarnation (/run/cap is a tmpfs): the walk runs again
      await docker("restart", "-t", "1", c);
      expect(okValue(await versionOf(c))).toMatchObject({ workspaceChecked: false });
      expect(codeOf(await settleOn(c))).toBe("escalation_possible");
    });

    it("L7: supplementary groups and pam_rootok fail version until harden removes them", async () => {
      const img = await buildDerivedImage(
        image,
        "groups-rootok",
        "usermod -aG disk sandbox && usermod -aG shadow capybara-svc && sed -i '1i auth sufficient pam_rootok.so' /etc/pam.d/su",
        RUN,
      );
      derived.push(img);
      const c = await startAgentContainer(img, RUN, { readOnly: false });
      const v1 = await agent(c, "root", "version", [], { agentDigest: digest });
      expect(codeOf(v1)).toBe("escalation_possible");
      okValue(
        await agent(c, "root", "settle", [], { agentDigest: digest, now: Date.now(), live: [] }),
      );
      okValue(await agent(c, "root", "harden", [], { agentDigest: digest }));
      okValue(await agent(c, "root", "version", [], { agentDigest: digest }));
      expect((await sh(c, "root", "id -G sandbox; id -G capybara-svc")).trim()).toBe("1000\n1100");
      expect(await sh(c, "root", "grep -v '^#' /etc/pam.d/su")).not.toContain("pam_rootok");
    });

    it("ptrace: no sandbox process can seize a sandbox-work dispatcher from its spawn on", async () => {
      const c = await ready();
      // a tight loop as the sandbox user: PTRACE_SEIZE and PTRACE_ATTACH on every dispatcher
      await docker(
        "exec",
        "-d",
        "--user",
        "sandbox",
        c,
        "python3",
        "-I",
        "-c",
        `
import ctypes, json, os
libc = ctypes.CDLL(None, use_errno=True)
libc.ptrace.argtypes = [ctypes.c_long, ctypes.c_long, ctypes.c_void_p, ctypes.c_void_p]
seen, sandbox, won = set(), set(), []
while not os.path.exists("/tmp/stop-attack"):
    for name in os.listdir("/proc"):
        if not name.isdigit():
            continue
        pid = int(name)
        try:
            argv = open("/proc/%d/cmdline" % pid, "rb").read()
            uid = [l for l in open("/proc/%d/status" % pid) if l.startswith("Uid:")][0].split()[1]
        except OSError:
            continue
        if b"/opt/cap/supervisor" not in argv or b"status" not in argv:
            continue
        seen.add(pid)
        if uid == "1000":
            sandbox.add(pid)
        for req in (0x4206, 16):
            if libc.ptrace(req, pid, None, None) == 0:
                won.append(pid)
                libc.ptrace(17, pid, None, None)
json.dump({"seen": len(seen), "sandbox": len(sandbox), "won": won}, open("/tmp/attack.tmp", "w"))
os.rename("/tmp/attack.tmp", "/tmp/attack.json")
`,
      );
      for (let i = 0; i < 40; i++) {
        expect(await statusOf(c, newTag())).toEqual({ state: "unknown" });
      }
      await sh(c, "root", "touch /tmp/stop-attack");
      await waitFor(async () => (await shStatus(c, "root", "test -e /tmp/attack.json")).code === 0);
      const res = JSON.parse(await sh(c, "root", "cat /tmp/attack.json"));
      expect(res.seen).toBeGreaterThan(0);
      expect(res.won).toEqual([]);
    });

    it("ptrace: the probe's attacks reach a dumpable sandbox target, and version passes", async () => {
      // test-only layer: a deliberately dumpable sandbox-uid target outside /opt/cap; it allows
      // any tracer (PR_SET_PTRACER_ANY) so Yama 1 hosts (CI) do not block the non-ancestor
      // attacks either (without Yama the prctl fails harmlessly)
      const img = await buildDerivedImage(
        image,
        "dumpable-target",
        [
          "mkdir -p /usr/local/libexec/capybara-test",
          `printf '%s\\n' 'import ctypes, json, os, sys, time' 'buf = ctypes.create_string_buffer(b"capybara-test-target", 64)' 'ctypes.CDLL(None).prctl(0x59616D61, ctypes.c_ulong(2**64 - 1), 0, 0, 0)' 'json.dump({"pid": os.getpid(), "addr": ctypes.addressof(buf), "size": 64}, open(sys.argv[1] + ".tmp", "w"))' 'os.rename(sys.argv[1] + ".tmp", sys.argv[1])' 'time.sleep(600)' > ${DUMPABLE_TARGET}`,
          `chmod 0755 ${DUMPABLE_TARGET}`,
        ].join(" && "),
        RUN,
      );
      derived.push(img);
      const c = await ready(img);
      await docker(
        "exec",
        "-d",
        "--user",
        "sandbox",
        c,
        "python3",
        "-I",
        DUMPABLE_TARGET,
        "/tmp/t.json",
      );
      await waitFor(async () => (await shStatus(c, "root", "test -e /tmp/t.json")).code === 0);
      const attacks = await sh(
        c,
        "sandbox",
        `python3 -I -c '
import importlib.machinery as m, importlib.util as u, json
loader = m.SourceFileLoader("cap", "/opt/cap/supervisor")
mod = u.module_from_spec(u.spec_from_loader("cap", loader))
loader.exec_module(mod)
t = json.load(open("/tmp/t.json"))
print(json.dumps(mod.ptrace_attempts(t["pid"], t["addr"], t["size"])))
'`,
      );
      // red: every attack the probe makes succeeds against a dumpable target
      expect(JSON.parse(attacks)).toEqual(["ptrace", "process_vm_readv", "mem", "environ"]);
      // green: the probe's own target is non-dumpable, so version and harden pass
      okValue(await agent(c, "root", "version", [], { agentDigest: digest }));
      okValue(await agent(c, "root", "harden", [], { agentDigest: digest }));
    });

    it("ptrace: the production image has no dumpable-target helper and no fault hook", async () => {
      const c = await startAgentContainer(image, RUN);
      expect((await shStatus(c, "root", `test -e ${DUMPABLE_TARGET}`)).code).not.toBe(0);
      expect((await shStatus(c, "root", "test -e /usr/local/libexec/capybara-test")).code).not.toBe(
        0,
      );
      const src = await readFile(`${AGENT_SOURCE_DIR}/supervisor`, "utf8");
      expect(src).not.toMatch(/PR_SET_DUMPABLE,\s*1/);
      expect(src).not.toMatch(/\bfaults?\b/i);
      expect(src).not.toMatch(/\bTEST_|_TEST\b/);
      expect(src).not.toContain("capybara-test");
    });

    it("spools: root:sandbox 0640 in a 0750 directory; capybara-svc cannot read them", async () => {
      const c = await ready();
      const tag = newTag();
      okValue(await agent(c, "root", "exec", [tag], execFrame("echo spooled")));
      await waitExited(c, tag);
      expect(
        (
          await sh(
            c,
            "root",
            `stat -c '%U:%G %a' /var/lib/capybara/cmd/spool /var/lib/capybara/cmd/spool/${tag}.spool`,
          )
        ).trim(),
      ).toBe("root:sandbox 750\nroot:sandbox 640");
      expect(
        (await shStatus(c, "capybara-svc", `cat /var/lib/capybara/cmd/spool/${tag}.spool`)).code,
      ).not.toBe(0);
      expect((await tailAll(c, tag)).stdout).toBe("spooled\n");
    });

    it("settle kills a supervisor caught mid-launch, live tag or not", async () => {
      const c = await ready();
      const tag = newTag();
      const find = async () =>
        (
          await shStatus(
            c,
            "root",
            `pgrep -u root -f '^/usr/bin/python3 -I /opt/cap/supervisor background.start ${tag}'`,
          )
        ).stdout.trim();
      await docker(
        "exec",
        "-d",
        "--user",
        "root",
        c,
        "sh",
        "-c",
        `sleep 1040 | /opt/cap/supervisor background.start ${tag}`,
      );
      await waitFor(async () => (await find()) !== "");
      okValue(
        await agent(c, "root", "settle", [], { agentDigest: digest, now: Date.now(), live: [tag] }),
      );
      expect(await find()).toBe("");
    });

    it("settle fails closed with processes_remain while supervisors keep appearing", async () => {
      const c = await ready();
      // Keep each real dispatcher blocked on its input pipe. Replace it synchronously
      // after each kill so the next scan always sees a fresh PID, even on a busy runner.
      const out = await withModule(
        c,
        `
import signal, subprocess
def start():
    return subprocess.Popen([mod.SUPERVISOR_PATH, "background.start", "${newTag()}"],
                            stdin=subprocess.PIPE, stdout=subprocess.DEVNULL)
child = start()
kill = mod.kill_any_supervisor
rounds = 0
def replace(pid, arg, snap):
    global child, rounds
    if pid != child.pid or not kill(pid, arg, snap) or child.wait() != -signal.SIGKILL:
        raise RuntimeError("settle did not kill the current dispatcher")
    rounds += 1
    child = start()
    return True
mod.kill_any_supervisor = replace
ctx = mod.Ctx()
ctx.frame = {"now": ${Date.now()}, "live": []}
try:
    mod.sub_settle(ctx)
except mod.Refusal as e:
    assert rounds == 3, rounds
    print(e.code)
finally:
    child.stdin.close()
    child.wait()
`,
      );
      expect(out.trim()).toBe("processes_remain");
      okValue(
        await agent(c, "root", "settle", [], { agentDigest: digest, now: Date.now(), live: [] }),
      );
    });

    it("setid files of sandbox or capybara-svc fail version too", async () => {
      const c = await startAgentContainer(image, RUN, { readOnly: false });
      okValue(await versionOf(c));
      await sh(c, "sandbox", "cp /bin/true /var/tmp/s && chmod u+s /var/tmp/s");
      expect(codeOf(await versionOf(c))).toBe("escalation_possible");
      await sh(c, "sandbox", "rm /var/tmp/s");
      await sh(c, "capybara-svc", "cp /bin/true /var/tmp/g && chmod g+s /var/tmp/g");
      expect(codeOf(await versionOf(c))).toBe("escalation_possible");
      await sh(c, "capybara-svc", "rm /var/tmp/g");
      okValue(await versionOf(c));
    });

    it("a command finds an npm-global tool through the base PATH", async () => {
      const c = await ready();
      await sh(
        c,
        "sandbox",
        "mkdir -p /workspace/.cache/npm-global/bin && printf '#!/bin/sh\\necho found\\n' > /workspace/.cache/npm-global/bin/captool && chmod +x /workspace/.cache/npm-global/bin/captool",
      );
      const tag = newTag();
      okValue(await agent(c, "root", "exec", [tag], execFrame("captool")));
      await waitExited(c, tag);
      expect((await tailAll(c, tag)).stdout).toBe("found\n");
    });

    it("a frame PATH comes first and the base PATH is appended", async () => {
      const c = await ready();
      const tag = newTag();
      okValue(
        await agent(
          c,
          "root",
          "exec",
          [tag],
          execFrame('echo "$PATH"', { env: { PATH: "/opt/first:/opt/second" } }),
        ),
      );
      await waitExited(c, tag);
      expect((await tailAll(c, tag)).stdout).toBe(`/opt/first:/opt/second:${BASE_PATH}\n`);
    });

    it("commands get a fixed base environment, never the dispatcher's own", async () => {
      const c = await ready();
      const tag = newTag();
      okValue(
        await agent(
          c,
          "root",
          "exec",
          [tag],
          execFrame(`echo "\${ROOT_SECRET-unset}|$HOME|$PATH|$LANG|$FOO"`, { env: { FOO: "bar" } }),
          { ROOT_SECRET: "x" },
        ),
      );
      await waitExited(c, tag);
      expect((await tailAll(c, tag)).stdout).toBe(`unset|/workspace|${BASE_PATH}|C.UTF-8|bar\n`);
    });

    it("a stopped output opener times out with open_timeout and is killed", async () => {
      const c = await ready();
      const tag = newTag();
      // background.start through the real path, the supervisor loaded as a module: the dropped
      // opener stops itself (as a sandbox SIGSTOP would) before it opens the output file
      const frame = JSON.stringify({
        ...execFrame("echo never", {
          background: {
            outputPath: "/workspace/out/never.log",
            retainUntilMs: Date.now() + 3_600_000,
          },
        }),
        v: 2,
      });
      const r = await shStatus(
        c,
        "root",
        `timeout 60 python3 -I -c '
import importlib.machinery as m, importlib.util as u, json, os, signal, time
loader = m.SourceFileLoader("cap", "/opt/cap/supervisor")
mod = u.module_from_spec(u.spec_from_loader("cap", loader))
loader.exec_module(mod)
mod.prctl(4, 0)
real = mod.open_target
def stopped(path, exclusive=False):
    open("/tmp/stopped-opener", "w").write(str(os.getpid()))
    os.kill(os.getpid(), signal.SIGSTOP)
    return real(path, exclusive)
mod.open_target = stopped
ctx = mod.Ctx()
ctx.ids = ["${tag}"]
ctx.frame = json.loads(${JSON.stringify(frame).replace(/'/g, "")})
ctx.incarnation = mod.current_incarnation()
t = time.monotonic()
try:
    mod.sub_exec(ctx, background=True)
    print("accepted")
except mod.Refusal as e:
    print(e.code, time.monotonic() - t >= mod.OPEN_DEADLINE_S)
'`,
      );
      expect([r.code, r.stdout.trim()]).toEqual([0, "open_timeout True"]);
      const pid = (await sh(c, "root", "cat /tmp/stopped-opener")).trim();
      expect((await shStatus(c, "root", `test -e /proc/${pid}/status`)).code).not.toBe(0);
      expect(await statusOf(c, tag)).toEqual({ state: "unknown" });
    });

    /** Loads the supervisor as a module (nothing runs) and runs `body` as root in the container. */
    const withModule = (c: string, body: string) =>
      sh(
        c,
        "root",
        `python3 -I -c '
import importlib.machinery as m, importlib.util as u, json, os
loader = m.SourceFileLoader("cap", "/opt/cap/supervisor")
mod = u.module_from_spec(u.spec_from_loader("cap", loader))
loader.exec_module(mod)
${body}
'`,
      );

    it("a stopped dropped child ends the relay with relay_timeout", async () => {
      const c = await ready();
      // a sandbox SIGSTOP on the dropped child before it replies (forced inside the child, so
      // the interleaving does not depend on a race against the work)
      const r = await shStatus(
        c,
        "root",
        `timeout 30 python3 -I -c '
import importlib.machinery as m, importlib.util as u, os, signal, time
loader = m.SourceFileLoader("cap", "/opt/cap/supervisor")
mod = u.module_from_spec(u.spec_from_loader("cap", loader))
loader.exec_module(mod)
mod.prctl(4, 0)
def stopped(ctx):
    open("/tmp/stopped-child", "w").write(str(os.getpid()))
    os.kill(os.getpid(), signal.SIGSTOP)
    return {}
t = time.monotonic()
try:
    mod.run_dropped(None, "status", stopped, "sandbox")
except mod.Refusal as e:
    print(e.code, round(time.monotonic() - t) >= mod.RELAY_DEADLINE_S)
'`,
      );
      expect([r.code, r.stdout.trim()]).toEqual([0, "relay_timeout True"]);
      const pid = (await sh(c, "root", "cat /tmp/stopped-child")).trim();
      expect((await shStatus(c, "root", `test -e /proc/${pid}/status`)).code).not.toBe(0);
    });

    it("a relayed reply must be one canonical frame without duplicate keys", async () => {
      const c = await ready();
      const out = await withModule(
        c,
        `
def code(body):
    data = len(body).to_bytes(4, "big") + body
    try:
        mod.relay_reply(data)
        return "ok"
    except mod.Refusal as r:
        return r.code
print(json.dumps([
    code(b"{\\"ok\\":true,\\"t\\":\\"result\\",\\"value\\":1}"),
    code(b"{\\"ok\\":true,\\"ok\\":false,\\"t\\":\\"result\\",\\"value\\":1}"),
    code(b"{\\"t\\":\\"result\\",\\"ok\\":true,\\"value\\":1}"),
]))`,
      );
      expect(JSON.parse(out)).toEqual(["ok", "relay_invalid", "relay_invalid"]);
    });

    it("a drop leaves the process non-dumpable even where a credential change re-enables it", async () => {
      const c = await ready();
      // simulate fs.suid_dumpable = 1: every setresuid leaves the process dumpable
      const out = await withModule(
        c,
        `
import ctypes, pwd
real = os.setresuid
def resetting(*a):
    real(*a)
    mod.libc.prctl(4, 1, 0, 0, 0)
os.setresuid = resetting
def dumpable_after(fn):
    r, w = os.pipe()
    pid = os.fork()
    if pid == 0:
        try:
            fn()
            os.write(w, str(mod.libc.prctl(3, 0, 0, 0, 0)).encode())
        finally:
            os._exit(0)
    os.close(w)
    v = os.read(r, 16).decode()
    os.waitpid(pid, 0)
    return v
pw = pwd.getpwnam("sandbox")
print(json.dumps([
    dumpable_after(lambda: mod.drop_to("sandbox")),
    dumpable_after(mod.command_child(pw.pw_uid, pw.pw_gid, "sandbox", "/workspace")),
]))`,
      );
      expect(JSON.parse(out)).toEqual(["0", "0"]);
    });

    /** `withModule` bounded: a hang shows as exit 124 instead of blocking the suite. */
    const boundedModule = (c: string, body: string) =>
      shStatus(
        c,
        "root",
        `timeout 30 python3 -I -c '
import importlib.machinery as m, importlib.util as u, json, os, signal, sys, time
loader = m.SourceFileLoader("cap", "/opt/cap/supervisor")
mod = u.module_from_spec(u.spec_from_loader("cap", loader))
loader.exec_module(mod)
${body}
'`,
      );

    it("the relay returns the reply of a child stopped after writing it", async () => {
      const c = await ready();
      // the dropped child writes its frame, then a sandbox SIGSTOP lands before it exits: with
      // its end of the pipe still open, and after closing it
      for (const close of ["False", "True"]) {
        const r = await boundedModule(
          c,
          `
real = mod.send_result
def stopped_after(ok, payload):
    real(ok, payload)
    if ${close}:
        os.close(1)
    os.kill(os.getpid(), signal.SIGSTOP)
mod.send_result = stopped_after
mod.prctl(4, 0)
t = time.monotonic()
try:
    mod.run_dropped(None, "status", lambda ctx: {"state": "unknown"}, "sandbox")
except SystemExit as e:
    sys.stderr.write("exit=%s seconds=%.1f\\n" % (e.code, time.monotonic() - t))
    assert time.monotonic() - t < 5, "the relay waited for the stopped child"
`,
        );
        expect([close, r.code]).toEqual([close, 0]);
        expect(r.stdout).toContain('{"ok":true,"t":"result","value":{"state":"unknown"}}');
      }
    });

    it("the output opener returns its descriptor when stopped after handing it over", async () => {
      const c = await ready();
      const r = await boundedModule(
        c,
        `
real = mod.socket.send_fds
def stopped_after(*a):
    real(*a)
    os.kill(os.getpid(), signal.SIGSTOP)
mod.socket.send_fds = stopped_after
fd = mod.open_as("sandbox", "/workspace/opened/out.log")
print("fd", fd >= 0)
`,
      );
      expect(r.code).toBe(0);
      expect(r.stdout.trim()).toBe("fd True");
    });

    it("the ptrace probe ends when a sandbox process stops its target or its prober", async () => {
      const c = await ready();
      const r = await boundedModule(
        c,
        `
real = mod.ptrace_attempts
out = []
# the prober stops the target (a sandbox process may), then answers
def stop_target(pid, addr, size):
    os.kill(pid, signal.SIGSTOP)
    return []
mod.ptrace_attempts = stop_target
mod.ptrace_probe()
out.append("target-stopped:ok")
# the prober is stopped before it answers
def stop_self(pid, addr, size):
    os.kill(os.getpid(), signal.SIGSTOP)
    return []
mod.ptrace_attempts = stop_self
try:
    mod.ptrace_probe()
    out.append("prober-stopped:ok")
except mod.Refusal as e:
    out.append("prober-stopped:" + e.code)
print(json.dumps(out))
`,
      );
      expect(r.code).toBe(0);
      expect(JSON.parse(r.stdout)).toEqual(["target-stopped:ok", "prober-stopped:ptrace_possible"]);
    });

    it("an exec refuses too_old when a settle raised the watermark after its first check", async () => {
      const c = await ready();
      const tag = newTag();
      const mark = "/var/lib/capybara/stops/watermark";
      // a FIFO watermark makes every read of it wait for the next value written
      await sh(c, "root", `rm -f ${mark} && mkfifo -m 0644 ${mark}`);
      const pending = agent(c, "root", "exec", [tag], execFrame("echo never"));
      // first check: below the tag
      await sh(c, "root", `printf '{"ms":1}' > ${mark}`);
      // a settle raises it over the tag before the exec's record is final
      const raised = tagTime(tag) + 1;
      await shStatus(c, "root", `timeout 10 sh -c 'printf "{\\"ms\\":${raised}}" > ${mark}'`);
      const r = await pending;
      await sh(c, "root", `rm -f ${mark} && printf '{"ms":${raised}}' > ${mark}`);
      expect(codeOf(r)).toBe("too_old");
      expect(await statusOf(c, tag)).toEqual({ state: "too_old" });
    });

    it("settle sweeps tombstones at or below the watermark and keeps the newer ones", async () => {
      const c = await ready();
      const now = Date.now();
      const old1 = tagAt(now - 3 * 3_600_000);
      const old2 = tagAt(now - 2 * 3_600_000);
      const mark = now - 90 * 60_000;
      const above = tagAt(now - 3_600_000);
      okValue(
        await agent(c, "root", "kill", [old1, old2, above], {
          agentDigest: digest,
          tags: [old1, old2, above],
        }),
      );
      await sh(c, "root", `printf '{"ms":${mark}}' > /var/lib/capybara/stops/watermark`);
      okValue(await settleOn(c));
      const tombs = (await sh(c, "root", "ls /var/lib/capybara/stops")).trim().split("\n").sort();
      expect(tombs).toEqual([`${above}.stopped`, "watermark"].sort());
      // a swept tag stays dead: kill still answers stopped, without a new tombstone
      expect(
        okValue(await agent(c, "root", "kill", [old1], { agentDigest: digest, tags: [old1] })),
      ).toEqual({ killed: [], stopped: [old1] });
      expect(
        (await shStatus(c, "root", `test -e /var/lib/capybara/stops/${old1}.stopped`)).code,
      ).not.toBe(0);
      expect(await statusOf(c, old1)).toEqual({ state: "too_old" });
      expect(codeOf(await agent(c, "root", "exec", [old1], execFrame("true")))).toBe("too_old");
      expect(await statusOf(c, above)).toMatchObject({ state: "exited" });
    });
  });

  describe("commands", () => {
    let c: string;
    beforeAll(async () => {
      c = await ready();
    });

    it("exec runs detached; status and tail read the output and exit back", async () => {
      const tag = newTag();
      const r = okValue<Record<string, unknown>>(
        await agent(
          c,
          "root",
          "exec",
          [tag],
          execFrame("echo out; echo err >&2; echo $FOO $CAPYBARA_EXEC; exit 3", {
            env: { FOO: "bar" },
          }),
        ),
      );
      expect(r).toMatchObject({ accepted: true });
      expect(Object.keys(r).sort()).toEqual(
        ["accepted", "bootId", "incarnation", "pid", "startTime", "startedAt"].sort(),
      );
      const s = await waitExited(c, tag);
      expect(s).toMatchObject({ state: "exited", exitCode: 3 });
      const t = await tailAll(c, tag);
      expect(t).toMatchObject({ stdout: `out\nbar ${tag}\n`, stderr: "err\n", done: true });

      // a repeated tag starts nothing
      const again = okValue<Record<string, unknown>>(
        await agent(c, "root", "exec", [tag], execFrame("echo twice")),
      );
      expect(again).toMatchObject({ accepted: false, pid: r.pid, startTime: r.startTime });
      expect((await tailAll(c, tag)).stdout).not.toContain("twice");

      // a verified identity: alive while it runs, gone with proof after
      const v = okValue<Record<string, unknown>>(
        await agent(c, "root", "proc.verify", [tag], {
          agentDigest: digest,
          pid: r.pid,
          startTime: r.startTime,
          bootId: r.bootId,
          incarnation: r.incarnation,
        }),
      );
      expect(v).toMatchObject({ gone: true });
    });

    it("the timeout ends the command and is reported", async () => {
      const tag = newTag();
      okValue(await agent(c, "root", "exec", [tag], execFrame("sleep 30", { timeoutMs: 300 })));
      expect(await waitExited(c, tag)).toEqual(
        expect.objectContaining({ state: "exited", exitCode: null, timedOut: true }),
      );
    });

    it("maxOutputBytes truncates the spool, and tail never splits a UTF-8 character", async () => {
      const tag = newTag();
      okValue(
        await agent(
          c,
          "root",
          "exec",
          [tag],
          execFrame("printf 'ab\\xe4\\xb8\\xadc'; head -c 5000 /dev/zero", { maxOutputBytes: 100 }),
        ),
      );
      await waitExited(c, tag);
      const first = okValue<{ chunks: { text: string }[]; next: number }>(
        await sv(c, "tail", [tag], { offset: 0, maxBytes: 4 }),
      );
      expect(first.chunks.map((x) => x.text).join("")).toBe("ab");
      expect(first.next).toBe(2);
      const t = await tailAll(c, tag, 4);
      expect(t.stdout.startsWith("ab中c")).toBe(true);
      expect(Buffer.byteLength(t.stdout)).toBe(100);
      expect(t.truncated).toBe(true);
    });

    it("background.start writes the retained output file and repeats idempotently", async () => {
      const tag = newTag();
      const frame = execFrame("echo kept", {
        background: {
          outputPath: `/workspace/.out/${tag}.log`,
          retainUntilMs: Date.now() + 60_000,
        },
      });
      const first = okValue<{ accepted: boolean; startedAt: string }>(
        await agent(c, "root", "background.start", [tag], frame),
      );
      expect(first.accepted).toBe(true);
      await waitExited(c, tag);
      expect(await sh(c, "sandbox", `cat /workspace/.out/${tag}.log`)).toBe("kept\n");
      const again = okValue<{ accepted: boolean; startedAt: string }>(
        await agent(c, "root", "background.start", [tag], frame),
      );
      expect(again).toMatchObject({ accepted: false, startedAt: first.startedAt });
    });

    it("refuses a future tag, a non-UUIDv7 tag and a tag at or under the watermark", async () => {
      const future = deviceExecTag(Date.now() + CLOCK_SKEW_MS + 60_000, randomUUID());
      expect(codeOf(await agent(c, "root", "exec", [future], execFrame("true")))).toBe(
        "future_tag",
      );
      expect(codeOf(await agent(c, "root", "exec", [randomUUID()], execFrame("true")))).toBe(
        "invalid_argument",
      );
      const old = deviceExecTag(Date.now() - 3_600_000, randomUUID());
      const c2 = await ready();
      await sh(
        c2,
        "root",
        `printf '{"ms":${Date.now() - 60_000}}' > /var/lib/capybara/stops/watermark`,
      );
      expect(await statusOf(c2, old)).toEqual({ state: "too_old" });
      expect(codeOf(await agent(c2, "root", "exec", [old], execFrame("true")))).toBe("too_old");
      expect(await statusOf(c2, newTag())).toEqual({ state: "unknown" });
    });

    it("kill tombstones an unseen tag: it never starts", async () => {
      const tag = newTag();
      const k = okValue(
        await agent(c, "root", "kill", [tag], { agentDigest: digest, tags: [tag] }),
      );
      expect(k).toEqual({ killed: [], stopped: [tag] });
      expect(codeOf(await agent(c, "root", "exec", [tag], execFrame("true")))).toBe("stopped");
      expect(await statusOf(c, tag)).toMatchObject({ state: "exited", exitCode: null });
    });
  });

  describe("process finding", () => {
    // an `env -i` grandchild, a double-forked setsid process, and the command itself
    const tree = "env -i /bin/sh -c 'sleep 1001 & wait' & ( setsid sleep 1002 & ) ; sleep 1003";
    const markers = ["sleep 1001", "sleep 1002", "sleep 1003"];
    const running = async (c: string, m: string[]) => {
      const ps = await processesOf(c, [SANDBOX_UID, SVC_UID]);
      return m.filter((x) => ps.some((p) => p.endsWith(x)));
    };

    it("kill ends the tag's whole tree, escapes included, before it says stopped", async () => {
      const c = await ready();
      const tag = newTag();
      const r = okValue<Record<string, unknown>>(
        await agent(c, "root", "background.start", [tag], execFrame(tree)),
      );
      await waitFor(async () => (await running(c, markers)).length === 3);
      const alive = okValue(
        await agent(c, "root", "proc.verify", [tag], {
          agentDigest: digest,
          pid: r.pid,
          startTime: r.startTime,
          bootId: r.bootId,
          incarnation: r.incarnation,
        }),
      );
      expect(alive).toEqual({ alive: true });
      const k = okValue(
        await agent(c, "root", "kill", [tag], { agentDigest: digest, tags: [tag] }),
      );
      expect(k).toEqual({ killed: [tag], stopped: [tag] });
      expect(await running(c, markers)).toEqual([]);
      expect(await statusOf(c, tag)).toMatchObject({ state: "exited", exitCode: null });
      const gone = okValue<Record<string, unknown>>(
        await agent(c, "root", "proc.verify", [tag], {
          agentDigest: digest,
          pid: r.pid,
          startTime: r.startTime,
          bootId: r.bootId,
          incarnation: r.incarnation,
        }),
      );
      expect(gone).toMatchObject({ gone: true });
    });

    it.each(["snapshot-first", "exit-first"] as const)(
      "counts a live tag once across the stop marker (%s)",
      async (order) => {
        const c = await ready();
        const tag = newTag();
        const done = newTag();
        const unseen = newTag();
        const tags = [tag, done, unseen];
        okValue(await agent(c, "root", "exec", [done], execFrame("true")));
        expect(await waitExited(c, done)).toMatchObject({ exitCode: 0 });
        const { pid, startTime, bootId, incarnation } = okValue(
          await agent(c, "root", "background.start", [tag], execFrame(tree)),
        );
        const identity = { pid, startTime, bootId, incarnation };
        await waitFor(async () => (await running(c, markers)).length === 3);
        expect(okValue(await sv(c, "proc.verify", [tag], identity))).toEqual({ alive: true });

        // Keep the ordinary dispatcher, request validation and lifecycle lock. Only this
        // test caller waits at the real marker write or holds the fixture until the scan.
        const input = frameOf(canonical({ v: 2, agentDigest: digest, tags })).toString("hex");
        const observed = JSON.parse(
          await sh(
            c,
            "root",
            `python3 -I - <<'PY'
import json, os, runpy, select, signal
path = "/opt/cap/supervisor"
main = runpy.run_path(path)["main"]
ns = main.__globals__
tag, *other = ${JSON.stringify(tags)}
early = "${order}" == "exit-first"
rec = ns["record"](tag)
pid = rec["pid"]
fd = os.pidfd_open(pid)
assert ns["identity_live"](rec, inc=ns["current_incarnation"]()) and ns["is_supervisor"](pid, tag)
events = []
poll = select.poll()
poll.register(fd, select.POLLIN)
write, scan, clean = ns["write_in"], ns["scan_processes"], ns["freeze_and_kill"]

def publish(directory, name, *args, **kwargs):
    result = write(directory, name, *args, **kwargs)
    if directory == ns["STOPS"] and name == tag + ".stopped":
        assert result and ns["tombstoned"](tag)
        events.append("marker")
        if early:
            assert poll.poll(10000), "fixture supervisor did not exit"
            events.append("exit")
    return result

def snapshot():
    result = scan()
    if "marker" in events and "snapshot" not in events:
        assert ns["identity_live"](rec, inc=rec["incarnation"], snap=result) == (not early)
        events.append("snapshot")
    return result

def cleanup(*args):
    if not early and len(events) == 2:
        signal.pidfd_send_signal(fd, signal.SIGCONT)
        events.append("resumed")
    return clean(*args)

ns.update(write_in=publish, scan_processes=snapshot, freeze_and_kill=cleanup)
r, w = os.pipe()
os.write(w, bytes.fromhex("${input}"))
os.close(w)
os.dup2(r, 0)
try:
    if not early:
        signal.pidfd_send_signal(fd, signal.SIGSTOP)
    reply = main([path, "kill", tag, *other])
    assert poll.poll(10000)
    if not early:
        events.append("exit")
    print(json.dumps([events, reply]))
finally:
    if not early and "resumed" not in events and not poll.poll(0):
        signal.pidfd_send_signal(fd, signal.SIGCONT)
PY`,
          ),
        );
        const [events, reply] = observed;
        expect(events).toEqual(
          order === "exit-first"
            ? ["marker", "exit", "snapshot"]
            : ["marker", "snapshot", "resumed", "exit"],
        );
        expect(await running(c, markers)).toEqual([]);
        expect(await statusOf(c, tag)).toMatchObject({ state: "exited", exitCode: null });
        expect(okValue(await sv(c, "proc.verify", [tag], identity))).toMatchObject({ gone: true });
        expect(okValue(await sv(c, "kill", tags, { tags }))).toEqual({ killed: [], stopped: tags });
        expect(codeOf(await sv(c, "exec", [unseen], execFrame("true")))).toBe("stopped");
        expect(reply).toEqual({ killed: [tag], stopped: tags });
      },
    );

    it("a command ended by a stop is recorded without an exit code, even through drain", async () => {
      const c = await ready();
      const tag = newTag();
      okValue(await agent(c, "root", "background.start", [tag], execFrame("sleep 1050")));
      await waitFor(async () => (await running(c, ["sleep 1050"])).length === 1);
      // only the stop barrier, no kill: the supervisor ends the command itself while its
      // output pipes are still open (the drain path)
      await sh(c, "root", `touch /var/lib/capybara/stops/${tag}.stopped`);
      expect(await waitExited(c, tag)).toMatchObject({ state: "exited", exitCode: null });
      expect(await running(c, ["sleep 1050"])).toEqual([]);
    });

    it("kill.all ends every sandbox and capybara-svc process and reports remaining 0", async () => {
      const c = await ready();
      okValue(await agent(c, "root", "background.start", [newTag()], execFrame(tree)));
      await docker("exec", "-d", "--user", "sandbox", c, "setsid", "sleep", "1004");
      await docker("exec", "-d", "--user", "capybara-svc", c, "sleep", "1005");
      const all = [...markers, "sleep 1004", "sleep 1005"];
      await waitFor(async () => (await running(c, all)).length === all.length);
      const r = okValue<{ matched: number; remaining: number }>(
        await agent(c, "root", "kill.all", [], { agentDigest: digest }),
      );
      expect(r.remaining).toBe(0);
      expect(r.matched).toBeGreaterThanOrEqual(all.length);
      expect(await processesOf(c, [SANDBOX_UID, SVC_UID])).toEqual([]);
      // idempotent
      expect(okValue(await agent(c, "root", "kill.all", [], { agentDigest: digest }))).toEqual({
        matched: 0,
        remaining: 0,
      });
      // init survives
      expect((await sh(c, "root", "ps -e -o args=")).includes("/opt/cap/init")).toBe(true);
    });

    it("settle keeps a live supervisor's tree and kills an orphan of the sandbox uid", async () => {
      const c = await ready();
      const tag = newTag();
      okValue(await agent(c, "root", "background.start", [tag], execFrame(tree)));
      await docker("exec", "-d", "--user", "sandbox", c, "setsid", "sleep", "1007");
      await waitFor(async () => (await running(c, [...markers, "sleep 1007"])).length === 4);
      const before = okValue<{ incarnation: string }>(
        await agent(c, "root", "settle", [], { agentDigest: digest, now: Date.now(), live: [tag] }),
      );
      const s = okValue<{ incarnation: string; swept: number }>(
        await agent(c, "root", "settle", [], { agentDigest: digest, now: Date.now(), live: [tag] }),
      );
      expect(s.incarnation).toBe(before.incarnation);
      expect(await running(c, [...markers, "sleep 1007"])).toEqual(markers);
      expect(await statusOf(c, tag)).toMatchObject({ state: "running" });
    });
  });

  describe("files", () => {
    let c: string;
    beforeAll(async () => {
      c = await ready();
      await sh(
        c,
        "sandbox",
        "mkdir -p /workspace/proj/.git /workspace/d && echo hi > /workspace/f",
      );
      await sh(c, "sandbox", "ln -s /etc/passwd /workspace/evil && ln -s /etc /workspace/etc");
    });

    const b64 = (s: string) => Buffer.from(s).toString("base64");
    const staged = async (content: string) => {
      const id = randomUUID();
      await sh(
        c,
        "root",
        `mkdir -p /var/lib/capybara/root/staging && printf %s '${content}' > /var/lib/capybara/root/staging/${id}`,
      );
      return id;
    };
    const stagingExists = async (id: string) =>
      (
        await shStatus(
          c,
          "root",
          `test -e /var/lib/capybara/root/staging/${id} -o -L /var/lib/capybara/root/staging/${id}`,
        )
      ).code === 0;

    it("file.write, file.read and file.stat as the sandbox user", async () => {
      expect(
        okValue(
          await sv(c, "file.write", [], {
            path: "/workspace/a/b/c.txt",
            bytes: b64("hello"),
          }),
        ),
      ).toEqual({ written: 5 });
      expect(
        okValue(await sv(c, "file.read", [], { path: "/workspace/a/b/c.txt", maxBytes: 3 })),
      ).toEqual({ bytes: b64("hel"), truncated: true });
      expect(
        okValue(await sv(c, "file.read", [], { path: "/workspace/none", maxBytes: 3 })),
      ).toEqual({ bytes: null });
      expect(okValue(await sv(c, "file.stat", [], { path: "/workspace/a" }))).toEqual({
        size: expect.any(Number),
        isDir: true,
      });
      expect(okValue(await sv(c, "file.stat", [], { path: "/workspace/none" }))).toBeNull();
      expect(codeOf(await sv(c, "file.write", [], { path: "/workspace/evil", bytes: "" }))).toBe(
        "link_refused",
      );
      expect(
        codeOf(await sv(c, "file.write", [], { path: "/workspace/../etc/x", bytes: "" })),
      ).toBe("invalid_argument");
    });

    it("file.commit writes as the sandbox user and deletes the staging file", async () => {
      const id = await staged("committed");
      const r = await agent(c, "root", "file.commit", [id], {
        agentDigest: digest,
        target: "/workspace/x/committed.txt",
      });
      expect(okValue(r)).toEqual({ written: 9 });
      expect((await sh(c, "root", "stat -c '%U %a' /workspace/x/committed.txt")).trim()).toBe(
        "sandbox 644",
      );
      expect(await sh(c, "sandbox", "cat /workspace/x/committed.txt")).toBe("committed");
      expect(await stagingExists(id)).toBe(false);
    });

    it("file.commit refuses a symlinked target or path and still deletes staging", async () => {
      const before = await sh(c, "root", "sha256sum /etc/passwd");
      for (const target of ["/workspace/evil", "/workspace/etc/capybara-x"]) {
        const id = await staged("pwned");
        const r = await agent(c, "root", "file.commit", [id], { agentDigest: digest, target });
        expect([target, codeOf(r)]).toEqual([target, "link_refused"]);
        expect(await stagingExists(id)).toBe(false);
      }
      expect(await sh(c, "root", "sha256sum /etc/passwd")).toBe(before);
      expect((await shStatus(c, "root", "test -e /etc/capybara-x")).code).not.toBe(0);
      // the write runs as the sandbox user: a root-only place is refused
      const id = await staged("x");
      expect(
        codeOf(
          await agent(c, "root", "file.commit", [id], { agentDigest: digest, target: "/opt/x" }),
        ),
      ).toBe("permission_denied");
      expect(await stagingExists(id)).toBe(false);
    });

    it("file.commit refuses a symlinked staging file and a malformed id", async () => {
      const id = randomUUID();
      await sh(
        c,
        "root",
        `mkdir -p /var/lib/capybara/root/staging && ln -s /etc/shadow /var/lib/capybara/root/staging/${id}`,
      );
      const r = await agent(c, "root", "file.commit", [id], {
        agentDigest: digest,
        target: "/workspace/shadow",
      });
      expect(codeOf(r)).toBe("link_refused");
      expect(await stagingExists(id)).toBe(false);
      expect((await shStatus(c, "root", "test -e /workspace/shadow")).code).not.toBe(0);
      for (const bad of [
        id.toUpperCase(),
        "../x",
        `${randomUUID().slice(0, 14)}1${id.slice(15)}`,
      ]) {
        expect(
          codeOf(
            await agent(c, "root", "file.commit", [bad], {
              agentDigest: digest,
              target: "/workspace/y",
            }),
          ),
        ).toBe("invalid_argument");
      }
    });

    it("list and scan answer the SDK shapes", async () => {
      const l = okValue(await sv(c, "list", [], { path: "/workspace", limit: 2 }));
      expect(l).toEqual({ entries: expect.any(Array), truncated: true });
      expect(okValue(await sv(c, "list", [], { path: "/workspace/nope", limit: 2 }))).toBeNull();
      expect(codeOf(await sv(c, "list", [], { path: "/etc", limit: 2 }))).toBe("policy");
      expect(codeOf(await sv(c, "list", [], { path: "/workspace/etc", limit: 2 }))).toBe("policy");
      expect(codeOf(await sv(c, "list", [], { path: "/workspace/f", limit: 2 }))).toBe(
        "not_directory",
      );
      expect(okValue(await sv(c, "scan", [], { path: "/workspace" }))).toEqual([
        { path: "/workspace/proj", suggestedName: "proj" },
      ]);
    });
  });
});

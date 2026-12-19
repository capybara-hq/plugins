import { randomUUID } from "node:crypto";
import {
  type FileSystemHandle,
  isFileSystemGoneError,
  type SandboxHandle,
} from "@capybara-hq/plugin-sdk";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createE2BApi, type E2BApi } from "../../src/e2b-api.js";
import {
  createE2BSandbox,
  DeploymentConfig,
  providerConfig,
  templateAlias,
} from "../../src/index.js";
import {
  instanceRules,
  limits,
  newExecTag,
  type ShortProvider,
  shortShapes,
} from "../call-shapes.js";
import { historyDatabase } from "../database.js";

/** The fence token every lifecycle call carries here (device update fencing). */
const FENCE = { token: 1 };

/**
 * 真实 E2B 验收：`pnpm vitest run plugins/device-e2b/test/live`
 *
 * - Switch: runs only when `CAPYBARA_TEST_E2B_API_KEY` is filled, otherwise the whole group is
 *   skipped. `CAPYBARA_TEST_E2B_TEMPLATE` (a template built from
 *   plugins/device-docker/image/Dockerfile, see README) is optional: unset, the first
 *   `createFileSystem` builds the template `capybara-sandbox-<this plugin's version>` from the
 *   published image (that image
 *   must exist on ghcr.io, i.e. device-docker's version must have been released). Optional
 *   `CAPYBARA_TEST_E2B_API_URL`, `CAPYBARA_TEST_E2B_DOMAIN` (self-hosted). Credentials come from
 *   the outer environment; the code reads no credential file and prints none.
 * - Covers: the template auto-build (template unset), a file system created paused and an instance
 *   connecting it, the sandbox user and working directory, file reads and writes, /skills read-only
 *   for the sandbox user (a write through a symlink refused too), the network allowlist, open-public
 *   (internet access with the local ranges denied, at create and by update; MMDS still answering),
 *   output truncation, timeout kills (nohup children too), abort, long silence
 *   (keepalive), a child that escaped the session killed by its environment marker, files surviving
 *   instance destroy (processes gone), createFileSystem by name, whether a paused sandbox's network
 *   rules can change (logged as `[e2b-live] paused network update: …`, recorded in README "Network
 *   policy"), destroyFileSystem → FileSystemGoneError.
 *
 * 只能在真实 E2B 上确认的假设（第一次跑时逐条核对，失败时先看这里）：
 * - [ ] 模板里有 uid 1000 的 `sandbox` 用户（E2B 自带的是 `user`），envd 接受 `Authorization: Basic sandbox:`；
 * - [ ] `/opt/capybara` 归 root、0700（`fromDockerfile` 后属主与权限保留）；
 * - [ ] `/skills` 归 root、0755（同上）；
 * - [ ] 镜像里有 `runuser` / `setsid`（util-linux）、`pkill` / `pgrep`（procps），root 的 PATH 能找到 runuser；
 * - [ ] envd 接受 `Basic root:` 跑 Start、`username=root` 上传；
 * - [ ] create（带 `secure: true`）/ connect 总是返回 `envdAccessToken`；没有令牌时插件拒绝连接（fail closed）；
 * - [ ] 镜像里有 GNU `timeout`（coreutils）：exec 的命令在沙箱里也有时限，`timeout` 自成进程组、杀进程脚本先杀它；
 * - [ ] pause `{memory: false}` ends every process and keeps the files; a sandbox created and paused
 *   at once resumes through connect; `autoPauseMemory: false` is accepted on create;
 * - [ ] the alias lookup (`GET /templates/aliases/{alias}`) answers `public: false` for our own
 *   template, 403 for an alias of another team, and `public: true` for a public one (both refused
 *   with "owned by another E2B team or is public"); whether aliases resolve across teams at all
 *   (namespaced names `team/alias` in v3?), and that `POST /v3/templates` answers `public: false`
 *   (templates are created private; the plugin refuses otherwise);
 * - [ ] a template built with `fromImage` of the published image (POST /v3/templates, trigger,
 *   poll status) keeps the image's user `sandbox`, its owners and modes; an alias whose build is
 *   not ready answers 404 on create (the plugin then builds and retries once);
 * - [ ] paused sandboxes stay (E2B documents no time to live; an older page said 30 days): resume
 *   one paused for more than 30 days by hand and record it here;
 * - [ ] connect：运行中 200、暂停的恢复 201、只延长超时；`memory: false` 冷启动（进程全部结束，文件保留）；
 * - [ ] 暂停 / 过期的沙箱上 envd 回 502（不是 404），插件靠先 connect 判断 gone；
 * - [ ] 长流：几分钟无输出的命令靠 `Keepalive-Ping-Interval` 不被中间代理断开；
 * - [ ] `autoPause: true`：超时后暂停而不删除，/workspace 保留；
 * - [x] Firecracker MMDS remains reachable under every network policy (design §6.5).
 *   Only an unauthenticated 401 with no body or Firecracker's fixed refusal text is accepted.
 * - [ ] open-public (`allow_internet_access: true` + `denyOut` of the private, loopback, CGNAT
 *   and link-local ranges, no `allowOut`) is accepted on create and by `PUT /network`; a public
 *   host is reachable and `--resolve` to 10.0.0.1 / 100.64.0.1 / 192.168.0.1 is refused;
 * - [ ] The allowlist body (`network.allowOut` domains + `denyOut:
 *   ["0.0.0.0/0", "fc00::/7", "fe80::/10", "::1/128"]`) is accepted and a `*.` wildcard takes
 *   effect; `denyOut` of private CIDRs blocks resolved destination IPs (verified 2026-11-14 with
 *   `--resolve`; E2B rejects `::/0`, and the microVM has no public IPv6 route);
 * - [ ] 列表接口的 `metadata` 过滤（`k=v` 经 URL 编码后作为 query 值）与 `x-next-token` 分页；
 * - [ ] SendSignal 对不存在的 pid 回 404 `not_found`；
 * - [ ] the image's ENV (cache variables such as `npm_config_cache`, `NODE_USE_ENV_PROXY`) reaches
 *   envd processes in a template built with `fromImage` (logged as `[e2b-live] image env: …`);
 * - [ ] pause 已暂停回 409，DELETE 不存在回 404（均为 `{code, message}` 格式）。
 * - [ ] concurrent processes (phase C): envd runs several `process.Start` streams of one sandbox
 *   side by side; `kill` (pgrep on `/tmp/.capybara-exec-<tag>-`) kills only that holder's;
 * - [ ] concurrent `connect` calls on a paused sandbox all succeed (or a 409 while one resume is in
 *   flight, which the plugin retries briefly), and concurrent uploads to the staging directory
 *   (UUID names) do not interfere.
 */

const filled = (v: string | undefined): v is string =>
  v !== undefined && v.trim() !== "" && !v.startsWith("替换为");
const env = process.env;
const API_KEY = env.CAPYBARA_TEST_E2B_API_KEY;
const TEMPLATE = env.CAPYBARA_TEST_E2B_TEMPLATE;
const READY = filled(API_KEY);

if (!READY) console.info("[e2b-live] skipped: CAPYBARA_TEST_E2B_API_KEY not filled");

const enc = new TextEncoder();
const dec = new TextDecoder();
const sig = () => AbortSignal.timeout(120_000);
/** A template build from the image takes minutes. */
const BUILD_MS = 35 * 60_000;
const actor = { accountId: "live", conversationId: "live" };
const who = () => ({ tag: newExecTag(), actor });
const allowlist = limits();
/** pypi.org only: what the instance's rules allow until a test says otherwise. */
const pypiRules = instanceRules({ publicNetwork: { allowlist: ["pypi.org"] } });
const openRules = instanceRules({ publicNetwork: "open" });

describe.skipIf(!READY)("device-e2b live", { timeout: 180_000 }, () => {
  const db = historyDatabase();
  // describe 体在跳过时也会执行：配置放到 beforeAll 里解析
  let sbx: ShortProvider;
  let api: E2BApi;
  let alias: string;
  beforeAll(() => {
    const cfg = DeploymentConfig.parse({
      apiKey: API_KEY,
      ...(filled(TEMPLATE) && { template: TEMPLATE }),
      ...(filled(env.CAPYBARA_TEST_E2B_API_URL) && { apiUrl: env.CAPYBARA_TEST_E2B_API_URL }),
      ...(filled(env.CAPYBARA_TEST_E2B_DOMAIN) && { domain: env.CAPYBARA_TEST_E2B_DOMAIN }),
      timeoutSeconds: 600,
    });
    const log = { info: console.info, warn: console.warn, error: console.error };
    const provider = providerConfig(cfg);
    alias = templateAlias(provider.defaultImage);
    sbx = shortShapes(createE2BSandbox(provider, { db, fetch, log }));
    sbx.rules = pypiRules;
    api = createE2BApi(cfg.apiUrl ?? `https://api.${cfg.domain}`, cfg.apiKey, fetch);
  });
  const name = `cap-device-live-${randomUUID()}`;
  let fs: FileSystemHandle;
  let h: SandboxHandle;

  afterAll(async () => {
    await sbx?.destroyFileSystemByName(name, sig());
  });

  const run = (command: string, timeoutMs = 30_000) =>
    sbx.exec(h, {
      ...who(),
      command,
      timeoutMs,
      maxOutputBytes: 64 * 1024,
      // outlive the command's own time limit, or the signal aborts a long command first
      signal: AbortSignal.timeout(Math.max(120_000, timeoutMs + 60_000)),
    });

  const stateOf = async (id: string) => {
    const r = await api.json<{ sandboxID: string; state: string }[]>("GET", "/v2/sandboxes", {
      query: { state: "running,paused", limit: "100" },
      signal: sig(),
    });
    return r.data?.find((x) => x.sandboxID === id)?.state;
  };

  it("builds or finds the template, creates the file system paused, and an instance runs as the sandbox user", {
    timeout: BUILD_MS + 60_000,
  }, async () => {
    if (!filled(TEMPLATE)) console.info(`[e2b-live] template auto-build: ${alias}`);
    fs = await sbx.createFileSystem({
      name,
      limits: allowlist,
      signal: AbortSignal.timeout(BUILD_MS),
    });
    expect(await stateOf(fs.id)).toBe("paused");
    expect(await sbx.createFileSystem({ name, limits: allowlist, signal: sig() })).toEqual(fs);
    h = await sbx.create({
      fence: FENCE,
      name,
      limits: allowlist,
      rules: pypiRules,
      fileSystem: fs,
      signal: sig(),
    });
    expect(h.id).toBe(fs.id);
  });

  it("runs as the sandbox user in /workspace", async () => {
    const r = await run("id -un; pwd; echo $HOME");
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toBe("sandbox\n/workspace\n/workspace\n");
  });

  /**
   * E2B's template build ends with a stage of its own that adds `user` (empty password, group
   * `sudo`, `NOPASSWD: ALL`), so the sandbox user could `su user`, then `sudo`, and become root.
   * The provider hardens every VM before its first sandbox-user command. This is the permanent
   * regression check of that chain, also after a cold resume (suspend drops memory).
   */
  it("the sandbox user cannot become root: su to E2B's user, then sudo, is closed", async () => {
    const chain = async () => {
      const r = await run(
        [
          "su -s /bin/sh -c 'sudo -n id -u' user </dev/null 2>&1; echo \"user-sudo=$?\"",
          "su -s /bin/sh -c 'id -u' root </dev/null 2>&1; echo \"root=$?\"",
          'sudo -n id -u </dev/null 2>&1; echo "sudo=$?"',
          'getent shadow root user 2>&1; echo "shadow=$?"',
        ].join("; "),
      );
      console.info(`[e2b-live] su/sudo chain: ${JSON.stringify(r.stdout)}`);
      expect(r.stdout).not.toMatch(/^0$/m);
      expect(r.stdout).not.toMatch(/(user-sudo|root|sudo)=0$/m);
      expect(r.stdout).toMatch(/user-sudo=[1-9]/);
      expect(r.stdout).toMatch(/root=[1-9]/);
    };
    await chain();
    await sbx.suspend(h, sig());
    expect(await sbx.resume(h, sig())).toBe("resumed");
    await chain();
  });

  /**
   * envd runs as root on port 49983 inside the VM. The provider creates every VM with `secure`, so
   * envd requires the access token. A sandbox-user process must not run anything as root through
   * envd without it, and must not find the token in its environment, in files or in envd's /proc.
   * (A one-off root scan found the token in no file and no /proc entry.) MMDS gives the sandbox user `accessTokenHash` (a hash, not the token): recorded, not refused.
   */
  it("the sandbox user cannot use envd as root without the access token, nor read the token", async () => {
    const probe = `
import base64, glob, json, os, struct, urllib.error, urllib.request
E = "http://127.0.0.1:49983"
def call(method, path, body=None, headers=None):
    r = urllib.request.Request(E + path, data=body, method=method, headers=headers or {})
    try:
        with urllib.request.urlopen(r, timeout=10) as resp:
            return resp.status
    except urllib.error.HTTPError as e:
        return e.code
root = {"Authorization": "Basic " + base64.b64encode(b"root:").decode()}
msg = json.dumps({"process": {"cmd": "/usr/bin/id", "args": []}}).encode()
start = dict(root, **{"Content-Type": "application/connect+json", "Connect-Protocol-Version": "1"})
out = {
    "files": call("GET", "/files?path=/etc/shadow", headers=root),
    "filesUser": call("GET", "/files?path=/etc/shadow&username=root"),
    "start": call("POST", "/process.Process/Start", bytes(1) + struct.pack(">I", len(msg)) + msg, start),
    "envKeys": sorted(k for k in os.environ if "TOKEN" in k.upper()),
    "envdEnviron": [],
}
for p in glob.glob("/proc/[0-9]*/cmdline"):
    try:
        if open(p, "rb").read().split(bytes(1))[0].endswith(b"/envd"):
            try:
                open(p.replace("cmdline", "environ"), "rb").read(1)
                out["envdEnviron"].append("readable")
            except OSError:
                out["envdEnviron"].append("denied")
    except OSError:
        pass
print(json.dumps(out))
`;
    const r = await run(`python3 -c '${probe.replaceAll("'", "'\\''")}'`);
    expect(r.exitCode).toBe(0);
    const out = JSON.parse(r.stdout) as Record<string, unknown>;
    console.info(`[e2b-live] envd without the token: ${r.stdout.trim()}`);
    expect(out.files).toBe(401);
    expect(out.filesUser).toBe(401);
    expect(out.start).toBe(401);
    expect(out.envKeys).toEqual([]);
    expect(out.envdEnviron).toContain("denied");
    expect(out.envdEnviron).not.toContain("readable");
    // the VM was made secure: E2B handed out a token, which the provider requires (targetOf)
    const info = await api.json<{ envdAccessToken?: string }>("GET", `/sandboxes/${h.id}`, {
      signal: sig(),
    });
    expect(info.data?.envdAccessToken ?? "").not.toBe("");
  });

  /**
   * E2B's kernel has no Yama (`CONFIG_SECURITY_YAMA` unset in 6.1, live 2026-12-19), so a
   * sandbox-uid process may trace any dumpable process of the same uid. The /opt/cap dispatcher
   * relies on PR_SET_DUMPABLE 0 instead: this checks that it holds against a non-ancestor of the
   * same uid (attach, process_vm_readv, /proc/<pid>/mem and environ), and records ptrace_scope.
   */
  it("ptrace: no Yama recorded; a non-dumpable sandbox process cannot be traced or read by another", async () => {
    const probe = `
import ctypes, errno, json, os, time
libc = ctypes.CDLL(None, use_errno=True)
class Iovec(ctypes.Structure):
    _fields_ = [("base", ctypes.c_void_p), ("len", ctypes.c_size_t)]
def target(dumpable):
    r, w = os.pipe()
    pid = os.fork()
    if pid == 0:
        os.setsid()
        libc.prctl(4, dumpable, 0, 0, 0)
        os.write(w, b"x")
        time.sleep(30)
        os._exit(0)
    os.read(r, 1)
    return pid
def name(e):
    return errno.errorcode.get(e, str(e))
def attempt(pid):
    out = {}
    res = libc.ptrace(16, pid, None, None)
    out["attach"] = "ok" if res == 0 else name(ctypes.get_errno())
    if res == 0:
        libc.ptrace(17, pid, None, None)
    buf = ctypes.create_string_buffer(8)
    local = Iovec(ctypes.cast(buf, ctypes.c_void_p), 8)
    remote = Iovec(ctypes.c_void_p(0x400000), 8)
    n = libc.process_vm_readv(pid, ctypes.byref(local), 1, ctypes.byref(remote), 1, 0)
    out["vm_readv"] = "ok" if n >= 0 else name(ctypes.get_errno())
    for f in ("mem", "environ"):
        try:
            open("/proc/%d/%s" % (pid, f), "rb").read(1)
            out[f] = "ok"
        except OSError as e:
            out[f] = name(e.errno)
    return out
def from_stranger(pid):
    r, w = os.pipe()
    a = os.fork()
    if a == 0:
        if os.fork() == 0:
            os.write(w, json.dumps(attempt(pid)).encode())
            os._exit(0)
        os._exit(0)
    os.waitpid(a, 0)
    os.close(w)
    return json.loads(os.read(r, 4096).decode())
try:
    scope = open("/proc/sys/kernel/yama/ptrace_scope").read().strip()
except OSError:
    scope = "absent"
res = {"ptrace_scope": scope}
for d in (1, 0):
    pid = target(d)
    res["dumpable" if d else "nondumpable"] = from_stranger(pid)
    os.kill(pid, 9)
print(json.dumps(res))
`;
    const r = await run(`python3 -c '${probe.replaceAll("'", "'\\\\''")}'`);
    expect(r.exitCode).toBe(0);
    console.info(`[e2b-live] ptrace: ${r.stdout.trim()}`);
    const out = JSON.parse(r.stdout) as {
      ptrace_scope: string;
      nondumpable: Record<string, string>;
    };
    if (out.ptrace_scope !== "absent") expect(Number(out.ptrace_scope)).toBeGreaterThanOrEqual(1);
    for (const k of ["attach", "vm_readv", "mem", "environ"]) {
      expect(out.nondumpable[k], k).not.toBe("ok");
    }
  });

  it("files: write / read / stat, /skills read-only for the sandbox user", async () => {
    await sbx.writeFile(h, "/workspace/d/a.txt", enc.encode("hi 中文"), sig());
    const r = await sbx.readFile(h, "/workspace/d/a.txt", { maxBytes: 100, signal: sig() });
    expect(r && dec.decode(r.data)).toBe("hi 中文");
    expect(await sbx.stat(h, "/workspace/d", sig())).toMatchObject({ isDir: true });
    expect((await run("stat -c %U /workspace/d/a.txt")).stdout.trim()).toBe("sandbox");

    await sbx.writeFile(h, "/skills/demo/SKILL.md", enc.encode("# demo"), sig());
    expect((await run("cat /skills/demo/SKILL.md")).stdout).toBe("# demo");
    expect((await run("echo x > /skills/demo/SKILL.md")).exitCode).not.toBe(0);
    expect((await run("touch /skills/new")).exitCode).not.toBe(0);
    // 经符号链接写进 /skills 或 root 才能写的地方：按沙箱用户解析，失败
    await run("ln -s /skills/demo /workspace/l; ln -s /etc /workspace/e");
    await expect(sbx.writeFile(h, "/workspace/l/evil", enc.encode("x"), sig())).rejects.toThrow();
    await expect(sbx.writeFile(h, "/workspace/e/evil", enc.encode("x"), sig())).rejects.toThrow();
    expect((await run("test -e /skills/demo/evil || echo absent")).stdout).toBe("absent\n");
  });

  it("network allowlist: allowed host reachable, others not", async () => {
    const ok = await run(
      "curl -sS -o /dev/null -w '%{http_code}' --max-time 20 https://pypi.org/simple/",
    );
    expect(ok.stdout).toMatch(/^[23]\d\d$/);
    const blocked = await run("curl -sS -o /dev/null --max-time 10 https://example.com/");
    expect(blocked.exitCode).not.toBe(0);
  });

  /** Whether a request to `host` aimed at `ip` gets through (`curl --resolve`, port 80). */
  const reaches = async (target: SandboxHandle, ip: string) => {
    const r = await sbx.exec(target, {
      ...who(),
      command: `curl -sS -o /dev/null --max-time 8 --resolve example.com:80:${ip} http://example.com/`,
      timeoutMs: 30_000,
      maxOutputBytes: 16 * 1024,
      signal: AbortSignal.timeout(120_000),
    });
    return r.exitCode === 0;
  };
  /**
   * The status of the unauthenticated MMDS response, and whether its body is empty or
   * Firecracker's fixed refusal text ("No MMDS token provided. …", 113 bytes since late 2026) or
   * anything else. Only that leaves the VM, never the body.
   */
  const mmds = async (target: SandboxHandle) => {
    const r = await sbx.exec(target, {
      ...who(),
      command: [
        "b=$(mktemp)",
        "c=$(curl -q -sS -o \"$b\" -w '%{http_code}' --max-time 10 --noproxy '*' http://169.254.169.254/latest/meta-data/)",
        'if [ ! -s "$b" ] || grep -qx \'No MMDS token provided[.] .*\' "$b"; then k=refusal; else k=body; fi',
        'rm -f "$b"',
        'echo "$c:$k"',
      ].join("; "),
      timeoutMs: 30_000,
      maxOutputBytes: 16 * 1024,
      signal: AbortSignal.timeout(120_000),
    });
    return r.stdout.trim();
  };

  it("open-public at create: a public host reachable, private / CGNAT destinations refused", async () => {
    const openName = `cap-device-live-${randomUUID()}`;
    try {
      const ofs = await sbx.createFileSystem({ name: openName, limits: allowlist, signal: sig() });
      const oh = await sbx.create({
        fence: FENCE,
        name: openName,
        limits: allowlist,
        rules: openRules,
        fileSystem: ofs,
        signal: sig(),
      });
      const pub = await sbx.exec(oh, {
        ...who(),
        rules: openRules,
        command: "curl -sS -o /dev/null -w '%{http_code}' --max-time 20 https://example.com/",
        timeoutMs: 30_000,
        maxOutputBytes: 16 * 1024,
        signal: AbortSignal.timeout(120_000),
      });
      expect(pub.stdout).toMatch(/^[23]\d\d$/);
      // the SDK's closed IPv4 classes: private, CGNAT, reserved (benchmarking, the fake-IP range),
      // TEST-NET, the Azure WireServer and multicast
      for (const ip of [
        "10.0.0.1",
        "192.168.0.1",
        "172.16.0.1",
        "100.64.0.1",
        "198.18.0.1",
        "192.0.0.1",
        "203.0.113.1",
        "168.63.129.16",
      ]) {
        expect(await reaches(oh, ip), ip).toBe(false);
      }
      // 0.0.0.0/8 is not in denyOut (E2B rejects it): the VM's own stack must refuse it
      const zero = await sbx.exec(oh, {
        ...who(),
        command:
          "curl -sS -o /dev/null --connect-timeout 3 --max-time 5 http://0.1.2.3/ 2>&1 && echo reached || echo failed",
        timeoutMs: 30_000,
        maxOutputBytes: 16 * 1024,
        signal: AbortSignal.timeout(120_000),
      });
      console.info(
        `[e2b-live] 0.1.2.3 under open-public: ${zero.stdout.trim().replaceAll("\n", " | ")}`,
      );
      expect(zero.stdout.trim()).toMatch(/failed$/);
      expect(await mmds(oh)).toBe("401:refusal");
    } finally {
      await sbx.destroyFileSystemByName(openName, sig());
    }
  });

  it("rules: allowlist → open-public → allowlist, applied before each command", async () => {
    sbx.rules = openRules;
    const pub = await run(
      "curl -sS -o /dev/null -w '%{http_code}' --max-time 20 https://example.com/",
    );
    expect(pub.stdout).toMatch(/^[23]\d\d$/);
    expect(await reaches(h, "10.0.0.1")).toBe(false);
    expect(await mmds(h)).toBe("401:refusal");
    sbx.rules = pypiRules;
    const blocked = await run("curl -sS -o /dev/null --max-time 10 https://example.com/");
    expect(blocked.exitCode).not.toBe(0);
  });

  it("E2B §6.5 residual: unauthenticated MMDS answers 401 with no metadata under an allowlist", async () => {
    expect(await mmds(h)).toBe("401:refusal");
  });

  it("output is capped at maxOutputBytes", async () => {
    const r = await sbx.exec(h, {
      ...who(),
      command: "head -c 100000 /dev/zero | tr '\\0' x",
      timeoutMs: 30_000,
      maxOutputBytes: 1000,
      signal: sig(),
    });
    expect(r.truncated).toBe(true);
    expect(r.stdout.length).toBe(1000);
    expect(r.exitCode).toBe(0);
  });

  it("timeout kills the command and nohup children; the sandbox stays usable", async () => {
    const r = await run("nohup sleep 300 >/dev/null 2>&1 & sleep 300 & sleep 300", 2000);
    expect(r.timedOut).toBe(true);
    expect((await run("pgrep -x sleep || echo none")).stdout).toBe("none\n");
  });

  it("abort mid-run kills the command", async () => {
    const ac = new AbortController();
    const p = sbx.exec(h, {
      ...who(),
      command: "echo begin; sleep 300",
      timeoutMs: 60_000,
      maxOutputBytes: 1024,
      signal: ac.signal,
    });
    await new Promise((r) => setTimeout(r, 3000));
    ac.abort(new Error("cancelled"));
    expect(await p).toMatchObject({ exitCode: null, timedOut: false, stdout: "begin\n" });
    expect((await run("pgrep -x sleep || echo none")).stdout).toBe("none\n");
  });

  it("a long silent command survives (keepalive)", { timeout: 240_000 }, async () => {
    const r = await run("sleep 150; echo done", 200_000);
    expect(r).toMatchObject({ exitCode: 0, stdout: "done\n", timedOut: false });
  });

  it("a child that escapes the session is killed by its environment marker; files survive", async () => {
    // setsid leaves the session and keeps stdout: real envd ends the stream when the command exits,
    // so only the kill script's marker scan (CAPYBARA_EXEC in /proc/<pid>/environ) finds the child
    const r = await run("setsid sleep 300 & sleep 300", 2000);
    expect(r.timedOut).toBe(true);
    expect((await run("pgrep -x sleep || echo none")).stdout).toBe("none\n");
    expect((await run("cat /workspace/d/a.txt")).stdout).toBe("hi 中文");
  });

  it("files survive instance destroy; the processes do not (pause without memory)", async () => {
    await run("echo kept > /workspace/kept.txt; nohup sleep 600 >/dev/null 2>&1 &");
    await sbx.destroy(h, sig(), null);
    expect(await stateOf(fs.id)).toBe("paused");
    h = await sbx.create({
      fence: FENCE,
      name,
      limits: allowlist,
      rules: pypiRules,
      fileSystem: fs,
      signal: sig(),
    });
    expect((await run("cat /workspace/kept.txt")).stdout).toBe("kept\n");
    expect((await run("pgrep -x sleep || echo none")).stdout).toBe("none\n");
  });

  it("records whether a paused sandbox's network rules can change (spec §5.3)", async () => {
    await sbx.suspend(h, sig());
    // the SDK's Sandbox.updateNetwork (PUT /sandboxes/{id}/network) is documented for running ones
    const outcome = await api
      .json("PUT", `/sandboxes/${fs.id}/network`, {
        body: { allow_internet_access: false },
        signal: sig(),
      })
      .then(
        (r) => `accepted (HTTP ${r.status})`,
        (e: unknown) => `refused: ${e instanceof Error ? e.message : String(e)}`,
      );
    console.info(`[e2b-live] paused network update: ${outcome}`);
    expect(await sbx.resume(h, sig())).toBe("resumed");
  });

  it("records whether the template carries the image's ENV into processes (README)", async () => {
    // the cache variables and NODE_USE_ENV_PROXY of the image's ENV: a template built with
    // fromImage may or may not keep them; logged until confirmed
    const r = await run(
      // biome-ignore lint/suspicious/noTemplateCurlyInString: shell parameter expansion
      'printf "%s|%s|%s" "${npm_config_cache:-unset}" "${XDG_CACHE_HOME:-unset}" "${NODE_USE_ENV_PROXY:-unset}"',
    );
    console.info(`[e2b-live] image env: ${r.stdout}`);
    expect(r.exitCode).toBe(0);
  });

  it("concurrent processes and uploads (phase C)", async () => {
    const [ta, tb] = [newExecTag(), newExecTag()];
    const t0 = Date.now();
    const [a, b] = await Promise.all([
      sbx.exec(h, {
        command: "sleep 2; echo a",
        timeoutMs: 30_000,
        maxOutputBytes: 100,
        signal: sig(),
        tag: ta,
        actor,
      }),
      sbx.exec(h, {
        command: "sleep 2; echo b",
        timeoutMs: 30_000,
        maxOutputBytes: 100,
        signal: sig(),
        tag: tb,
        actor,
      }),
      ...[1, 2, 3, 4].map((i) =>
        sbx.writeFile(h, `/workspace/c/${i}.txt`, enc.encode(`f${i}`), sig()),
      ),
    ]);
    expect(a?.stdout).toBe("a\n");
    expect(b?.stdout).toBe("b\n");
    expect(Date.now() - t0).toBeLessThan(4000 + 5000);
    expect((await run("cat /workspace/c/1.txt /workspace/c/4.txt")).stdout).toBe("f1f4");
    // A new pair of commands needs fresh tags.
    const [stopTag, keepTag] = [newExecTag(), newExecTag()];
    const stop = new AbortController();
    const keep = sbx.exec(h, {
      command: "sleep 120",
      timeoutMs: 150_000,
      maxOutputBytes: 10,
      signal: stop.signal,
      tag: keepTag,
      actor,
    });
    const gone = sbx.exec(h, {
      command: "sleep 121",
      timeoutMs: 150_000,
      maxOutputBytes: 10,
      signal: sig(),
      tag: stopTag,
      actor,
    });
    await new Promise((r) => setTimeout(r, 2000));
    await sbx.kill(h, { tags: [stopTag] }, sig());
    expect((await gone).exitCode).not.toBe(0);
    expect((await run("pgrep -fc '^sleep 120' || true")).stdout.trim()).toBe("1");
    stop.abort();
    await keep;
    // concurrent connects on a paused sandbox
    await sbx.suspend(h, sig());
    const both = await Promise.all([
      run("echo x"),
      run("echo y"),
      sbx.stat(h, "/workspace", sig()),
    ]);
    expect(both[0].stdout).toBe("x\n");
    expect(both[1].stdout).toBe("y\n");
  });

  it("tag records survive a pause: a finished command's exit code and output, a tag that never ran", async () => {
    // /var/lib/capybara/bg is on the VM's disk, not tmpfs: a pause (without memory) keeps it
    const done = newExecTag();
    const fg = newExecTag();
    await sbx.startBackground(
      h,
      {
        command: "echo kept; exit 4",
        timeoutMs: 30_000,
        maxOutputBytes: 10_000,
        tag: done,
        actor,
        rules: pypiRules,
      },
      sig(),
    );
    await sbx.exec(h, {
      command: "true",
      timeoutMs: 30_000,
      maxOutputBytes: 100,
      tag: fg,
      actor,
      rules: pypiRules,
      signal: sig(),
    });
    for (let i = 0; i < 60; i++) {
      if ((await sbx.backgroundStatus(h, { tag: done }, sig())).state === "exited") break;
      await new Promise((r) => setTimeout(r, 500));
    }
    expect(await sbx.backgroundStatus(h, { tag: done }, sig())).toMatchObject({ exitCode: 4 });
    const records = async () => ({
      done: await sbx.backgroundStatus(h, { tag: done }, sig()),
      fg: await sbx.backgroundStatus(h, { tag: fg }, sig()),
      never: await sbx.backgroundStatus(h, { tag: newExecTag() }, sig()),
      tail: await sbx.backgroundTail(h, { tag: done, fromByte: 0, maxBytes: 100 }, sig()),
    });
    await sbx.suspend(h, sig());
    // a paused VM runs nothing and is not resumed to answer: exited, outcome unknown
    expect((await records()).done).toMatchObject({ state: "exited", exitCode: null });
    expect(await sbx.resume(h, sig())).toBe("resumed");
    const after = await records();
    expect(after.done).toMatchObject({ state: "exited", exitCode: 4 });
    expect(after.fg.state).toBe("exited");
    expect(after.never.state).toBe("unknown");
    expect(after.tail.stdout).toBe("kept\n");
  });

  it("suspend / resume keeps files; destroyFileSystem → FileSystemGoneError", async () => {
    await sbx.suspend(h, sig());
    expect(await sbx.resume(h, sig())).toBe("resumed");
    expect((await run("cat /workspace/d/a.txt")).stdout).toBe("hi 中文");
    await sbx.destroyFileSystem(fs, sig());
    expect(await sbx.resume(h, sig())).toBe("gone");
    const e = await sbx
      .create({
        fence: FENCE,
        name,
        limits: allowlist,
        rules: pypiRules,
        fileSystem: fs,
        signal: sig(),
      })
      .catch((x: unknown) => x);
    expect(isFileSystemGoneError(e)).toBe(true);
  });
});

# @capybara-hq/plugin-device-docker

The Docker implementation of the device sandbox (`device-provider@2`), with gVisor's runsc as its runtime (runc only as an explicit opt-out). Each device
(`cap-device-<device id>`) has a **file system**, its two Docker volumes, which lives until the device is deleted, and an **instance**, the container
(with its egress proxy and internal network), which is suspended when idle, destroyed after long disuse and recreated on the next use with the same files.
The plugin **reaches Docker only through the endpoint** (the socket proxy in capybara-hq/core's [`docker/sandbox-proxy`](https://github.com/capybara-hq/core/tree/main/docker/sandbox-proxy)) and does not mount `docker.sock` itself.

Renamed from `@capybara-hq/plugin-sandbox-docker` (no alias: devices made by the old plugin read as unavailable and are recreated); the image names
(`ghcr.io/capybara-hq/capybara-sandbox` and `capybara-sandbox-egress`) stay, tagged with this plugin's version. `device-provider@2` is a multi point,
so it can run alongside other device providers; each device stays bound to the provider that made it.

**Device page**: `report` describes the device as a Docker container (runc or gVisor) with its files on a volume, lists the cpu and memory the
container was created with (and the disk when a volume driver sizes the workspace volume), and offers a files reset. New devices are made from the
short `device-connection` guide (`guides/connect.md`): name it and create it.

## Deployment config

| Key | Default | Description |
|---|---|---|
| `endpoint` | (required) | Address of the socket proxy (core's `docker/sandbox-proxy`), never the raw Docker socket: `tcp://host:2375` or `unix:///path`. Docker Compose deployments preconfigure `tcp://sandbox-proxy:2375`; other setups: [Run the Docker host](#run-the-docker-host) |
| `runtime` | `runsc` | `runsc` (gVisor; it must be registered in the Docker daemon first, see [Isolation and limits](#isolation-and-limits)) or `runc`, an explicit opt-out under which every device shares the host kernel. On a daemon without runsc, `create` fails with an English error naming `extensionConfig."device-docker".runtime` and the runc opt-out |
| `network` | `capybara-sandbox` | Name of the shared sandbox network every egress proxy joins for its outbound leg; it must start with `cap` (the socket proxy only allows such networks); if it does not exist the plugin creates it as a bridge with `enable_icc=false` (containers cannot reach each other) |
| `egressProxyImage` | `ghcr.io/capybara-hq/capybara-sandbox-egress:<plugin version>` | Egress proxy image (`egress-proxy/Dockerfile`); set it to use your own build (the offline route below) |
| `volumeDriver` | (unset, uses local) | Driver for the workspace volume; when set, `DriverOpts.size=<diskMb>M` is passed (at `createFileSystem`) |
| `deniedCidrs` | (unset) | The deployment's own public or corporate ranges (IPv4 / IPv6 CIDRs such as `203.0.113.0/24`, at most 256; a single address is `/32` or `/128`) that every egress proxy refuses whatever a call's private hosts list, on top of its built-in list; invalid entries fail the config. Passed to the proxy as `DENIED_CIDRS` and with every rules apply. See [Network and egress](#network-and-egress) |
| `refuseOpenNetwork` | `false` | Locked-down deployments: when on, every `create`, `resume`, `ensureService` and work call whose rules carry the open public network fails with an English error naming `extensionConfig."device-docker".refuseOpenNetwork`; the device network then has to be an allowlist (the platform or org ceiling). See [Network and egress](#network-and-egress) |

```bash
export CAPYBARA_EXTENSION_CONFIG='{"device-docker":{"endpoint":"tcp://127.0.0.1:2375"}}'
```

The deployment config schema is strict: extra keys are errors, including the former `openEgress` and
`allowOpenEgress` (no compatibility; the network is now `limits.network`).

## Images

Both images are published by this repository's image workflow, multi-arch (amd64 + arm64), tagged with this plugin's version:

| Image | Used for |
|---|---|
| `ghcr.io/capybara-hq/capybara-sandbox:<plugin version>` | `create` without `image` (the kernel passes an `image` only when the kernel config `sandbox.image` or the device pins one) |
| `ghcr.io/capybara-hq/capybara-sandbox-egress:<plugin version>` | the egress proxy, unless `egressProxyImage` is set |

The version is the extension manifest's `version` (`src/index.ts`, kept equal to `package.json` by `capybara-plugin sync-versions`), so a
plugin upgrade moves both images with it and the kernel never needs to know the plugin's version.

- The sandbox image `image/Dockerfile` (shared by the Docker plugin and the E2B template).
  Debian trixie-slim (pinned by digest), with bash, coreutils, GNU find / grep (the kernel's `Glob` / `Grep`
  depend on them), ripgrep (`rg`: the kernel's `Glob` / `Grep` prefer it, so ignore files such as `.gitignore` are honored), procps, util-linux (`setsid`), curl, git, jq, python3 (with pip / venv) and so on; it runs as the non-root user `sandbox`
  (uid 1000), with HOME and the working directory at `/workspace`. **One image serves every device**: what limits a device is the
  container and its network, not missing binaries:
  - Node 22 LTS (the official tarball, checksum-pinned), pnpm (installed globally) and yarn (a corepack shim; `COREPACK_HOME`
    and its downloads under `/workspace/.cache/corepack`, no download prompt), `NODE_USE_ENV_PROXY=1` so Node's own `fetch`
    uses the proxy. The root file system is read-only, so `npm install -g` goes to `npm_config_prefix=/workspace/.cache/npm-global`
    (its `bin` is on `PATH`), and a pnpm version a project picks with its `packageManager` field is downloaded into pnpm's home
    under HOME (`/workspace/.local/share/pnpm`);
  - `openssh-client`, `netcat-openbsd` (`nc -X 5`, used by `GIT_SSH_COMMAND`), `socat`,
    `build-essential` and `pkg-config` (native npm / pip modules); `/etc/ssh/ssh_known_hosts` holds the published host keys
    of github.com, gitlab.com and bitbucket.org (other ssh hosts: add their key to `~/.ssh/known_hosts` in the workspace, or
    pass `-o StrictHostKeyChecking=accept-new` knowingly);
  - the Chromium runtime libraries (the Debian set `playwright install-deps chromium` installs), `fonts-liberation`
    and `fonts-noto-cjk`, but **no browser binary**: Playwright downloads its own into `PLAYWRIGHT_BROWSERS_PATH`
    (`/workspace/.cache/ms-playwright`, from `cdn.playwright.dev` / `playwright.download.prss.microsoft.com`). Chromium's
    own sandbox cannot start in a container without capabilities; Playwright's `chromiumSandbox` option defaults to
    `false`, keep it so (the container is the sandbox). `/dev/shm` is sized for browsers (below);
  - package caches on the workspace volume, so they persist with the device's files and pnpm can hard-link into
    `node_modules`: `XDG_CACHE_HOME=/workspace/.cache`, `npm_config_cache`, `npm_config_store_dir` (pnpm),
    `PIP_CACHE_DIR`, `UV_CACHE_DIR`, `CARGO_HOME`, `GOMODCACHE`, `GOCACHE`, `GRADLE_USER_HOME` and
    `PLAYWRIGHT_BROWSERS_PATH`, all under `/workspace/.cache/`. The root file system stays read-only.
- The egress proxy image `egress-proxy/Dockerfile`.
- **Offline route** (a deployment without access to ghcr.io): build both images yourself
  (`docker build -t capybara-sandbox:local plugins/device-docker/image`,
  `docker build -t capybara-sandbox-egress:local plugins/device-docker/egress-proxy`, or
  `docker buildx build --platform linux/amd64,linux/arm64 -t <registry>/<name>:<tag> --push <directory>` for a private registry), then set the kernel config
  `sandbox.image` to the sandbox image and this plugin's `egressProxyImage` to the egress image.
- Local development: in a [capybara-hq/core](https://github.com/capybara-hq/core) checkout, `docker compose -p capybara-dev -f docker/compose.dev.yaml --profile sandbox up -d sandbox-proxy` ([`docker/compose.dev.yaml`](https://github.com/capybara-hq/core/blob/main/docker/compose.dev.yaml)) starts the socket proxy
  (`127.0.0.1:2375`, **for local development only**, see [Run the Docker host](#run-the-docker-host)); the `sandbox-build` profile builds both images. If an image is not local the plugin tries to pull it once.
- **Size**: the sandbox image is about 1.5 GB unpacked (about 390 MB compressed to download), mostly the toolchain, the
  Chromium libraries and the CJK fonts.
- **In a deployment, pre-pull both images on every Docker node** (with the image size above this matters) (`docker pull …`): if an image is not local
  the plugin pulls it only when a device's instance is first created, and a pull of several hundred MB eats into the time limit of that tool call (`tools.timeoutMs` plus the lock wait and a 3-minute margin);
  when it is slow that call fails, and the next one tries again.

## Socket proxy (`docker/sandbox-proxy/haproxy.cfg`)

The proxy and its config live in capybara-hq/core: [`docker/sandbox-proxy/haproxy.cfg`](https://github.com/capybara-hq/core/tree/main/docker/sandbox-proxy/haproxy.cfg).

HAProxy (the official image, pinned by digest); the proxy runs as root (to read the socket). Two checks:

1. **Paths and names**: only the endpoints the plugin actually calls are allowed (container create / inspect / start / stop / kill / restart / unpause / remove,
   exec create / start / inspect, volume create / inspect / remove, network create / inspect / remove, image inspect / pull,
   `_ping` / `version`), everything else gets 403. The query string of an image pull (`POST /images/create`) may only be a single `fromImage`: `fromSrc`
   (importing an arbitrary filesystem from a URL or the request body), `repo` / `tag` (renaming to overwrite an image), `message` and `changes` always get 403. Containers and volumes accept only names starting with `cap-` (creating a container requires `?name=cap-…`), and networks accept only names starting with `cap`;
   the plugin always accesses containers by name and never by id. Exec instances (`/exec/{id}/…`) cannot be filtered by name, but creating an exec already requires
   a `cap-` container.
2. **Request body (defense in depth)**: an endpoint with a body must be JSON, carry Content-Length, be ≤ 32 KiB and be fully buffered (a body larger than the buffer
   is always rejected, so an oversized body cannot be used to bypass it). Rejected (case-insensitively): privileged, keys such as `Binds` / `CapAdd` / `Devices` /
   `VolumesFrom` / `CgroupParent` / `Sysctls` / `Annotations` / `MaskedPaths` / `PortBindings`, mount types other than `volume` /
   `tmpfs`, mounts whose `Source` does not start with `cap-` (the kernel's or another service's volumes cannot be mounted), host / container namespace modes, a `SecurityOpt` other than `no-new-privileges`, runtimes other than runc / runsc,
   networks other than `none` / `cap…`, any `\u` escape and non-ASCII byte (Go's JSON decoding folds key names by Unicode,
   so `"Bindſ"` would be treated as `Binds`; an exec command may contain Chinese, and only `\u` and non-ASCII in key names are rejected), duplicate keys that would bypass a "must be a given value" check;
   a volume cannot carry the local driver's `device` / `o` / `type` (which could make it a bind), and a network can only be bridge. The create container / volume /
   network request bodies the plugin generates itself are all ASCII, and a non-ASCII value (image names, tags and allowlist host names must use punycode) is reported as an English error in the plugin itself.
   **This is only a regex backstop, not JSON parsing; the main line of defense is network position** (see the deployment requirements below).

**Deployment requirement**: whoever can reach the proxy can almost control Docker (the second check is only a backstop). **Never publish it on any host address**, including
`127.0.0.1`: on Docker Desktop a container on an ordinary bridge network can reach the host loopback through `host.docker.internal`; on Linux
the bridge gateway address can also reach ports the host listens on. In production, put it only on the internal network the kernel is on, with no port mapping, and do not attach sandboxes to that network; on a separate Docker host, publish it only on that host's private address ([Run the Docker host](#run-the-docker-host)).
To let the local kernel connect, the dev compose publishes it on `127.0.0.1:2375`: use that for local development only.
Every sandbox reaches Docker through the proxy only and its egress proxy refuses loopback and private addresses.

## Run the Docker host

The super admin's setup guide `guides/docker-host.md` (place `extension-deployment`, shown in the
device section of the extension's page under its fields) covers the same ground for the admin
console; this section is the reference.

**What has to run**: a Docker Engine 25 or newer on Linux; the socket proxy (HAProxy with core's
[`docker/sandbox-proxy/haproxy.cfg`](https://github.com/capybara-hq/core/blob/main/docker/sandbox-proxy/haproxy.cfg),
the only container that mounts `/var/run/docker.sock`, listening on 2375); and the sandbox and
egress images of this plugin's version ([Images](#images)). The proxy has **no TLS and no
authentication** (plain HTTP, `bind :2375`): network position is its only protection. Keep it on a
private network that only the kernel reaches, or put your own TLS tunnel (WireGuard, stunnel, an SSH
tunnel) in front of it; never publish it on a public address or `0.0.0.0`.

Three ways to run it:

1. **The bundled Docker Compose** (core's `docker/compose.yaml`): nothing to do. `sandbox-proxy`
   runs on the internal `sandbox` network, which only the kernel roles join, without a published
   port, and Compose sets `endpoint` to `tcp://sandbox-proxy:2375`
   (`CAPYBARA_DEVICE_DOCKER_ENDPOINT` overrides it) and `runtime` to `runc`
   (`CAPYBARA_DEVICE_DOCKER_RUNTIME`). Values from the environment show read-only in the admin console.
2. **On the kernel's host, by hand**: run the proxy (`haproxy:3.2-alpine`, pinned by the digest
   core's `docker/compose.yaml` uses, `--user root`, the socket and `haproxy.cfg` mounted) on a Docker
   network that every kernel role (`api`, `worker`, `gateway`) joins, with no published port, and
   set `endpoint` to `tcp://<container name>:2375`. Name that network so it does not start with
   `cap` (the proxy admits `cap…` networks for device containers) and never attach devices to it.
3. **On a separate Docker host**: run the proxy on that host (it must mount that host's socket) and
   publish 2375 only on the host's **private** address, for example `-p 10.0.0.5:2375:2375` on a
   private network, VPN or WireGuard interface; set `endpoint` to `tcp://10.0.0.5:2375`.
   - **Every kernel role must reach it**: `worker` (tool calls), `gateway` (live views,
     `/device/stream`) and `api` (plugin UI routes). Nothing else on that host: commands, files,
     services and streams all go through the proxy.
   - Allow only the kernel's hosts to connect (a cloud security group, or the `DOCKER-USER` iptables
     chain: published Docker ports bypass `ufw`). Use a private range (`10/8`, `172.16/12`,
     `192.168/16`, `100.64/10`): the devices' egress proxies always refuse those, so a device cannot
     reach the proxy either.
   - With the kernel on Docker Compose, set `CAPYBARA_DEVICE_DOCKER_ENDPOINT=tcp://10.0.0.5:2375` and
     `CAPYBARA_SANDBOX_PROXY_SCALE=0` (no bundled proxy) in `.env`, then `docker compose up -d`
     (core's `docs/deploy/README.md`, "Docker devices on a separate host").
   - **Egress and host addresses change**: with a local endpoint (a UNIX socket or a loopback
     address) the plugin adds this machine's interface addresses to the denied ranges; with a remote
     host it cannot know them, so list the Docker host's public addresses (and your other addresses
     reachable from it) in `deniedCidrs` (see [The Docker host's own addresses](#network-and-egress)).
   - The runtime (gVisor) and the images belong to the Docker host: install and register `runsc`
     and pre-pull the images there.

**Runtime**: `runsc` (gVisor, the default) needs gVisor installed on the Docker host and registered
with its daemon as `runsc` (`docker info` lists the runtimes); `runc` makes every device share the
host kernel, for single-organization or trusted deployments only.

**Images**: pre-pull both on every Docker host (`docker pull
ghcr.io/capybara-hq/capybara-sandbox:<plugin version>` and `…-egress:<plugin version>`); offline,
build them yourself and set the kernel's `sandbox.image` and this plugin's `egressProxyImage`
([Images](#images)).

**Local development** (a capybara-hq/core checkout): start the dev proxy, published on
`127.0.0.1:2375` for local development only, and configure the plugin with `runc` (Docker Desktop has
no gVisor), in the admin console or in the kernel's `.env`:

```bash
docker compose -p capybara-dev -f docker/compose.dev.yaml --profile sandbox up -d sandbox-proxy
# .env of the kernel (pnpm dev:kernel)
CAPYBARA_EXTENSION_CONFIG__DEVICE_DOCKER__ENDPOINT=tcp://127.0.0.1:2375
CAPYBARA_EXTENSION_CONFIG__DEVICE_DOCKER__RUNTIME=runc
```

## Lifecycle

| Operation | What it does |
|---|---|
| `createFileSystem` | Creates the volumes `<name>-workspace` (with the `volumeDriver` size option), `<name>-skills`, `<name>-services` (device service state; with `volumeDriver`, sized `min(diskMb, 2048)` MB) and `<name>-bg` (the background commands' records, plain local), labelled `dev.capybara.sandbox.role=workspace` / `skills` / `svc` / `bg`; a volume that already exists is kept as it is (idempotent by name, never replaced); the handle id is the name |
| `destroyFileSystem` / `destroyFileSystemByName` | Force-removes the instance of the same name first (Docker refuses to remove a volume a container still uses, even a stopped one), then removes its volumes; a missing one counts as success. The kernel's one-off cleanup calls `destroyFileSystemByName("cap-<conversation id>")` for `sandbox@1` sandboxes, whose volumes `cap-<conversation id>-workspace` / `-skills` follow the same naming |
| `create` | Checks that both volumes of the file system exist and carry their role label (`GET /volumes/<name>`); otherwise it throws `FileSystemGoneError`, because Docker would silently create empty volumes for a missing mount source. A missing `<name>-services` or `<name>-bg` volume (a file system made before them) is created, empty (sized like `createFileSystem`'s). Then deletes any old instance of the same name (the kernel may have exited before recording the handle; its volumes are kept), creates (see [Network and egress](#network-and-egress)) the internal network, the egress proxy and the sandbox container, checks the volumes again (if they were removed in between, Docker made empty unlabelled ones for the mounts: the container and those volumes are removed and `create` throws `FileSystemGoneError`) and starts it. **Fencing**: the kernel's token is stamped on the sandbox container and the proxy (`dev.capybara.sandbox.fence`) and given to the proxy (`FENCE`); before replacing an old instance under the name, `create` reads its token (the higher of its labels and its running proxy's own) and throws `StaleFenceError`, touching nothing, when it is higher than the call's (a stale holder). That read and the removal are two steps (Docker has no conditional remove), so the handle carries the token too: the handle is `{ id: <name>, fence: <token> }`, and every call on it checks the container's fence label first, a replacement under the same name answering `SandboxGoneError` (`gone` for `resume`). Without a token (an older kernel) the instance is seeded with 0, so every handle then names fence 0 and the identity check cannot tell incarnations apart (fencing is off with such a kernel). Without `image` it uses the published sandbox image |
| `destroy` / `destroyByName` | Force-removes the sandbox container, the egress proxy, the internal network and the proxy's config volume (never the file system's volumes); a missing one counts as success. With a fence token, an instance whose label carries a higher token (a newer holder created it) is refused with `StaleFenceError`; `null` (the kernel's cleanup without a device lease) or no token removes without a check |
| `suspend` | Stops the sandbox container and the egress proxy (files stay on the volumes). **Processes are not preserved**: all background processes in the sandbox end and `/tmp` (tmpfs) is cleared (the background records are on the `-bg` volume and stay); E2B's pause, in contrast, keeps memory too |
| `resume` | Starts (or unpauses one that was `docker pause`d); if the container does not exist it returns `gone`. With `refuseOpenNetwork` on, a container whose labels say `open-public` (made before the setting was turned on) is not started and answers `gone` too, so the kernel recreates it under the current rule. If the egress proxy or internal network is gone, it is rebuilt: for an instance with the egress control (every instance this version creates) only on the instance's config volume `<name>-egress-conf`, which holds the list in force; when that volume is gone too (or the proxy lacks the control), `resume` answers `gone` and the kernel recreates the instance under the desired network, never a proxy rebuilt from the create-time labels, which an in-place narrowing left wider than the list in force. An instance made by an earlier version with the egress control (label `1`) is treated the same way (its list may have changed in place; its config file has no fence, so a rebuilt proxy refuses to start and `resume` answers `gone`); only an instance without any control label is rebuilt from the network and host list recorded in its labels (that version changed its proxy only to lists covering them). **A proxy on another image** than the configured `egressProxyImage` is replaced the same way, here and before every use of a running instance (auto-start, commands, operations, service starts): compared by image id once the configured image is local (pulled when missing), so a new build under the same tag (the offline route's `:local`, any moving tag) counts and the same image under another reference does not. Only the proxy container is replaced, on the same config volume and networks, with the instance's create-time token (a config file on the volume carries the list and token in force and wins); for an instance with the egress control the configured image must carry the control too, or `resume` answers `gone` (the kernel recreates the instance), never a proxy that would start from the labels. A configured image that cannot be resolved throws before the old proxy is touched. The sandbox container keeps the image it was created with until the instance is recreated (gone, destroyed after inactivity, a change of network kind, the services generation label) |
| Auto-start | When `exec` / `startBackground` / `readFile` / `writeFile` / `stat` find the container still exists but is not running (Docker returns 409: the host or daemon restarted, someone ran `docker pause` on it…), they recover it the way `resume` does (egress proxy and network in place; unpause a paused one, start a stopped one), apply the call's rules and retry once (the `device-provider@2` contract: the kernel trusts only the `running` it recorded itself). `backgroundStatus`, `backgroundTail` and `kill` never start a stopped instance |
| Concurrent use | The sessions of one device (and their sub-agents) run commands and file operations in its sandbox at the same time (independent `docker exec` instances; the socket proxy rules are unchanged). Each exec's control file carries the command's tag (`/tmp/.capybara-exec-<tag>-<uuid>`, tags checked against `SANDBOX_TAG_RE`); `kill({ tags })` kills only those commands. Concurrent auto-starts of a stopped container are idempotent (`start` answers 304; a concurrent egress proxy create answers 409, tolerated). Concurrent commands share the container's `PidsLimit` (1024) and memory. When the kill exec itself cannot start, the container restarts, which also ends live siblings' commands (a last resort) |
| `destroy` / `destroyByName` | Deletes the instance: the container, egress proxy, internal network and the egress proxy's config volume `<name>-egress-conf` (it belongs to the instance), **never the file system's volumes**; a missing one also counts as success |
| `exec` | `docker exec` (sandbox user, bash); the `actor` argument is not used (phase 1); on timeout or abort it SIGKILLs the command and all processes it spawned by session. Commands run through `/usr/bin/setsid` and `timeout -s KILL <timeout + 5 seconds>`, `timeout` looked up on the system PATH (`/usr/sbin:/usr/bin:/sbin:/bin`, root-owned) inside the wrapper, never on the image's PATH, whose first entry `/workspace/.cache/npm-global/bin` the sandbox user can write; the command itself keeps the image's PATH, and every other provider-run script (kills, file calls, the root `/skills` write) gets the system PATH (#106): when a kernel replica crashes (the timer on the plugin side is gone, and a dropped connection does not end the command) the time limit inside the sandbox is the backstop. When the exec used to kill processes cannot itself start (for example the process count has hit its limit), it falls back to restarting the whole container (`restart?t=0`): files are all on the volumes, `/tmp` is cleared, and the remaining processes in the sandbox all end. When output is truncated it backs up to a full UTF-8 character boundary |
| `readFile` / `writeFile` / `stat` | Run small `head` / `stat` scripts in the container as the sandbox user (permissions and symlinks are resolved as the sandbox user, and the volume is not written as root through the daemon) |
| `list` / `scan` (projects) | A `python3 -I` script (`src/listing.ts`, the same file as the E2B plugin's; it follows the rules of core's local device docker mode) run in the container as the sandbox user under `timeout -s KILL 30` with `PATH=/usr/local/bin:/usr/bin:/bin` (never the writable `/workspace/.cache/npm-global/bin`), the normalized path passed as argv. The reachable area is `/workspace` (core spec 2026-11-14 project root §4.2; the kernel scopes a cloud device's projects to it): a path outside it, also through a link, is refused with `ProjectPathRefusedError` and a fixed reason (en / zh) the kernel answers as `device.project_refused`, and the owner browse (`browse`: `stat` / `list` / `scan`, what the kernel adds projects through) refuses such a path the same way before anything runs, so the device page explains the refusal when the project is added; a link whose target leaves it is not a directory. `scan` walks breadth-first, at most 500 directories, two levels below the base, without following links. An abort returns at once; the read-only script ends at its time limit at worst. Needs python3 and timeout in the image (a clear error otherwise; so is a listing that hits the 30 s limit) |

Resources for each device (`<name>` = `cap-device-<device id>`): the instance is the container `<name>`, the egress proxy `<name>-egress` and the
internal network `<name>-net` and the egress proxy's config volume `<name>-egress-conf` (the list in force, mounted only in the proxy at `/config`); the file system is the volumes `<name>-workspace` (`/workspace`), `<name>-skills` (`/skills`) and `<name>-services` (`/var/lib/capybara/svc`, device service state). All carry the labels
`dev.capybara.sandbox=1`, `dev.capybara.sandbox.name=<name>` and `dev.capybara.sandbox.role=<role>`.

## Isolation and limits

- **Runtime**: devices run under gVisor's `runsc` by default, so model code from every organization talks to gVisor's user-space
  kernel rather than the host kernel. Register it in the Docker daemon before the first device is made
  ([install guide](https://gvisor.dev/docs/user_guide/install/): `runsc install` and a daemon restart; `docker info` then lists
  `runsc` under Runtimes). A daemon without it answers `create` with
  `unknown or invalid runtime name`, which the plugin turns into an error naming the setting. `runtime: "runc"` is an explicit
  opt-out for a single-organization or otherwise trusted deployment (and for Docker Desktop, which has no runsc): under runc every
  device shares the host kernel, so one kernel exploit crosses organizations. The runtime applies to instances created afterwards;
  an existing instance keeps its runtime until it is recreated.
- Commands and file operations run as non-root (uid 1000); the container's main processes (`Init`'s tini and `sleep infinity`) run as root
  (`User: 0:0`, with all capabilities dropped too): the sandbox user cannot signal them, and `kill 1`, `pkill sleep` and `kill -9 -1` cannot stop
  the container. Every exec specifies the user explicitly; a manual `docker exec` without `-u` runs as root (with no capabilities).
- `CapDrop: ALL`, `no-new-privileges`, a read-only root filesystem, `Init` (reaps zombie processes), `PidsLimit` 1024, private IPC.
- **Chromium runs without its own sandbox** (`--no-sandbox`, plugins#286). The container is the boundary: the agent can already
  run arbitrary commands in it, so a browser renderer escape gains nothing beyond that. Chromium's sandbox needs unprivileged
  user namespaces, which Docker's default seccomp profile blocks without `CAP_SYS_ADMIN`; enabling it would mean a wider seccomp
  profile for every command in the device (rejected) or a separate browser container (not planned now). The provider
  refuses any `SecurityOpt` other than `no-new-privileges` for services.
- cpu → `NanoCpus`; memory → `Memory` (`MemorySwap` the same value, so no swap is used).
- `/tmp` is tmpfs (`nosuid,nodev`), sized at half the memory and no more than `diskMb`, and counts against the memory quota; it is cleared after suspension.
- `/dev/shm`: `ShmSize = min(1 GiB, memoryMb / 4)` for every instance (Chromium and other shared-memory users); it
  counts against the memory quota too.
- `/skills` is **mounted read-only**; the same volume is also mounted writable at `/opt/capybara/skills` (`/opt/capybara` is owned by root, 0700,
  so the sandbox user cannot enter it, nor get in through a symlink), and the plugin's `writeFile("/skills/…")` writes through it as root inside the container.
- **Disk**: the root filesystem is read-only, and all writes land on the workspace volume and `/tmp`. `--storage-opt size` limits only the container's writable layer,
  which is meaningless for a read-only root filesystem, so it is not used. The workspace volume size takes effect only when `volumeDriver` is set and that driver supports the `size` option;
  **the default local driver does not limit volume size** (`diskMb` has no effect). When you need a hard limit, use a volume driver that supports quotas, or configure an XFS project quota and the like
  on the Docker volume directory on the host.

**Command time limit**: a single command runs at most `sandbox.limits.maxCommandSeconds`, and no more than the time left in the run it belongs to (`runtime.maxRunSeconds`,
default 900 seconds, Ruling M20). To run long commands, raise `runtime.maxRunSeconds` to at least `maxCommandSeconds`.

**Limits take effect only at creation**: `cpu` / `memoryMb` are written into the container at `create`; the network is not a limit but the rules each call carries. `diskMb` is written into the workspace volume at `createFileSystem`. Any other
change (cpu, memory) affects only instances created afterwards; an existing instance (including one resumed after hibernation) keeps its limits until it is destroyed and recreated (destroyed for inactivity, then
recreated on the next use with the same files); the volume size stays for the life of the device. Likewise an existing file system keeps the volume driver and size it was
created with: a workspace volume made before `volumeDriver` was configured stays on the local driver with no size limit, and changing `volumeDriver` or `diskMb`
reaches only file systems created afterwards (a new device, or resetting the device's files).

## Network and egress

Every call carries its rules (`OperationRules`, `device-provider@2`): the public network (`"open"` or an allowlist), the private
hosts the call may reach and the write roots (always the whole instance here: the device has no owner). The plugin holds no network
setting of its own, and its labels carry none; the container is the sandbox.

- **Every instance is proxied.** The sandbox joins only an `Internal` internal network on which there is only its egress proxy; the
  proxy's other leg joins the shared network. A direct connection that bypasses the proxy does not work (no exit; Docker's embedded
  DNS does not resolve external names there). The sandbox gets `HTTP_PROXY` / `HTTPS_PROXY`, `ALL_PROXY`, `GRPC_PROXY` (CONNECT on
  any port) and `GIT_SSH_COMMAND` through the proxy's SOCKS5 listener; `NO_PROXY` is loopback, which is the instance's own and open:
  a listener one command starts is reached from the next.
- **The proxy starts closed** (an empty allowlist, no private host). Before each work call, `ensureService`, `create` and `resume`
  the plugin applies the call's rules through the proxy's control socket (`node proxy.mjs control apply`, run through the Docker
  exec API; the socket is on a tmpfs only the proxy container reaches). The public network replaces the one in force: **the most
  recent rules received win**, for the whole instance. A narrower network closes every connection the new rules no longer cover
  (HTTP forward, CONNECT, SOCKS, also those still resolving or connecting) before the call answers, so it applies at once to running
  background commands and device services. Nothing but the records of the commands that ran is persisted: a proxy that restarts is
  closed again until the next apply, never wider than the latest rules. `refuseOpenNetwork` makes every call carrying the open
  public network fail with an error naming the setting.
- **Private hosts** (declared: `privateHosts: true`). A private address (private, CGNAT, ULA: the SDK's `DEVICE_PRIVATE_CIDRS`, copied
  as `PRIVATE_CIDRS` in `proxy.mjs`) is admitted only for a host the call lists (`host`, `host:port`, an IP literal), and only for
  that command: each command's proxy variables carry the credentials `capybara:<tag>` (the proxy authenticates nobody), and the
  proxy admits a private host for a request only when that tag's list names it. A request without credentials (a device service,
  the SOCKS listener, so `git` over ssh) is held to the instance's private hosts, those of the latest `ensureService` rules. A
  refused private host is reported in the exec result's `network.asks`, an admitted one that was reached in `network.privateAccess`
  (deduplicated, at most 20 each, read from the proxy's `control report`; `backgroundStatus` carries them too).
- **Never admitted, listed or not**: the metadata and link-local ranges (`DEVICE_METADATA_CIDRS`, copied as `METADATA_CIDRS`; the
  metadata addresses inside CGNAT included), loopback of the proxy container, every other closed class (multicast, reserved,
  NAT64...), the deployment's `deniedCidrs` and the Docker host's own addresses (a local endpoint). A refused metadata address is
  never reported as an ask. `test/egress-proxy-classes.test.ts` keeps both copies equal to the SDK's and proves
  `a listed private host is admitted, metadata never`.
- **Public hosts**: in `allowlist` a name matches exactly or `*.example.com` matches any subdomain (not `example.com`); IP literals
  are refused. The proxy resolves first and every resolved address must be public (or a listed private one); a name that resolves to
  a closed address is refused (DNS rebinding such as `10.0.0.1.nip.io`), then it connects to an address it checked, never
  resolving twice. A name the host's resolver answers with a fake IP (`198.18.0.0/15`) is resolved again through DNS-over-HTTPS
  (`FAKE_IP_DNS`, a copy of the SDK's `SANDBOX_FAKE_IP_DNS`) and only that answer is judged; when it fails the name is refused.
  A refusal answers 403 with its reason as the status phrase (`REFUSAL_REASONS`); a host off the allowlist adds "An org admin can add it to the org's allowlist." to its text. A plain-HTTP request the proxy refuses reaches
  `curl` as a 403 body (exit code 0 unless `-f`); an HTTPS request fails at CONNECT.
- **No host gateway, no IPv6**: the internal network is made with `com.docker.network.bridge.inhibit_ipv4: "true"` and
  `EnableIPv6: false` (Docker Engine 25 or newer, checked at the first create). An instance whose network predates it, or made before
  `device-provider@2` (the `dev.capybara.sandbox.services` generation label), answers `gone` on resume and the kernel recreates it,
  files kept.
- **The Docker host's own addresses**: with a local endpoint the plugin adds this machine's non-loopback interface addresses to the
  proxy's denied ranges. With a **remote** Docker host it cannot know them: list them in `deniedCidrs`.
- `/dev/shm`, PidsLimit 1024, the read-only root file system, uid 1000, `CapDrop: ALL` and `no-new-privileges` are the same for every
  instance.

**What the allowlist guards against and what it does not**: it cannot stop data being sent to a host on the allowlist (`git push`
to github.com, publishing to npm / PyPI). The proxy sees only the host name and destination IP. For orgs that handle sensitive data,
narrow the org's device network to an allowlist, set the sandbox tool policy to ask, or set `refuseOpenNetwork`.

## Device services and streams

`ensureService` / `stopService` / `serviceStatus` / `serviceRequest` / `openStream` (core's browser use design §5–6): one long-lived
named process per device, started on an extension's behalf after the kernel's command review, reached only through the provider.
Services are keyed by their id `<extension>.<name>` (the kernel namespaces every name, core#817).

- **Isolation (plugins#210)**: the manager, every service and the socket relay run as the image's `capybara-svc` user (uid / gid
  1100), never as the sandbox user agent commands run as. Its state root `/var/lib/capybara/svc` and run root `/run/capybara-svc`
  are that user's, 0700, so an agent command can neither read a service's state (a browser profile with its cookies), nor reach
  its socket, nor signal or inspect its process (`/proc/<pid>/environ`, `cwd`); `test/services.test.ts` proves each. The service
  writes only its own directories and `/workspace/downloads`, which the provider makes (as the sandbox user, mode 2777, setgid) so
  what it saves stays the agent's group; any user in the device can write that directory, so a service saves there only into files
  it creates exclusively and checks (the browser does). Its environment drops every variable naming a workspace path (the agent's
  caches) and gets its own `HOME`, XDG directories and `TMPDIR`. Every service of a device shares that one user: services are not
  isolated from each other (extensions are full trust; one service is declared today).
- **Upgrade**: an instance made before isolated services (no `dev.capybara.sandbox.services=2` label) answers `gone` on resume,
  so the kernel recreates it on the same files and the current image, ending its old services; a running one that a start finds
  without the service user gets its old services (the sandbox user's) killed and the "predates" answer.
- **Browser (plugins#209)**: the image ships the browser plugin's Chromium (Playwright's full build, pinned to its
  playwright-core: `tools/checks/test/browser-pin.test.ts`) in `/opt/capybara-browsers`, root-owned and read only; services get it
  as `PLAYWRIGHT_BROWSERS_PATH`, so no service runs a browser it or an agent command could replace (an image pinned to another
  revision still serves its own, read only; without one the browser refuses to start). About 412 MB unpacked
  (linux arm64), +0.43 GB on the image; the first launch in a device takes about 0.2 s (nothing is downloaded).

- **Process**: the provider runs its service manager (`src/services.ts`, `python3 -I`, standard library, shared byte for byte with
  device-e2b) in the container as `capybara-svc`. `ensure` takes the service's lock, keeps a running service as it is (an
  `ifRunning` ensure never starts anything and leaves a stopped container stopped), writes the spec's files into the state
  directory, then forks `node <stateDir>/<entry> <args>` (`/usr/local/bin/node`) into its own session with the state directory as
  its working directory, and answers once the service listens on its socket (or reports its exit with the tail of its log). The
  process outlives the exec that started it (Docker reparents it to the container's init) and is not one of the exec commands:
  a `kill` of command tags leaves it alone. Nothing restarts a service that exited: the kernel's next ensure does, reviewed again.
- **State directory**: `/var/lib/capybara/svc/<id>` on the device's own volume `<name>-services` (the pre-isolation
  `<name>-svc`, the sandbox user's, is removed at the next `create` and with the file system), created and removed with the
  workspace volume (so a files reset or device deletion removes it; a `<name>-svc` volume left from a lost file system of the
  same name is removed when `createFileSystem` has to make the workspace volume anew) and **outside the workspace**: no project root, Glob / Grep,
  share or delivery reaches a service's state (a browser profile's cookies). The image makes `/var/lib/capybara/svc` `capybara-svc`'s
  (0700) and Docker copies that owner onto the empty volume at its first mount. An instance of an image from before isolated
  device services has no `capybara-svc` user: `ensureService` refuses ("This device's image predates isolated device services
  …"; a status or stop answers stopped): the device page has no action that recreates only
  the instance, so the answer names the ways it happens (the instance recreated after a period without use, or the device deleted
  and created again). A recreate on the current image over the same files restores it: the volume is still empty, so Docker
  copies the image directory's owner onto it. Files are written without following links and only into regular files: every directory
  is opened `O_NOFOLLOW` below the state root and every file `O_NOFOLLOW | O_NONBLOCK` relative to its directory, then checked to be
  a regular file, so a link or a FIFO planted there (by the service itself) fails the ensure at
  once instead of redirecting or blocking the write. The service's code stays in its state directory (no separate `codeDir`; agent commands cannot
  reach it, and a start re-hashes the files against their digest, so a service that changed its own code gets the files again); files a newer version no longer ships stay
  there until the service removes them or the device's files are reset.
- **Disk**: with `volumeDriver` set, `<name>-services` is made with the same driver and `DriverOpts.size` of `min(diskMb, 2048)` MB,
  so a service (a browser's profile, cache and downloaded Chromium) cannot fill the host's disk; a file system made before it
  gets the sized volume at its next `create`. Without `volumeDriver` the volume is a local one with no size limit, like the
  workspace's.
- **Operation roots**: `/var/lib/capybara/svc` and `/run/capybara-svc` are refused as read and write roots of an operation
  (`protectedRoot`), so no reviewed command scope names a service's state or socket.
- **Runtime files**: `/run/capybara-svc/<id>/` (0700): `pid` (pid, process start time, boot id, `startedAt`), `sock` (the
  socket, `CAPYBARA_SERVICE_SOCKET`), `lock`, `log`, `tmp/` (`TMPDIR`). `/run/capybara-svc` is a tmpfs owned by `capybara-svc`, so a stop, a suspension, a restart fallback or a recreate
  wipes them; a pid record also counts only while its process runs with the recorded start time, so it never claims a dead or
  reused pid.
- **Environment**: the instance's (with its egress proxy variables `HTTP_PROXY` / `HTTPS_PROXY` = `http://<proxy>:3128`, so a
  browser's `--proxy-server` goes through the proxy), `PATH=/usr/local/bin:/usr/bin:/bin`, the spec's `env`,
  `CAPYBARA_SERVICE_SOCKET` and `CAPYBARA_SERVICE_STATE`.
- **Files, digest first**: a start sends the files' digest (sha256 over the files in path order: path, NUL, byte length, NUL,
  bytes) and their paths, never the files; the manager starts from the files in the state directory when its `.files-digest`
  record matches and the files there still hash to it, and otherwise answers "files needed", after which the provider sends the
  files (checked against the digest, written, the record replaced by a temp file and rename). A restart of an unchanged service
  therefore moves no file bytes. The service's environment also names the device's workspace root
  (`CAPYBARA_SERVICE_WORKSPACE=/workspace`).
- **Network changes**: the egress proxy enforces the device's allowlist live (an in-place apply swaps the list and closes every
  connection the new list does not cover; a change of kind recreates the container, and the service with it), so an `ifRunning`
  ensure after an allowlist change has nothing to re-apply.
- **Suspend / destroy**: `docker stop` and the container's removal end the service with every process.
- **Requests and streams**: an exec of the socket relay, run inline (`node --input-type=module -e <SOCKET_RELAY_SOURCE> <socket>`,
  so every instance has it whatever image it was made from), with stdin attached: the relay connects to the socket, says `ready`
  on stderr, then copies bytes both ways; the framed service protocol (`encodeServiceMessage`) rides the exec's stdin and its
  demultiplexed stdout. A failed connect is "not running". The relay exits when either side closes (closing the stream closes the
  exec's connection, which ends the relay's stdin). A request opens one relay per call. Unread messages are bounded: above 8 MiB
  queued the exec's connection is paused (resumed at half); `stopService` also kills any relay left connected to the service.
- **Residual**: the service runs as the sandbox user, like every command in the device, so a command can stop it, read its state
  directory or replace its socket; the device is one trust domain.
- **Residual (relay)**: a relay lives as long as its exec's connection. A kernel replica that dies mid-stream closes that
  connection with its process, Docker ends the relay's stdin and the relay exits; there is no idle timeout of its own (a
  keepalive would have to pass through the service protocol), so a connection held open by a hung, still-living replica keeps
  its relay until `stopService` or a suspension.

## Tagged commands

Every command carries a tag (`SANDBOX_TAG_RE`, one per command, never reused on a device). `exec` runs it as `docker exec` as the
sandbox user (uid 1000) in the exec wrapper (`setsid`, the in-sandbox `timeout` a few seconds after `timeoutMs`, a control path
`/tmp/.capybara-exec-<tag>-<uuid>`), with `cwd` and `env`, under the command's own proxy credentials. There is no staged runtime, no
root agent and no operation record: the instance is the sandbox. Work calls (`exec`, `startBackground`, `readFile`, `writeFile`,
`stat`, `ensureService`, `resume`) first check the handle's incarnation (a replacement under the same name answers
`SandboxGoneError` before anything reaches its egress proxy), then apply their rules.

- **Records live as long as the device.** The egress proxy writes a file per tag on the instance's config volume the first time it
  applies a call's rules for it (the record that the tag ran and when). The device's `<name>-bg` volume, mounted in the sandbox at
  `/var/lib/capybara/bg` (and read only in the proxy at `/bg`), holds each background command's exit record, start marker and pid
  (a few bytes per tag, never removed; only the commands that run have a pid record, and only spools are listed when old output is pruned) and its output spool (the newest 64 finished spools are kept: older output is gone and
  `backgroundTail` of it answers empty; the exit record stays). Nothing is in tmpfs.
- **`startBackground`** applies the rules and then launches a small supervisor (`BACKGROUND_SCRIPT` in `src/operations.ts`, inline
  python3 standard library, as the sandbox user) once per tag: the launch is guarded by an exclusive start marker, so a repeated
  start answers the first start's time (the proxy's record) and starts nothing, and a start that a dead replica registered but
  never launched (a marker without a supervisor pid, older than 30 s) is launched by the retry. The supervisor double-forks,
  outlives the exec's connection and runs the wrapper; it spools the output as stream-tagged frames (at most `maxOutputBytes`) and
  writes the exit code last.
- **`backgroundStatus`** is `running` while the wrapper or the supervisor lives (found in `/proc`), `exited` with the code once the
  exit record exists (null when a signal ended it or the container stopped under it), and `unknown` for a tag the proxy never
  recorded. On a stopped instance nothing of the sandbox starts: the plugin starts only the egress proxy (closed, as a resume would
  find it, and left running) and reads the tag's record and exit code from it, so `unknown` still means "never ran". `backgroundTail`
  reads a window of the spool by combined byte offset, split by stream and never inside a UTF-8 character; a stopped instance
  answers empty. A missing container throws `SandboxGoneError`.
- **`kill({ tags })`** matches whole tags (`ab` never touches `ab-cd`), kills each command's process tree and answers the tags that
  were running. When the kill script cannot start (the process limit), the container restarts, which ends every command in it.
- **Foreground tags** are known through the proxy's record only (they leave nothing on the device's volume): a device whose proxy volume was lost and recreated no longer knows them, while a background tag's start marker on the device's own volume keeps it from ever reading `unknown`.
- **Trust domain.** The commands run as the same uid as the records and the proxy credentials: an agent command can read or forge
  `/var/lib/capybara/bg/*` and the tag in its proxy credentials. That only misattributes its own device's records (a forged tag's
  asks, a wrong exit code); it never widens what a call may reach (the proxy admits a private host only from the list the
  kernel applied for that tag).
- **Private hosts are per command.** A host revoked for the instance still reaches work that is already running under its tag
  until that tag ends; the kernel owes a kill of the tags holding a revoked host (plan Task 4). New commands carry the new rules.
- A write root other than the whole instance, `outsideSandbox` and an `owner` approval are refused with `SandboxScopeDeniedError`.

## Test-only options

The second parameter of `createDockerSandbox(config, testOptions)` can be passed only by code that calls it directly; the plugin config cannot set it:

- `labels`: adds extra labels to all resources (tests clean up by label);
- `egressTestHosts`: the egress proxy pins these host names to the given IPs and exempts them from the private-address check (in `allowlist` mode they must also be on the list),
  so that a local HTTP service in a test can serve as an allowed target. It is passed in through the proxy container's environment variable `CAPYBARA_EGRESS_TEST_HOSTS`.
- `egressTestResolve`: the egress proxy's resolver answers these host names with the given IPs, with no exemption (the answer is
  judged like any resolved address), so a test can allowlist a name that resolves into a closed class. Passed in through
  `CAPYBARA_EGRESS_TEST_RESOLVE`.
- `backgroundLaunchBarrier` (a file a background supervisor waits for after it recorded itself and before its final admission
  check) and `afterRevokeKill` (runs inside `revokeOperation` between the kill and the final tombstone): readiness hooks for the
  start/revoke, start/stop and restart race tests.

## Tests

`test/egress-proxy*.test.ts` (the closed, private and metadata classes against the SDK, the proxy's modes, `a listed private host is
admitted, metadata never`, the control socket, the per-command private hosts and the tag records), `test/manifest.test.ts`
(including refusals and earlier instances against a stub Docker API) and `test/network.test.ts` need no Docker. `test/device-docker.test.ts`,
`test/concurrent.test.ts`, `test/list-scan.test.ts` and `test/permission-scopes.test.ts` need Docker (skipped without it): they build the test
images once (tagged by the content of their build context, shared by the files and kept for later runs; remove old
`capybara-sandbox*:test-*` tags with `docker rmi`), start the socket proxy and clean up by label at the end; the runsc cases run only
when the daemon has runsc registered. `test/permission-scopes.test.ts` runs `runDeviceProviderConformance` (from
`@capybara-hq/testing`) against the actual provider, image and socket proxy, with a private echo container on the Docker bridge as the
private host, plus the provider's own cases: hardening, background commands (status, tail, kill, a repeated start), whole-tag kills,
the records across a suspend, per-command private hosts, a narrowing applied to a running command, loopback, and gone instances.
Through a real kernel: `test/sandbox-tools.smoke.test.ts` and `test/sandbox-artifacts.dual.test.ts`. The socket proxy starts from
`test/sandbox-proxy/haproxy.cfg`, an exact copy of capybara-hq/core's
[`docker/sandbox-proxy/haproxy.cfg`](https://github.com/capybara-hq/core/tree/main/docker/sandbox-proxy/haproxy.cfg).

## Icon

`icon.svg`: the Docker mark (owner: Docker, Inc.), downloaded on 2026-11-08 from Docker media resources,
https://www.docker.com/company/newsroom/media-resources/ (Docker-Logos-1.zip,
docker-mark-ocean-blue.svg). It is a trademark of its owner, used only to identify the service this
plugin connects to; the plugin is not affiliated with or endorsed by the owner. The artwork is
unchanged except for removing editor metadata and setting a square viewBox.

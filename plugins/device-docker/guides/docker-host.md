# Set up the Docker host

{{pluginName}} runs each device as a container on a Docker Engine. The platform never uses the
Docker socket itself: it calls a **socket proxy** that allows only the Docker Engine API calls this
plugin makes. **Docker proxy endpoint** is the address of that proxy, never the Docker socket.

## What has to run

- **Docker Engine 25 or newer** on a Linux host. It runs the device containers, their egress
  proxies and their volumes.
- **The socket proxy**: HAProxy with the config of
  [`docker/sandbox-proxy/haproxy.cfg`](https://github.com/capybara-hq/core/blob/main/docker/sandbox-proxy/haproxy.cfg)
  from capybara-hq/core. It is the only container that mounts `/var/run/docker.sock`, and it
  listens on port 2375.
- **Two images**, tagged with this plugin's version: the sandbox image
  `ghcr.io/capybara-hq/capybara-sandbox:{{pluginVersion}}` and the egress proxy image
  `ghcr.io/capybara-hq/capybara-sandbox-egress:{{pluginVersion}}`.

The proxy has **no TLS and no authentication**: whoever reaches port 2375 nearly controls Docker
on that host. Only the platform's kernel may reach it, over a private network, or through a TLS
tunnel of your own (WireGuard, stunnel, an SSH tunnel). Never publish it on a public address, and
never on `0.0.0.0`.

## Choose how to run it

### With the bundled Docker Compose

Nothing to do. Compose starts `sandbox-proxy` next to the kernel on an internal network and sets
the endpoint to `tcp://sandbox-proxy:2375`. A value that comes from the environment shows here
read-only. Compose also sets the runtime to `runc` (see "Runtime" below);
`CAPYBARA_DEVICE_DOCKER_RUNTIME=runsc` in `.env` switches it to gVisor.

### On the kernel's host, by hand

Run the proxy as a container on a Docker network that the kernel's containers (every role: `api`,
`worker` and `gateway`) join too, with no published port. Give that network a name that does not
start with `cap-` (the proxy lets the plugin attach containers to `cap-…` networks), and never attach
device containers to it.

```bash
mkdir -p /etc/capybara
curl -fsSLo /etc/capybara/haproxy.cfg \
  https://raw.githubusercontent.com/capybara-hq/core/main/docker/sandbox-proxy/haproxy.cfg
docker network create --internal kernel-docker
docker run -d --name sandbox-proxy --restart unless-stopped --user root \
  --network kernel-docker \
  -v /var/run/docker.sock:/var/run/docker.sock \
  -v /etc/capybara/haproxy.cfg:/usr/local/etc/haproxy/haproxy.cfg:ro \
  haproxy:3.2-alpine
```

Pin the HAProxy image by the digest core's `docker/compose.yaml` uses. Then set the endpoint to
`tcp://sandbox-proxy:2375`.

### On a separate Docker host

Devices can run on another machine than the kernel. Run the proxy **on the Docker host** (it must
mount that host's socket, and its config file as above), and publish port 2375 **only on that host's private address**: an
address in a private range (`10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`) or `100.64.0.0/10` on
a private network, a VPN or a WireGuard interface, which the egress proxies of the devices always
refuse.

```bash
docker run -d --name sandbox-proxy --restart unless-stopped --user root \
  -p 10.0.0.5:2375:2375 \
  -v /var/run/docker.sock:/var/run/docker.sock \
  -v /etc/capybara/haproxy.cfg:/usr/local/etc/haproxy/haproxy.cfg:ro \
  haproxy:3.2-alpine
```

- Replace `10.0.0.5` with the Docker host's private address and set the endpoint to
  `tcp://10.0.0.5:2375`.
- **Every kernel role must reach it**: `worker` runs tool calls, `gateway` opens live views and
  `api` serves plugin pages. The kernel needs nothing else on that host: commands, files and live
  views all go through the proxy.
- **Allow only the kernel's hosts** to connect to port 2375 (a cloud security group, or the
  `DOCKER-USER` iptables chain: Docker's published ports bypass `ufw` and most host firewalls).
- With Docker Compose on the kernel's side, turn the bundled proxy off and point the endpoint at
  the Docker host in `.env`, then run `docker compose up -d`:

```dotenv
CAPYBARA_DEVICE_DOCKER_ENDPOINT=tcp://10.0.0.5:2375
CAPYBARA_SANDBOX_PROXY_SCALE=0
```

- **The Docker host's own addresses**: with a local endpoint the plugin refuses the host's own
  addresses from inside devices; with a remote host it cannot know them. List the Docker host's
  public addresses (and any other address of yours reachable from it) in **Extra denied address
  ranges**, or an open-network device can reach services that host exposes.
- Pre-pull the images on the Docker host, and install gVisor there if you use `runsc`: the runtime
  and the images belong to the host that runs the containers, not to the kernel's host.

## Runtime

- `runsc` (gVisor, the plugin's default) gives each device its own kernel. Install gVisor on the
  Docker host and register it with the Docker daemon as the runtime `runsc` first; `docker info`
  lists the registered runtimes. Without it, creating a device fails with an error that names this
  setting.
- `runc` makes every device share the host's kernel: one kernel exploit crosses organizations.
  Choose it only for a single-organization or otherwise trusted deployment.

## Images

The plugin pulls a missing image when a device first starts, and a pull of several hundred MB can
run past that tool call's time limit. Pre-pull both images on every Docker host:

```bash
docker pull ghcr.io/capybara-hq/capybara-sandbox:{{pluginVersion}}
docker pull ghcr.io/capybara-hq/capybara-sandbox-egress:{{pluginVersion}}
```

**Offline** (no access to ghcr.io): build both images from `plugins/device-docker/image` and
`plugins/device-docker/egress-proxy` of capybara-hq/plugins, or push them to your own registry.
Then set the kernel setting `sandbox.image` (`CAPYBARA_SANDBOX__IMAGE`) to the sandbox image and
**Egress proxy image** here to the egress image.

## Local development

In a capybara-hq/core checkout, start the proxy of `docker/compose.dev.yaml`. It publishes
`127.0.0.1:2375`, for local development only:

```bash
docker compose -p capybara-dev -f docker/compose.dev.yaml --profile sandbox up -d sandbox-proxy
```

Set the endpoint to `tcp://127.0.0.1:2375` and the runtime to `runc` (Docker Desktop has no
gVisor), here or in the kernel's `.env`:

```dotenv
CAPYBARA_EXTENSION_CONFIG__DEVICE_DOCKER__ENDPOINT=tcp://127.0.0.1:2375
CAPYBARA_EXTENSION_CONFIG__DEVICE_DOCKER__RUNTIME=runc
```

More detail: the plugin's
[README](https://github.com/capybara-hq/plugins/blob/main/plugins/device-docker/README.md#run-the-docker-host).

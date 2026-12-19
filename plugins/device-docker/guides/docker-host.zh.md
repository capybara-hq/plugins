# 配置 Docker 主机

{{pluginName}} 把每台设备作为一个容器运行在 Docker Engine 上。平台从不直接使用 Docker socket：它调用一个
**socket 代理**，代理只放行本插件用到的 Docker Engine API 调用。**Docker 代理地址** 填的就是这个代理的地址，
不能填 Docker socket 本身。

## 需要运行什么

- **Docker Engine 25 或更新版本**，运行在 Linux 主机上。设备容器、它们的出站代理和数据卷都在这里。
- **socket 代理**：HAProxy，配置用 capybara-hq/core 的
  [`docker/sandbox-proxy/haproxy.cfg`](https://github.com/capybara-hq/core/blob/main/docker/sandbox-proxy/haproxy.cfg)。
  它是唯一挂载 `/var/run/docker.sock` 的容器，监听 2375 端口。
- **两个镜像**，标签是本插件的版本：沙箱镜像 `ghcr.io/capybara-hq/capybara-sandbox:{{pluginVersion}}`
  和出站代理镜像 `ghcr.io/capybara-hq/capybara-sandbox-egress:{{pluginVersion}}`。

代理**没有 TLS，也没有认证**：能连上 2375 端口的人几乎就能控制那台主机上的 Docker。只能让平台内核访问它，
走私有网络，或者走你自己的 TLS 隧道（WireGuard、stunnel、SSH 隧道）。绝不要把它发布到公网地址上，
也不要发布到 `0.0.0.0`。

## 选择运行方式

### 使用自带的 Docker Compose

无需任何操作。Compose 会在内核旁边的内部网络上启动 `sandbox-proxy`，并把代理地址设为
`tcp://sandbox-proxy:2375`。来自环境变量的值在这里只读显示。Compose 还把运行时设为 `runc`（见下文"运行时"）；
在 `.env` 里写 `CAPYBARA_DEVICE_DOCKER_RUNTIME=runsc` 可改用 gVisor。

### 在内核所在主机上手动运行

把代理作为容器运行在一个 Docker 网络上，内核的所有容器（`api`、`worker`、`gateway` 三种角色）也加入这个网络，
不发布任何端口。这个网络的名字不要以 `cap-` 开头（代理允许插件把容器接入 `cap-…` 网络），也不要把设备容器接入它。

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

HAProxy 镜像请按 core 的 `docker/compose.yaml` 使用的摘要（digest）固定。然后把代理地址设为
`tcp://sandbox-proxy:2375`。

### 在单独的 Docker 主机上运行

设备可以运行在内核以外的另一台机器上。把代理运行在**这台 Docker 主机上**（它要挂载这台主机的 socket，
配置文件同上），并且**只在这台主机的私有地址上**发布 2375 端口：私有网络、VPN 或 WireGuard 接口上的
私有网段地址（`10.0.0.0/8`、`172.16.0.0/12`、`192.168.0.0/16`）或 `100.64.0.0/10` 地址，
设备的出站代理始终拒绝连接这些地址。

```bash
docker run -d --name sandbox-proxy --restart unless-stopped --user root \
  -p 10.0.0.5:2375:2375 \
  -v /var/run/docker.sock:/var/run/docker.sock \
  -v /etc/capybara/haproxy.cfg:/usr/local/etc/haproxy/haproxy.cfg:ro \
  haproxy:3.2-alpine
```

- 把 `10.0.0.5` 换成这台 Docker 主机的私有地址，并把代理地址设为 `tcp://10.0.0.5:2375`。
- **内核的每种角色都必须能连上它**：`worker` 执行工具调用，`gateway` 打开实时画面，`api` 提供插件页面。
  内核对这台主机没有别的需求：命令、文件和实时画面都经过代理。
- **只允许内核所在的主机**连接 2375 端口（云上的安全组，或 iptables 的 `DOCKER-USER` 链：Docker 发布的端口
  会绕过 `ufw` 和大多数主机防火墙）。
- 内核用 Docker Compose 部署时，在 `.env` 里关掉自带的代理并把代理地址指向这台 Docker 主机，然后运行
  `docker compose up -d`：

```dotenv
CAPYBARA_DEVICE_DOCKER_ENDPOINT=tcp://10.0.0.5:2375
CAPYBARA_SANDBOX_PROXY_SCALE=0
```

- **Docker 主机自己的地址**：代理地址在本机时，插件会在设备内拒绝访问本机自己的地址；主机在远端时插件无从得知。
  请把这台 Docker 主机的公网地址（以及从它能访问到的你自己的其他地址）填进 **额外拒绝的地址段**，
  否则开放网络的设备能访问这台主机暴露的服务。
- 在这台 Docker 主机上预拉镜像；使用 `runsc` 时也在这台主机上安装 gVisor：运行时和镜像属于运行容器的主机，
  而不是内核所在的主机。

## 运行时

- `runsc`（gVisor，插件默认）让每台设备有自己的内核。先在 Docker 主机上安装 gVisor，并在 Docker 守护进程中
  注册为运行时 `runsc`；`docker info` 会列出已注册的运行时。没有注册时，新建设备会失败，错误会指出本设置。
- `runc` 让所有设备共用宿主机内核：一个内核漏洞即可跨组织。只在单组织或其他可信部署中选择。

## 镜像

设备首次启动时，插件会拉取缺少的镜像，几百 MB 的拉取可能超出那次工具调用的时间限制。请在每台 Docker 主机上
预拉两个镜像：

```bash
docker pull ghcr.io/capybara-hq/capybara-sandbox:{{pluginVersion}}
docker pull ghcr.io/capybara-hq/capybara-sandbox-egress:{{pluginVersion}}
```

**离线部署**（无法访问 ghcr.io）：用 capybara-hq/plugins 的 `plugins/device-docker/image` 和
`plugins/device-docker/egress-proxy` 自己构建两个镜像，或推送到你自己的镜像仓库。然后把内核设置
`sandbox.image`（`CAPYBARA_SANDBOX__IMAGE`）设为沙箱镜像，把这里的 **出站代理镜像** 设为出站代理镜像。

## 本地开发

在 capybara-hq/core 的代码目录里，启动 `docker/compose.dev.yaml` 中的代理。它发布在 `127.0.0.1:2375`，
只用于本地开发：

```bash
docker compose -p capybara-dev -f docker/compose.dev.yaml --profile sandbox up -d sandbox-proxy
```

把代理地址设为 `tcp://127.0.0.1:2375`，运行时设为 `runc`（Docker Desktop 没有 gVisor），在这里设置，
或写进内核的 `.env`：

```dotenv
CAPYBARA_EXTENSION_CONFIG__DEVICE_DOCKER__ENDPOINT=tcp://127.0.0.1:2375
CAPYBARA_EXTENSION_CONFIG__DEVICE_DOCKER__RUNTIME=runc
```

更多细节见插件的
[README](https://github.com/capybara-hq/plugins/blob/main/plugins/device-docker/README.md#run-the-docker-host)。

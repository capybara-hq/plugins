# 设置 Docker 主机

在 Linux 上使用 Docker Engine 26.0.0 或更新版本。部署配套的 device-engine guard 和沙箱代理，
仅由 guard 挂载 Docker 套接字。仅允许内核访问代理，在内核的 `sandbox.dockerEngine.url`
中设置代理地址。升级前移除插件旧的代理地址和出站镜像设置。

隔离部署须注册支持 OCI seccomp 的 gVisor runsc。使用独立的 `cap-sandbox` 出站网桥，
禁用容器间通信。按需添加拒绝访问的 CIDR 地址段并要求使用允许列表。

在每个节点上按审核过的摘要预拉取沙箱和出站镜像。发布标签为
`ghcr.io/capybara-hq/capybara-sandbox:{{pluginVersion}}` 和
`ghcr.io/capybara-hq/capybara-sandbox-egress:{{pluginVersion}}`。
离线部署时，沙箱镜像地址必须包含 SHA-256 摘要。

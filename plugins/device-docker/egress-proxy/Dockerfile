# Capybara sandbox egress proxy image (deployment config egressProxyImage, default tag
# capybara-sandbox-egress:latest). Env: MODE allowlist (the default) | open-public, ALLOW_HOSTS
# (allowlist), PORT (3128), SOCKS_PORT (1080), DENIED_CIDRS, CONTROL_SOCKET (/run/egress/control.sock,
# on a tmpfs), TAGS_DIR (/config/tags, on the instance's config volume), EXIT_DIR (/bg, the device's background records volume, read only). The device provider applies
# the rules of every call through the control socket; the proxy starts closed (no public host, no
# private host) and keeps the network generation and command records on disk.
#   docker build -t capybara-sandbox-egress:latest plugins/device-docker/egress-proxy
# Multi-arch: docker buildx build --platform linux/amd64,linux/arm64 -t <registry>/capybara-sandbox-egress:<tag> \
#   --push plugins/device-docker/egress-proxy
FROM node:24-alpine@sha256:44fce696f38ba8c987c4db89954051000bbd05ffd8d8659ba15ed4a8602e937f

COPY proxy.mjs host-rules.mjs /app/
COPY proxy/ /app/proxy/
# /config: the mount point of the instance's config volume, owned by node so a new named volume
# inherits it; /run/egress: the mount point of the control socket's tmpfs.
# /bg: the mount point of the device's background records volume (read only here). The proxy is
# created before the sandbox, so it may be the first container to mount a new volume, and Docker
# copies the mount point's owner onto an empty volume: uid 1000 is the sandbox user's too, so the
# volume is never root-owned by accident.
RUN mkdir -p /config /run/egress /bg \
  && chown node:node /config /run/egress && chmod 0700 /config /run/egress \
  && chown 1000:1000 /bg && chmod 0700 /bg
USER node
EXPOSE 3128 1080
CMD ["node", "/app/proxy.mjs"]

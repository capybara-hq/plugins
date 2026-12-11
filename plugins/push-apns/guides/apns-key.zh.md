# 连接 Apple 推送通知服务

{{pluginName}} 通过 Apple 推送通知服务（APNs）的令牌签名密钥，把通知发送到 Capybara iOS 应用。一个密钥覆盖你
Apple 开发者团队下的所有应用。

## 1. 创建签名密钥

在 Apple Developer 网站打开 **Certificates, Identifiers & Profiles → Keys**，新建密钥，勾选
**Apple Push Notifications service (APNs)**，下载 `.p8` 文件。Apple 只允许下载一次，请妥善保存。记下密钥旁显示的
**Key ID**，以及你的 **Team ID**（网站右上角，或 **Membership details**）。

## 2. 填写部署配置

在本页保存以下字段：

```yaml title="部署配置（push-apns）"
key: |              # the whole content of AuthKey_<KEY ID>.p8, BEGIN and END lines included
  -----BEGIN PRIVATE KEY-----
  ...
  -----END PRIVATE KEY-----
keyId: ABC123DEFG   # 10 characters
teamId: TEAM123456  # 10 characters
bundles:
  - bundleId: com.example.capybara   # the bundle id of your iOS app build
    environment: production          # sandbox for development builds from Xcode
```

列出每个需要接收通知的应用构建。以开发证书签名的构建注册的是 sandbox 令牌，只有 `environment: sandbox` 能送达。

平台通过推送代理发送：由代理用该密钥签出提供方令牌，并对每个 APNs 主机复用一条 HTTP/2 连接。扩展本身不会读取密钥。

## 3. 检查密钥

平台在投递时校验密钥。密钥、Key ID 或 Team ID 有误时，该次投递会以 `auth` 失败（APNs 返回 `403`，例如
`InvalidProviderToken`），消息里带有 APNs 的原因。保存密钥后，可以给一台已注册的设备发送一条测试通知来确认。

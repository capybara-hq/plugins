# 扩展权限模型第二阶段：官方插件发布批次计划

跟踪：capybara-hq/core#1519。来源：core `docs/superpowers/plans/2026-12-04-extension-permission-model.md`
的 2.3a–2.3g、P2.2、P2.3、2.5a/2.5b 行，core PR #1694、#1695、#1706、#1711、#1712 的说明，以及
`@capybara-hq/plugin-sdk@0.1.0-rc.111` 的实际源码（`plugin-manifest.ts`、`credential-placement.ts`、
`push-delivery.ts`、`push.ts`、`identity.ts`、`permissions.ts`）。

状态：2026-12-08 协调者已批准。第 2 节各项的决定见“决定”小节。

## 0. 干跑结果（决定 PR 1 的范围）

把 `pnpm-workspace.yaml` overrides 和根 `package.json` devDependencies 改为
SDK rc.111 / kernel rc.160 / plugin-tools rc.41 / testing rc.67 / plugin-model-fake rc.113
（npm 上互相兼容：testing、plugin-tools 都要求 kernel ^rc.160 + SDK ^rc.111）后：

- `pnpm why @capybara-hq/plugin-sdk` 只剩 rc.111 一个实例。
- `pnpm typecheck` **只有 collab 失败**（6 处）：新 SDK 里 `ctx.people` 返回的 `name` / `avatar` / `active`
  变成可选（#1694 “handles optional fields in the new SDK”）。所以 PR 1 必须带上 collab 的可选字段处理，
  否则 CI 红。
- `pnpm check` 通过；新增警告只有 `client-realm` ×4：collab、memory、theme-cyberpunk、**local-agents**
  （协调者清单里没有 local-agents，但它也有 `src/client.tsx`，PR-B 之后缺 realm 会直接报错，必须一起声明）。
  另有 29 条 `perm-execution` 是信息性输出。
- plugin-client 保持 rc.14（npm `next` 仍是 rc.14）。

## 1. 逐插件改动

| 插件 | 能力 | 改动 | 类型 |
|---|---|---|---|
| （全仓） | — | overrides + devDependencies 升级，lockfile | 小活，已干跑 |
| collab | 2.3e | PR 1：`ctx.people` 可选字段的类型处理（缺名字/头像时的回退显示，`active` 缺省按不活跃还是活跃要按 core 语义确认）。PR 2：`permissions.people.fields: ["name","avatar","active"]`；`plugin.json` 加 `"client": {"realm": "inPage"}` | PR 1 需实现；PR 2 纯声明 |
| memory | 2.3d | `plugin.json` 加 `"client": {"realm": "inPage"}` | 纯声明 |
| theme-cyberpunk | 2.3d | 同上；保留 `client.tsx`、声音、HUD，不改成纯 CSS | 纯声明 |
| local-agents | 2.3d | 同上（清单外新增） | 纯声明 |
| connector-mcp | 2.3e | `permissions.personalCredentials: true` | 纯声明 |
| connector-openapi | 2.3e | 同上 | 纯声明 |
| jina | 2.3g | `credentialPlacements`：`web-search.search`，scheme `bearer`，field `apiKey`，GET；destination 见“待决 1”；`search` 增加隔离分支：没有 `apiKey` 明文但 `credentialPresent.apiKey` 为真时，用 `ctx.secrets.configReference("<id>")` 取引用，`ctx.net.fetch(url, init, { orgId, secretRef })`。进程内路径保持不变。`jinaConfigured` 接受 `credentialPresent`。reader（`web-fetch@1`）不在 2.3g 范围，不动 | 需实现 |
| slack（目录） | 2.3g | `credentialPlacements`：`directory.listMembers`，scheme `bearer`，field `directory.botToken`，destination `config-url: apiUrl`（`apiUrl` 已是 platformOnly，假 Slack 测试仍可用），pathPrefix `/api/users.list` 一类，GET；`listMembers` 加隔离分支 | 需实现 |
| lark（目录） | 2.3g | `credentialPlacements`：scheme `credential-exchange`（`/open-apis/auth/v3/tenant_access_token/internal`，fields `app_id`←`directory.appId`、`app_secret`←`directory.appSecret`，tokenPath `tenant_access_token`，expiresInPath `expire`，successCodePath `code`），placement bearer，destination `config-url: apiUrl`（platformOnly），pathPrefix `/open-apis/contact/v3/`，GET；`listMembers` 加隔离分支。注意目录里“同租户必须用登录应用”的核对：隔离时拿不到明文 appId 以外的东西，需确认 appId 是否非 secret（是公开字段则不受影响） | 需实现 |
| push-apns | 2.3f | `permissions.pushDelivery`：生产 `https://api.push.apple.com` 与 sandbox `https://api.sandbox.push.apple.com` 两个端点，path `/3/device/__CAPYBARA_PUSH_TOKEN__`（token `path-segment`），credential `apns-provider-token`（privateKeyField / teamIdField / keyIdField）；实现 `brokered: { apps, template, classify }`（template 产出 `apns-topic` / `apns-push-type` 等头和 JSON body；classify 复用现有状态码映射）。现有 trusted `send` 与 `fullAccess.rawEgress` 同 revision 保留 | 需实现 |
| push-fcm | 2.3f | 端点 `https://fcm.googleapis.com`，path `/v1/projects/__CAPYBARA_PUSH_PROJECT__/messages:send`，token `body-field /message/token`，credential `google-service-account`（accountField `serviceAccount`，exchange `https://oauth2.googleapis.com` `/token`，scope `https://www.googleapis.com/auth/firebase.messaging`）；`brokered` 实现；trusted 保留 | 需实现 |
| push-jpush | 2.3f | 端点 `https://api.jpush.cn`，path `/v3/push`，token `body-field /audience/registration_id/0`，credential `basic`（appKey / masterSecret 字段）；`brokered` 实现；trusted 保留 | 需实现 |
| google | 2.3a | `permissions.identityPolicy`：OIDC，authorize/token/JWKS 用 Google 固定地址，issuers `https://accounts.google.com`（及无 scheme 形式按 schema 能否表达再定），RS256，PKCE，tenant `claim hd` fallback `consumer`，`tenant.neverTrusted: ["consumer"]`，allowedTenantsField 指向现有允许域字段；`authorizeUrl` 改 async；`callback` 有 `exchange` 时走 `ctx.net.exchangeIdentity(exchange)` 返回 `{ evidence }`，否则保留现有进程内交换 | 需实现 |
| slack（登录） | 2.3a | **阻塞**：见“待决 2” | 需 core 先改 |
| lark（登录） | 2.3a | **阻塞**：见“待决 3” | 需决定 |

## 2. 待决事项（需要协调者拍板）

1. **jina 的 destination**。推荐：`searchUrl` 改为 `platformOnly`，placement destination 用
   `config-url: searchUrl`。好处：一个声明覆盖平台 key，测试仍能指向假服务器。代价：组织不能再单独改
   searchUrl（目前看不到有人依赖；组织自己的 apiKey 仍可覆盖）。备选：保留可覆盖的 `searchUrl`，另加一个固定
   origin `https://s.jina.ai` 的声明给平台 key、一个 `config-url` 声明给组织 key，代价是两个审查键、
   代码要按 key 来源选引用、平台 key 在非默认 URL 下仍不可用。
2. **Slack 登录无法表达**：`identityPolicy.mapping` 的 claim 正则是 `^[A-Za-z0-9_:-]{1,80}$`，Slack 的
   team / user 声明是 `https://slack.com/team_id`、`https://slack.com/user_id`，含 `/` 和 `.`，过不了 schema。
   需要 core 先放宽 claim 名（允许 URI 形式的声明名），走 SDK rc → 本仓库。建议我在 core 开 issue（或由协调者
   分配），Slack 登录这一项挂起；Slack 目录不受影响。
3. **Lark 登录**：现有实现用应用的 tenant_access_token 调企业信息接口取本租户 `tenant_key` 来核对，#1712
   明说“需要辅助 app-credentials 交换的适配器要另一个审查过的操作”。可选：(a) 新增 platformOnly 的
   `tenantKey` 配置项作为 `profile.expectedTenantField`（管理员手填一次，行为变化，需要文档和设置检查）；
   (b) 等 core 加辅助交换操作。推荐 (a)，但这是行为变化，按 AGENTS.md 需要设计确认。
4. **local-agents** 是否纳入 realm 声明（推荐纳入，否则 PR-B 后它会被拒）。
5. collab：新 SDK 下 `active` 缺失（字段未批准）时的语义——按“不活跃”处理会把所有人从指派候选里滤掉；
   推荐“缺省视为活跃、名字回退为成员 ID 短串、无头像用默认头像”，声明批准后就是完整数据。

### 决定（2026-12-08，协调者）

1. jina：`searchUrl` 改为 `platformOnly`，placement destination 用 `config-url: searchUrl`。
2. Slack 登录：在 core 开小 PR `fix/1519-identity-uri-claims`，放宽 claim 名校验，接受合法的绝对 https URI
   或现有的简单名，并补上红绿测试。Slack 登录等这个 PR 合并、SDK 下次发版后再接入。
3. Lark 登录：新增 platformOnly 配置 `tenantKey`，作为 `profile.expectedTenantField`。前提是管理员能在后台查到
   tenant_key：setup guide 要写清楚去哪里找，并尽量用 setup check 核对。查不到就停下来，改走 core 的审查辅助交换。
4. local-agents 纳入 PR 2。
5. collab 的回退按推荐处理，放在 PR 1。
6. PR 1 同时加上了两类原定放在 PR 2 的声明，因为升级之后没有它们 CI 过不了：
   - 4 个插件的 `client.realm: "inPage"`：collab 和 theme-cyberpunk 的 pack 测试会把 client-realm 警告当作失败，
     memory 和 local-agents 顺带一起声明；
   - connector-mcp 和 connector-openapi 的 `personalCredentials`：没有这个声明，kernel rc.160 不再把个人凭据交给
     provider，connector-mcp 的 claude-template 测试列出的工具数会变成 0。
   PR 2 只剩 collab 的 `people.fields`。
7. PR 1 同时修了 google、lark、slack 身份测试的类型。SDK 把 `authorizeUrl` 放宽成可以返回 promise，把
   `callback` 的返回值放宽成联合类型；测试里把进程内实现收窄回同步版本，插件源码不动。

## 3. PR 拆分与顺序

| # | 分支 | 内容 | 执行者 | 依赖 |
|---|---|---|---|---|
| 1 | `chore/sdk-rc111` | 核心包升级 + collab 可选字段类型处理 + collab changeset。lockfile 变更，CI 全量跑 | 我 | — |
| 2 | `chore/declare-realms-people-personal` | 4 个插件 `client.realm: "inPage"`；collab `people.fields`；connector-mcp/openapi `personalCredentials`；各自 changeset；必要时更新权限快照测试 | 反重力（纯声明） | PR 1 |
| 3 | `feat/jina-brokered-search` | jina placement + 隔离分支 + 测试 | 我 | PR 1、待决 1 |
| 4 | `feat/directory-credential-placements` | Slack、Lark 目录 placement + 隔离分支 + 测试 | 我 | PR 1 |
| 5a/5b/5c | `feat/push-apns-brokered` 等 | 每个 push 插件一 PR：`pushDelivery` 声明 + `brokered` 实现 + 测试，trusted 保留 | 我（可并行） | PR 1 |
| 6 | `feat/google-identity-policy` | Google `identityPolicy` + async authorizeUrl + exchange 分支 + 测试 | 我 | PR 1 |
| 7 | `feat/lark-identity-policy` | 视待决 3 | 我 | PR 1、待决 3 |
| 8 | （挂起） | Slack 登录 | 我 | core 放宽 claim 名并发版 |

PR 2–6 在 PR 1 合并后可并行开；每个 PR 先开 draft，自查完再标 ready。

## 4. 测试方式

- 单元测试：placement / endpoint / policy 声明用 SDK 的 schema（`credentialPlacementsSchema`、
  `pushDeliveryEndpointsSchema`、`identityPolicySchema`）解析，并断言 `credentialPlacementKey` 等键出现在
  `capybara-plugin check` 的权限审查里。
- 隔离分支：用 `credentialPresent` + 假 `ctx.secrets.configReference` / `ctx.net.fetch` 断言引用被传入、明文
  从未出现；push 的 `template` 产出能通过端点校验（原点、占位符位置、无 auth 头），`classify` 覆盖现有状态码表。
- 进程内（trusted）路径的既有测试原样保留并通过。
- 真隔离端到端（P2.1 / P2.2 证据）在 core 的 isolated plugins CI job 里做，不在本仓库。
- 本地只跑定向测试 + `pnpm verify --fast`；CI 是门槛。live 测试不跑（不读 `~/.capybara-test.env`）。

## 5. 发布顺序

本仓库 PR 合并 → Version Packages PR（协调者合并）→ 发布 rc → core 更新 pins（PR-B 再强制 realm，2.5a/2.5b
再标记 isolatable）。trusted 实现保留到 core 移除过渡字段之后再清理。

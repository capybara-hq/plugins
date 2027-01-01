# Capybara official plugins

Official plugins for [Capybara](https://github.com/capybara-hq/core), the open-source enterprise AI
agent platform. Connect models, internal APIs, chat channels and execution environments through
the official marketplace, or use these implementations as a starting point for a plugin of your own.

To use a published plugin, find it in your deployment's marketplace, review its permissions and
enable it for the organization. The [marketplace manifest](.capybara-plugin/marketplace.json) lists
published `@capybara-hq/plugin-<name>` releases and their SHA-512 hashes. The kernel checks package
integrity on download.

| Plugin | What it provides |
|---|---|
| [`anthropic`](plugins/anthropic) | Anthropic model provider (`model-provider@2`, native Messages API) |
| [`openai`](plugins/openai) | OpenAI model provider (`model-provider@2`, native Responses API) |
| [`openai-compatible`](plugins/openai-compatible) | Model provider for Chat Completions-compatible services (vLLM, DeepSeek, Qwen, ...) |
| [`connector-mcp`](plugins/connector-mcp) | MCP connector (`connector@1`, Streamable HTTP) |
| [`connector-openapi`](plugins/connector-openapi) | OpenAPI connector (`connector@1`, one tool per operation) |
| [`slack`](plugins/slack) | Slack bot (`channel@1`), Sign in with Slack (`identity-source@1`), directory sync (`directory@1`) |
| [`google`](plugins/google) | Sign in with Google (`identity-source@1`; OpenID Connect with PKCE, the Workspace hosted domain enforced on the verified ID token) and connector templates for Google Workspace (Gmail, Drive, Calendar, Sheets, Docs, Slides) and BigQuery on `connector-mcp` |
| [`lark`](plugins/lark) | Lark bot (`channel@1`), Lark login (`identity-source@1`), directory sync (`directory@1`) |
| [`telegram`](plugins/telegram) | Telegram bot (`channel@1`; long polling or webhook, inline keyboard cards) |
| [`push-apns`](plugins/push-apns) | Apple Push Notification service (`push-provider@1`; HTTP/2 token auth) for self-built iOS apps |
| [`push-fcm`](plugins/push-fcm) | Firebase Cloud Messaging HTTP v1 (`push-provider@1`) for self-built Android apps |
| [`push-jpush`](plugins/push-jpush) | JPush (`push-provider@1`): Huawei, Honor, Xiaomi, OPPO and vivo phones without Google Play services |
| [`jina`](plugins/jina) | Web search and page reading through Jina (`web-search@1`, `web-fetch@1`) |
| [`device-docker`](plugins/device-docker) | Devices as Docker containers (`device-provider@1`) |
| [`device-e2b`](plugins/device-e2b) | Devices as E2B sandboxes (`device-provider@1`) |
| [`device-local`](plugins/device-local) | Devices on people's own computers, connected with `capybara-device` (`device-provider@1` over the dial-in channel) |
| [`object-store-s3`](plugins/object-store-s3) | Object storage on S3-compatible services (`object-store@1`) |
| [`todo`](plugins/todo) | A per-conversation todo list tool for agents |
| [`memory`](plugins/memory) | Memory for agents per (agent, member): an index at run start (`context@1`), memory tools, hybrid keyword and semantic search, and a memory page with the directory neural tree (client code) |
| [`file-preview`](plugins/file-preview) | File previewers in the conversation panel (`file-preview@1`): code, zip archives, xlsx spreadsheets, docx documents, PDF, SVG and static HTML, each in a sandboxed embed with workers |
| [`theme-cyberpunk`](plugins/theme-cyberpunk) | The Cyberpunk theme (declarative, no extension): neon yellow on deep blue-black, techno fonts, a neon pixel capybara |
| [`github`](plugins/github) | GitHub connector template (declarative, no extension): issues, pull requests, reviews, repositories and Actions through GitHub's remote MCP server, per person with OAuth |
| [`atlassian`](plugins/atlassian) | Jira, Confluence and Bitbucket connector templates (declarative, no extension) on Atlassian's remote MCP server (Atlassian Cloud), per person with OAuth and dynamic client registration |
| [`skills-core`](plugins/skills-core) | Core skills (declarative, no extension): `skill-guide` teaches an agent to write, register, test and share its own skills |
| [`example-counter`](plugins/example-counter), [`example-board`](plugins/example-board) | Reference implementations for plugin authors (not published) |

`openai-compatible` and `object-store-s3` are bootstrap plugins: core's images bake the versions
pinned in core's `packages/kernel/bootstrap.json` and install them offline.

## Development

Node 24, pnpm 10 and Docker (the tests start PostgreSQL and Valkey with Testcontainers;
`device-docker` builds its images).

```bash
pnpm install
pnpm doctor:env   # check your environment
pnpm verify       # the checks CI requires, for your branch
pnpm exec vitest run plugins/slack
```

The kernel, the plugin SDK, the test kit and the plugin toolchain (`capybara-plugin`) come from npm
(`@capybara-hq/plugin-sdk`, `@capybara-hq/testing`, `@capybara-hq/plugin-tools`,
`@capybara-hq/plugin-model-fake`); a change to them is a pull request in
[capybara-hq/core](https://github.com/capybara-hq/core). [AGENTS.md](AGENTS.md) has the repository
rules, and [`.agents/skills/`](.agents/skills) the guides for writing plugins.

For page, panel and preview examples, see [Plugin UI layout and verification](docs/plugin-ui-layout.md).

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) and the
[organization guide](https://github.com/capybara-hq/.github/blob/main/CONTRIBUTING.md).

## License

[Apache-2.0](LICENSE)

# Writing plugins: plugin.json and connector templates

Part of [SKILL.md](../SKILL.md).

## `plugin.json`

```json
{
  "$schema": "https://capybarahq.com/schemas/plugin.v1.schema.json",
  "schemaVersion": 1,
  "name": "crm",
  "version": "1.2.0",
  "publisher": "Acme",
  "description": "CRM tools for sales teams",
  "displayName": { "zh": "CRM", "en": "CRM" },
  "icon": "./icon.svg",
  "license": "Apache-2.0",
  "homepage": "https://acme.example/crm",
  "dependencies": [{ "name": "crm-core", "version": "^1.0.0" }],
  "skills": [{ "path": "./skills/crm-notes" }],
  "connectorTemplates": [{ "path": "./connectors/crm-mcp.json" }]
}
```

- Objects are strict: an unknown key is an error (`$schema` is allowed). The text is at most 256K characters; errors come back as `path: message`, at most 50.
- `name`: `^[a-z0-9][a-z0-9-]{0,63}$`. With an extension it must also be a valid extension name and equal `extension.manifest.name` (the PG schema `plugin_<name>`, storage prefix, tool keys and hook ownership are keyed by it). The plugin name is independent of the npm name, but one catalog name belongs to one npm package (`catalog.name_conflict`), and an extension name to the npm package that first installed it: renaming the npm package means renaming the plugin.
- `version`: exact semver, equal to `package.json` `version` and the extension manifest's `version` (`sync-versions`).
- `description` <= 1024 characters, `publisher` and `displayName` <= 100; `homepage` is https; `icon` is a `./…` `.svg` / `.png` (kernels check the content is really svg / png, <= 64 KB).
- Paths start with `./`, stay inside the plugin root and do not nest (no skill directory inside another).
- `skills` (<= 50): directories holding `SKILL.md`. Omitted = scan `skills/*/SKILL.md`. Each `SKILL.md` goes through `parseSkillMd` (YAML frontmatter, Agent Skills format); names are unique. Every skill is on in every agent of an org where it is on; there is no pinning (`skills[].pinned` is not part of the schema, and `skills` entries are strict objects holding only `path`). A deployment refuses an org install when a skill name is already owned by the org or another plugin (`plugin.skill_conflict`), so pick distinctive names.
  - **Invocation keys** (Claude Code's names, `SKILL_INVOCATION_LIMITS`): `disable-model-invocation: true` makes the skill **manual-only** (never in the model's catalog or the pinned skills; only a person runs it with `/name args`), `user-invocable: false` hides it from the `/` menu (both together is refused), `context: fork` runs a person's invocation as a sub-agent (`agent:` picks the type: `general-purpose`, `Explore`, `Plan` or one of the plugin's `agents/*.md` as `<plugin>:<name>`; an unknown one runs as `general-purpose` with a warning), `argument-hint` is the `/` menu placeholder (a YAML list such as `[issue-number]` reads back as text) and `arguments` names positional values. The body uses `$ARGUMENTS`, `$N`, `$ARGUMENTS[N]`, `$name`, `\$` and `${CLAUDE_SKILL_DIR}` (`/skills/<name>`); nothing is executed: `` !`cmd` `` lines stay text and the model is told to run them with `Bash` when it has it. Arguments are at most 10 000 characters and the rendered skill at most 200 000. A wrong type is refused at import.
- `connectorTemplates` (<= 20): `./…/<id>.json` files; the template id is the file's base name (`^[a-z0-9][a-z0-9-]{0,63}$`), unique in the plugin. Omitted = scan `connectors/*.json`.
- `dependencies` (<= 20): a plugin name and a semver range; no self-dependency, no duplicates. No integrity lock: each dependency is verified against its own source when imported. An org install installs missing dependencies first (the highest imported version satisfying the range); a dependency whose templates need a credential must be installed on its own first. Publish dependencies before the plugins that need them.
- `agents` (<= 64): `./…/<name>.md` agent templates (`parseAgentTemplate`: frontmatter `name` (the template name rule), `description` (<= 4096), optional `tools` / `disallowedTools` (tool keys), `toolPolicies` (`ask` / `deny`), `model` (`inherit` / `fast` / `standard` / `capable`, a purpose tier, never a model id), `effort`, `maxSteps`, `skills` (<= 3 names, preloaded); the body (<= 100 000 characters) is the instructions). Omitted = scan `agents/*.md`. Names are unique in the plugin; an agent dispatches one as `<plugin>:<name>`. A plugin with only templates needs no extension or permission approval.
- `setupGuides` (<= 8): Markdown setup guides the kernel renders where a person sets up what the plugin brings, with live check rows (core spec `2026-11-09-setup-guides-v2-design.md`). Each entry is `{ id, place, template? }`; the documents sit at the fixed paths `guides/<id>.md` (English, required) and `guides/<id>.zh.md` (optional), and the title is the document's one leading `# heading`. `place` is `channel-connection` (新建渠道 and the channel page; the extension must provide `channel@1`; at most one per plugin; modes `long_connection` / `webhook`, audience `admin`) or `connector-template` (`template` = one of the plugin's own `connectors/<id>.json`, at most one guide each; audiences `admin` / `member`). A document is CommonMark + GFM plus `{{name}}` variables from the place's secret-free set (`SETUP_GUIDE_PLACE_INFO`), column-0 sections `::: mode <mode>` / `::: audience <audience>` closed by `:::` (one mode section may sit inside an audience section), check lines `::check <id> <label>` (a plugin check id from the extension's `permissions.setupChecks`, or a kernel `capybara:<id>`) and code fences `yaml title="…"`; no indented code blocks. Put variables inside double quotes in YAML / JSON fences (values are JSON-escaped; the packer warns otherwise). The zh document carries the same sections, check ids and **byte-equal code blocks** (fence titles excepted). `capybara-plugin pack` / `check` run `validateSetupGuide`; `capybara-plugin guide <id> [--locale zh] [--mode m] [--audience a] [--var name=value]…` prints the rendered guide. Test with the SDK's `renderSetupGuide` / `validateSetupGuide` (see `plugins/slack/test/guides.test.ts`). Code blocks and check lines feed the drift hash: changing them shows connections and connectors set up with the old guide an "update the app" notice; prose and labels do not.
- `themes` (<= 10): `./…/<id>.json` theme files (`parseThemeFile`, schema `theme.v1`; the id is the base name; core specs `2026-11-08-themes-design.md` §4 and `2026-11-22-theme-brand-coverage-design.md` §1). A theme overrides design tokens per scheme (`schemes.light` / `schemes.dark`, one scheme = single-scheme) and adds `fonts` (<= 8 woff2), `logo` (`mark`, `wordmark`, `favicon`, `illustration` for the empty states, `appIcon` / `appIconMaskable` for the home screen icon and the web manifest), `decoration` (`dither` (default) | `none`: the sign-in page's dither columns), `avatars` (<= 12 agent avatar presets `{ id, name: { en, zh }, file }`, the id never a built-in one) and `hideAvatarPresets` (built-in ids from `BUILTIN_AVATAR_PRESET_IDS` the picker stops offering; hiding all needs an `avatars` entry; agents that already use one keep it). Asset rules (`validateThemeAssets`, `THEME_LIMITS`): `mark` / `illustration` SVG (through `sanitizeThemeSvg`: no styles, transforms or scripts) or PNG >= 64 px high; `favicon` and avatar files likewise and square; app icons PNG only, square, >= 512 px, <= 1 MiB (`appIconMaskable` needs `appIcon`; keep the maskable art inside the central 80 % circle); every file a theme names (`themeAssetRefs`) counts toward the plugin's 16 MB theme-asset budget (`THEME_LIMITS.assetsBytes`). Avatar presets follow the org's effective default theme, app icons only the platform default theme. `capybara-plugin check` (`[Themes]`: `theme-invalid`, `theme-asset`, readability floors) and `pack` read the same list; reference `plugins/theme-cyberpunk` (its `test/theme.test.ts` runs the SDK checks).
- Version ranges on official packages (`pluginVersion`, `dependencies`, the `sdk` range) are written `^0.1.0-rc.0` while they are release candidates: a plain `^0.1.0` does not accept `0.1.0-rc.N`.
- `extension`: **written by the packer, never by hand** (a source `plugin.json` that has it fails to pack). Its `manifest` is the static extension manifest; its `sdk` range must have an upper bound and equals `package.json` `peerDependencies["@capybara-hq/plugin-sdk"]`.
- `package.json` in the tgz: an npm name, no install scripts, no `gypfile`, no dependency fields; `peerDependencies` only the host packages (`@capybara-hq/plugin-sdk`, `zod`) and only with an extension.

## Connector templates (`connectors/<id>.json`)

```json
{
  "displayName": { "zh": "Acme CRM", "en": "Acme CRM" },
  "description": "Acme CRM over MCP",
  "icon": "./icons/crm.svg",
  "template": {
    "plugin": "connector-mcp",
    "pluginVersion": "^0.1.0-rc.0",
    "connector": "mcp",
    "endpoint": { "url": "https://mcp.acme.example/mcp" },
    "editableEndpoint": ["url"],
    "auth": { "type": "bearer", "ownership": "org" },
    "defaultToolPolicies": { "search": "allow", "delete_record": "deny" }
  }
}
```

The file is strict (unlike `plugin.json`, a `$schema` key is refused); `template` is validated by `validateConnectorTemplate`, and values are never echoed in errors.

- `defaultEnabled` (file level, optional): `false` starts the template switched off in every org, even where its plugin is on, until an org admin switches it on (so an org using the plugin for something else is not asked for the template's input). Default `true`. Used by slack's `connectors/slack.json`.

- `plugin` / `connector`: the connector extension's name and its `Connector.kind`. At import, when that connector is loaded on the deployment, the endpoint is validated against its `endpointSchema`, every `editableEndpoint` path must be a field of that schema, and `pluginVersion` must be satisfied by the loaded version; when the connector is this plugin's own extension or a dependency's, only the static checks run then. Any other connector that is not loaded refuses the import. At org install the template is checked again against the loaded connector.
- `endpoint`: the preset, visible to every org; **no credential-like keys at any level** (`token`, `apiKey`, `secret`, `password`, `authorization`, `cookie` and so on, ignoring case and `-` / `_`).
- `editableEndpoint`: the dotted paths an org may change at install (letters, digits, `_`, `-`, <= 50, no duplicates, not credential-like). List only fields that really differ by org (the `url` of a self-hosted service, a tenant id).
- `auth`: the shape of the connector auth methods (`none` / `bearer` / `basic` / `api_key` / `headers` / `oauth_code` / `oauth_client`), **without credentials** (extra fields are rejected). An org fills in only `credential` (static) or `client: { clientId, clientSecret? }` (OAuth). `ownership` is not allowed with `auth.type = none`. `oauth_code` may carry `authorizationParams`, extra query parameters of the authorize request (at most 10; names `[a-z][a-z0-9_]{0,39}`; values 1-200 printable ASCII characters; never a kernel-owned name from the SDK's `OAUTH_RESERVED_AUTHORIZATION_PARAMS` such as `state` or `scope`; never a secret: they are stored in plain JSON and shown in the address bar), e.g. Google's `access_type: "offline"` / `prompt: "consent"` for a refresh token; needs kernel 0.1.0-rc.68 or newer. Reference: `plugins/google` (fixed per-person Google auth presets, policies tied to recorded tool lists).
- `defaultToolPolicies`: local tool name (without `mcp__<slug>__`) -> `allow` / `ask` / `deny`, kept like an admin's setting. When unsure, do not write `allow`.
- `icon` (file level): a safe path relative to the plugin root, `.svg` / `.png`, checked like the plugin icon.

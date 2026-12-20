# Local tool icons

Only conversation target identification uses these images. The host draws one square
image alongside the tool name. Keep the full canvas, built-in padding, aspect ratio,
shape and colors. Never combine a vendor icon with Capybara branding. Recheck size
and clearance requirements before adding another use or changing avatar sizes.

## Claude Code

Downloaded 2026-12-21 (Asia/Shanghai) from the [Anthropic newsroom](https://www.anthropic.com/news)
[official media kit](https://www.anthropic.com/press-kit), under
`Anthropic media resources/Anthropic logos/Claude logos/4 Claude icon/SVG/ClaudeIcon-Rounded.svg`.
The supplied square app icon includes the inset around the mark. The kit did not
specify a separate minimum size or link to additional icon spacing rules.
See [Anthropic's legal center](https://www.anthropic.com/legal). The original
artwork belongs to Anthropic. No endorsement is implied.

SHA-256 `059e22f525d67c6258c4f64514f0b0e717c914df8a706936d0299d5e6b8082d9`.
The target embeds the original file bytes as base64. The test reads the source SVG
and checks byte equality. No runtime request goes to a vendor.

## Neutral fallback

The plugin's own device.svg is a generic computer symbol. Reviewed 2026-12-20
(Asia/Shanghai). No vendor artwork for the following tools is distributed.

| Tool | Reason to keep the device symbol |
| --- | --- |
| Codex | [OpenAI brand guidelines](https://openai.com/brand/) require permission for logo use outside the stated terms. No applicable permission was established. |
| Antigravity | The [press assets](https://antigravity.google/press/) include SVG files. [Google product icon guidance](https://about.google/brand-resource-center/brand-elements/) calls for approval. |
| GitHub Copilot CLI | [Copilot identity](https://brand.github.com/brand-identity/copilot) retires the standalone logo. See also [GitHub logo guidance](https://brand.github.com/foundations/logo). |
| Qwen Code | No official SVG kit and applicable usage rules were verified through [Qwen](https://qwen.ai/) or its [terms](https://qwen.ai/termsservice). |
| Kimi Code CLI | The [Kimi brand book](https://www.kimi.com/en/resources/kimi-brand) links to [terms](https://www.kimi.com/zh-cn/policies/logo-usage-terms) limited to media coverage, publicity and noncommercial displays. |

The supplied SVG contains no title. The local Biome override exempts that single
file from noSvgWithoutTitle to preserve the vendor's bytes. The host supplies
the accessible name through the target label beside the image.

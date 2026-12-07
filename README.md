# Terminal Claude for Paseo

Run your local interactive official Claude Code CLI (`claude.exe`) inside [Paseo](https://paseo.sh) on Windows — avoids faster quota burn from Agent SDK or `claude -p`, without touching `~/.claude/settings.json`.

[English](#what-it-does) · [Simplified Chinese](stage/terminal-chat/OVERVIEW.zh-CN.md)

---

If you already run Claude Code in a Windows terminal and like keeping your own CLI version, login, and slash commands, this plugin lets you drive that exact `claude.exe` from Paseo's desktop UI. It runs a persistent interactive `claude.exe` session inside a managed terminal instead of invoking the Claude Agent SDK or repeated `claude -p` calls—preserving native CLI behavior and helping avoid the faster subscription quota consumption often seen with SDK / `-p` workflows, while keeping `~/.claude/settings.json` untouched and bringing chat, tool details, approvals, and session recovery into Paseo.

## What it does

- **Runs a persistent interactive `claude.exe` (not SDK / `-p`)**: Preserves native CLI behavior and helps avoid faster subscription quota burn from Claude Agent SDK or repeated `claude -p` calls, with streaming output, tool call details, permission approval cards, mid-turn follow-ups (steer), slash commands, model list sync, and session resume.
- **Leaves `~/.claude/settings.json` alone**: Hooks are injected per launch via temporary `--settings` files. Running `claude` directly in your terminal keeps working as usual.
- **Explicit setup** in **Settings → Terminal Claude**. Check the detected `claude.exe` and Paseo paths, then initialize the data folder when ready.
- **Local runtime files** for state, logs, and per-session MCP configuration. The default data folder is `%USERPROFILE%\.terminal-claude-paseo`, with single-user Windows ACLs.
- **Bilingual management pages**: Status & Sessions, Settings, Versions & Compatibility, and backup-backed Cleanup screens in English (default) and Simplified Chinese.

## Screenshots

| First-run setup (Light) | Status & Sessions (Dark) |
|---|---|
| ![First-run setup](docs/images/setup-light.png) | ![Status and sessions](docs/images/status-dark.png) |

| Settings (Light) | Versions & Compatibility (Dark) |
|---|---|
| ![Settings](docs/images/settings-light.png) | ![Versions and compatibility](docs/images/versions-dark.png) |

## Requirements

| Requirement | Version / Note |
|---|---|
| OS | Windows 10 / 11 (Windows only) |
| Paseo | `>= 0.16.2` |
| Node.js | `>=22.18.0 <23.0.0 \|\| >=23.6.0` |
| Claude Code CLI | Official local `claude.exe`, installed and signed in |

## Getting started

1. Install **Terminal Claude** from Paseo's Plugin Marketplace (**Settings → Plugins**), or via CLI:
   ```bash
   paseo plugin install npm:paseo-terminal-claude
   ```
2. In Paseo, open **Settings → Terminal Claude → Status & Sessions**.
3. Check the detected `claude.exe` path, Paseo directory, and local data folder (`%USERPROFILE%\.terminal-claude-paseo`), then click **Initialize Terminal Claude**.
4. Create a new conversation in Paseo and pick **Terminal Claude** as the provider.

## Local boundaries

| Item | Behavior |
|---|---|
| `~/.claude/settings.json` | Never modified (per-run `--settings` flag only) |
| `~/.paseo` | Not modified by setup |
| Fresh install | Loading the plugin does not write outside the Paseo directory or start background processes. |
| Later loads | After initialization or an upgrade, the managed plugin refreshes its launch shims and active-version pointer (`current-plugin.json`) in the data folder. The default folder is `%USERPROFILE%\.terminal-claude-paseo`. |
| Background coordinator | The background coordinator keeps running between Paseo sessions to keep terminal sessions alive. |
| Model catalog | The plugin reads the Claude model list from the locally installed Paseo app to sync the model catalog. |
| Paseo connections | Internal hooks and Paseo daemon WebSocket use `127.0.0.1` loopback. |
| Optional usage source | If enabled, the plugin queries usage reports from the local Paseo daemon over loopback only when the host requests them, then filters the reports locally for `claude:*` entries. |
| External connections | The plugin does not collect telemetry or connect to third-party servers. Your local `claude.exe` uses your own login and settings to communicate with Anthropic or the API server you configured. |
| Binaries | Uses the official `claude.exe` already installed. The plugin does not download or install executables at runtime. |

## Repo layout & verification

- `stage/terminal-chat/`: Publishable Paseo plugin package (`paseo-terminal-claude`, server, client, runtime, locked SDK artifact).
- `docs/images/`: English UI screenshots.
- `LICENSE`: MIT license.

```bash
# Verify the locked SDK artifact matches package-lock.json and its manifest anchor
node stage/terminal-chat/tools/build-sdk.mjs --check
```

## Disclaimer

Terminal Claude is an independent, community-maintained open-source plugin under the [MIT License](LICENSE).

- **No affiliation**: Not affiliated with, endorsed by, or sponsored by Anthropic (Claude) or Paseo. All trademarks belong to their respective owners.
- **Your responsibility**: This plugin only launches the official Claude Code CLI already on your machine. You are responsible for complying with Anthropic's Terms of Service, managing your subscription or API billing, and reviewing any tool calls or shell commands you approve locally.
- **No warranty**: Provided "AS IS", without warranty of any kind, express or implied.

## License

[MIT](LICENSE) © 2026 cheng-er. Apache-2.0 notices for vendored Paseo rule files are kept in `stage/terminal-chat/vendor/LICENSE` and `stage/terminal-chat/vendor/NOTICE`.

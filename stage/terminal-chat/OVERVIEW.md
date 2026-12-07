# Terminal Claude

Use the official interactive Claude Code CLI (`claude.exe`) already installed on your Windows machine directly inside Paseo.

If you like how Claude Code behaves in a terminal, with your own login, slash commands, and exact CLI version, but want to manage multiple sessions and approve tool calls from Paseo's desktop UI, this plugin connects the two. Under the hood it runs a persistent interactive `claude.exe` session inside a managed terminal instead of invoking the Claude Agent SDK or repeated `claude -p` calls—preserving native CLI behavior and helping avoid the faster subscription quota consumption often seen with SDK / `-p` workflows.

## What it does

- Runs a persistent interactive `claude.exe` session inside a managed terminal instead of invoking the Claude Agent SDK or repeated `claude -p` calls—preserving native CLI behavior, helping avoid faster subscription quota burn, and supporting streaming replies, tool call details, interactive permission approvals, mid-turn follow-ups (steer), slash commands, model catalog sync, and resumable sessions.
- Leaves `~/.claude/settings.json` untouched. Hooks are passed per run through temporary `--settings` files, so using `claude` outside Paseo behaves the same as before.
- Lets you check the detected `claude.exe` and Paseo paths in **Settings → Terminal Claude** before you click **Initialize Terminal Claude**.
- Includes management screens for live sessions, runtime settings, version/compatibility checks, and residue cleanup with automatic backups, in English and Simplified Chinese.

## Requirements

- Windows (currently Windows only)
- Paseo `>= 0.16.2`
- Node.js `>=22.18.0 <23.0.0 || >=23.6.0`
- Official Claude Code CLI (`claude.exe`) installed and signed in locally

## Local access and privacy

- On a fresh install, loading the plugin does not write outside the Paseo directory or start background processes. After initialization or an upgrade, the managed plugin refreshes its launch shims and active-version pointer (`current-plugin.json`) on load in the data folder. That folder defaults to `%USERPROFILE%\.terminal-claude-paseo` and holds runtime state, session logs, and private MCP configs under single-user Windows ACLs.
- Sessions use a local Node.js bridge and coordinator alongside your `claude.exe`. The background coordinator keeps running between Paseo sessions to keep terminal sessions alive. Loading an upgrade can hand off an active coordinator to the new version.
- The plugin reads the Claude model list from the locally installed Paseo app to sync the model catalog.
- Internal hooks listen on `127.0.0.1` and the bridge talks to your local Paseo daemon over loopback WebSocket. If you enable the usage source, the plugin queries usage reports from the local Paseo daemon over loopback only when the host requests them, then filters the reports locally for `claude:*` entries.
- The plugin does not download or install binaries at runtime, collect telemetry, or connect to third-party servers. Your local `claude.exe` uses your own login and settings to communicate with Anthropic or the API server you configured.

## Disclaimer

Terminal Claude is an independent, community-maintained open-source plugin. It is not affiliated with, sponsored by, or endorsed by Anthropic or Paseo. It does not bundle Claude Code or bypass authentication. You are responsible for following Anthropic's Terms of Service, managing your own Claude subscription or API usage, and reviewing any tool calls or shell commands you approve in your workspace.

# Terminal Claude for Paseo

`paseo-terminal-claude` v0.1.1 connects Paseo conversations to a persistent interactive local Claude Code CLI (`claude.exe`) session on Windows—rather than invoking the Claude Agent SDK or repeated `claude -p` calls, helping avoid faster subscription quota burn while leaving `~/.claude/settings.json` untouched. Replies stream into Paseo alongside tool call details, interactive approvals, mid-turn follow-ups, and resumable sessions.

## Getting started

You need Windows, Node.js `>=22.18.0 <23.0.0 || >=23.6.0`, Paseo 0.16.2 or later, and the official Claude Code CLI installed and signed in. After installing the plugin in Paseo, open **Settings → Terminal Claude** to check the detected `claude.exe` and Paseo paths, then click **Initialize Terminal Claude**.

The plugin runs Claude Code in a managed terminal and passes hooks per run via temporary `--settings` files.

## Local access and privacy

On a fresh install, loading the plugin does not write outside the Paseo directory or start background processes. After initialization or an upgrade, the managed plugin refreshes its launch shims and active-version pointer (`current-plugin.json`) on load in the data folder, which defaults to `%USERPROFILE%\.terminal-claude-paseo`.

If you enable the usage source, the plugin queries usage reports from the local Paseo daemon over loopback only when the host requests them, then filters the reports locally for `claude:*` entries.

The plugin does not collect telemetry or connect to third-party servers. Your local `claude.exe` uses your own login and settings to communicate with Anthropic or the API server you configured.

See the [overview](OVERVIEW.md) for more about local files and processes.

## Disclaimer

Independent, community-maintained plugin under the [MIT License](LICENSE). Not affiliated with, sponsored by, or endorsed by Anthropic or Paseo. Provided "AS IS", without warranty of any kind.

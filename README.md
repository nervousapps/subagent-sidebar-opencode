<p align="center">
  <img src="icon.svg" alt="Subagent Sidebar" width="200"/>
</p>

<p align="center">
  <a href="https://opencode.ai/docs/plugins"><img src="https://img.shields.io/badge/OpenCode-Plugin-blue?style=flat" alt="OpenCode Plugin"/></a>
  <a href="https://opencode.ai/docs/plugins"><img src="https://img.shields.io/badge/TUI-Plugin-purple?style=flat" alt="TUI Plugin"/></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-green?style=flat" alt="License: MIT"/></a>
</p>

A standalone, privately installed OpenCode v2 **TUI plugin** that adds a "Running subagents" list to OpenCode's native sidebar and subagents view. No server, installer, gateway, or credentials required — just copy and go.

> **Note:** This project is not official and is not affiliated with OpenCode. It is a community plugin built for the OpenCode ecosystem.

## ✨ What it does

The plugin adds the subagent list in two places:

1. **Native sidebar** — appears in OpenCode's built-in sidebar
2. **Subagents view** — add a sidebar in OpenCode's dedicated subagents panel

Both views show **only running related sessions** — the furthest reachable ancestor of your selected session, plus its active descendants and siblings. **The sidebar in subagents panel can be reduced in size for convenience.**

Each row shows:

- A **spinner** (⠋) indicating the session is active
- The **agent name** and **session title** (e.g., "general: Analog/CV subsystem review")
- A **pastel border color** unique to each session

## 🎮 Dedicated panel

Opening a row opens a panel with keyboard superpowers:

- **Escape** — navigate to the immediate parent (when the ancestry chain is valid)
- **Ctrl+D** — on a confirmed child session, consumed synchronously to interrupt that subagent (root sessions fall through to normal behavior)

## 📦 Install

Add the plugin directly from GitHub — **no npm publish needed**:

```bash
opencode plugin add 'https://github.com/nervousapps/subagent-sidebar-opencode.git#develop'
```

OpenCode installs it into your profile (added to `cli.json` under `plugins`) and it works with any server you connect to.

Pin a specific version with a tag:

```bash
opencode plugin add 'https://github.com/nervousapps/subagent-sidebar-opencode.git#v1.0.0'
```

Verify it's registered:

```bash
opencode plugin list
```

For this TUI-only plugin the ID column shows `-` (the plugin ID is declared in the TUI part and only exists inside the running TUI), and the version column shows the resolved Git commit. The real confirmation is the **"Running subagents"** sidebar appearing in OpenCode's TUI after a restart.

## 🆔 Plugin identity

- **Plugin ID:** `subagent-sidebar`
- **Panel name:** `subagent-sidebar.running`

Two copies with the same ID must not be active in one profile. To disable: add `"-subagent-sidebar"` to your `cli.json` `plugins` array and restart.

## 🛠️ Development

Prerequisites (tests only): **Node ≥26.4.0**, **Bun 1.4.2**, npm, and network access for the initial install.

```sh
npm ci --ignore-scripts --no-audit --no-fund
npm test
```

## 📄 License

MIT License, copyright 2026 nervousapps (see [LICENSE](LICENSE)).

---

<p align="center">
  Made with ❤️ for OpenCode users
</p>

# `@vikrant82/opencode-dcp` — OpenCode 2.1.4 Plugin Port (`07-opencode-dcp`)

Isolated plugin-only port of `@vikrant82/opencode-dcp@3.7.0` to official OpenCode `2.1.4` (`@opencode/plugin@2.1.4` + `@opencode/plugin/tui@2.1.4`).

## Architecture & Entrypoints

- **Server Plugin (`./server` -> `dist/server.js`)**: `Plugin.define({ id: "opencode-dcp", setup })` (`@opencode/plugin`)
  - Context pruning, compression range/message replacement, `[mNNNN]` message ID injection, system prompt injection, and nudge/manual-trigger injection via `ctx.session.hook("context")`.
  - Host-permission tool & skill filtering evaluated in-plugin from agent/config permission rules inside `ctx.session.hook("context")` (`input.tools` Record).
  - `dcp_prune` and `compress` tools registered via `ctx.tool.transform((editor) => editor.add(...))` with `{ codemode: false }`, `ctx.permission.assert`, and `toolCtx.progress`.
  - `/dcp` and `/dcp-compress` commands registered via `ctx.command.transform((editor) => editor.add(...))`, posting informational output via `ctx.session.synthetic({ resume: false })` (tagged and stripped from model context).
  - Side-LLM calls (`/dcp-compress topics --llm`) via `ctx.session.generate` + `ctx.session.hook("generate")`.
  - Same-provider `compression.model` (`config.compress.model`) support via `ctx.session.hook("http.request")` `Request` JSON `model` rewrite on tagged `generate` calls.
  - Session history/status fallback via official `@opencode/client` (`OpenCode.make`) + `@opencode/client/service` (`Service.discover()`).
  - Step tracking via `ctx.event.subscribe({ signal })` (`session.step.started`).
  - Toast emission via official `ctx.rpc.register(DcpToastRpc, {})` (`rpc.opencode-dcp.toast` event stream).
- **Companion TUI Plugin (`./tui` -> `dist/tui.js`)**: `Plugin.define({ id: "opencode-dcp", setup })` (`@opencode/plugin/tui`)
  - Subscribes to official `rpc.opencode-dcp.toast` events via `ctx.client.rpc(DcpToastRpc).events.on("toast", ...)` and `ctx.data.listen` and displays them via `ctx.ui.toast.show`. Dormant 1.x fork-only TUI components remain unactivated.

## Preserved Defaults & Profiles

- **Work-only registration**: Disabled in Personal profile (`OPENCODE_PROFILE=personal` or `config-and-prompts/dcp.base.jsonc` `"enabled": false`); enabled in Work (`config-and-prompts/dcp.work.jsonc` `"enabled": true`).
- **Manual-first / permissions**: `manualMode.enabled: true` in Work config, `compress.permission: "ask"`, `prune.permission: "allow"`.

## Recorded Parity Gaps

1. **Cross-provider `compression.model`**: Same-provider (`github-copilot/*`) model overrides work plugin-only via `ctx.session.hook("http.request")` model rewrite on tagged `generate` calls. Cross-provider overrides (e.g., switching from `github-copilot` to `anthropic` or `openai` for side-LLM compression) require host provider credentials/transport not exposed to plugins without credentials; cross-provider requests are rejected/logged in `runtime.crossProviderSkips`.
2. **Dormant 1.x TUI fork widgets**: Only the approved companion toast TUI plugin (`ctx.ui.toast.show`) is active; dormant 1.x experimental TUI widgets remain unactivated.

# `@vikrant82/opencode-dcp` — OpenCode 2.1.4 v2-Only Plugin

v2-only context management plugin (`@vikrant82/opencode-dcp`) for official OpenCode `2.1.4` (`@opencode/plugin@2.1.4` + `@opencode/plugin/tui@2.1.4`).

## Architecture & Entrypoints

- **Server Plugin (`./server` -> `dist/server.js`)**: `Plugin.define({ id: "opencode-dcp", setup })` (`@opencode/plugin`)
  - Context pruning (`dcp_prune` tool outputs replaced in-place) and delegated compression (`dcp_compress` topic blocks replaced with summaries) via `ctx.session.hook("context")`, plus tool-result reminder nudges (`appendPruneNudge` and `appendDelegatedCompressNudge`).
  - Host-permission tool & skill filtering evaluated in-plugin from agent/config permission rules inside `ctx.session.hook("context")` (`input.tools` Record).
  - `dcp_prune` and `dcp_compress` tools registered via `ctx.tool.transform((editor) => editor.add(...))` with `{ codemode: false }`, `ctx.permission.assert`, and `toolCtx.progress`.
  - `/dcp` command (`help`, `context`, `stats`, `prune`, `unprune`, `topics`, `decompress`) registered via `ctx.command.transform((editor) => editor.add(...))`, posting informational output via `ctx.session.synthetic({ resume: false })` (tagged and stripped from model context) or admitting interactive prompt requests (`/dcp prune`, `/dcp topics --llm`).
  - Side-LLM calls (`dcp_compress` and `/dcp topics --llm`) via `ctx.session.generate` + `ctx.session.hook("generate")`.
  - Same-provider `delegatedCompress.model` (`config.delegatedCompress.model`) support via `ctx.session.hook("http.request")` `Request` JSON `model` rewrite on tagged `generate` calls.
  - Session history/status fallback via official `@opencode/client` (`OpenCode.make`) + `@opencode/client/service` (`Service.discover()`).
  - Step tracking via `ctx.event.subscribe({ signal })` (`session.step.started`).
  - Toast emission via official `ctx.rpc.register(DcpToastRpc, {})` (`rpc.opencode-dcp.toast` event stream).
- **Companion TUI Plugin (`./tui` -> `dist/tui.js`)**: `Plugin.define({ id: "opencode-dcp", setup })` (`@opencode/plugin/tui`)
  - Subscribes to official `rpc.opencode-dcp.toast` events via `ctx.client.rpc(DcpToastRpc).events.on("toast", ...)` and `ctx.data.listen` and displays them via `ctx.ui.toast.show`.

## Preserved Defaults & Profiles

- **Work-only registration**: Disabled in Personal profile (`OPENCODE_PROFILE=personal` or `config-and-prompts/dcp.base.jsonc` `"enabled": false`); enabled in Work (`config-and-prompts/dcp.work.jsonc` `"enabled": true`).
- **Permissions & Side Model**: `prune.permission: "allow"`, `delegatedCompress.permission: "allow"`, `delegatedCompress.model: "github-copilot/gpt-5-mini"`.

## Recorded Parity Notes

1. **Cross-provider `delegatedCompress.model`**: Same-provider (`github-copilot/*`) model overrides work plugin-only via `ctx.session.hook("http.request")` model rewrite on tagged `generate` calls. Cross-provider overrides require host provider credentials/transport not exposed to plugins without credentials; cross-provider requests are rejected/logged in `runtime.crossProviderSkips`.

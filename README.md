# `@vikrant82/opencode-dcp` (`v4.0.0`) — OpenCode 2.1.4 v2-Only Plugin

Cache-aware Dynamic Context Pruning & Delegated Compression plugin (`@vikrant82/opencode-dcp`) for official OpenCode `2.1.4` (`@opencode/plugin@2.1.4` + `@opencode/plugin/tui@2.1.4`).

Nothing mutates the outbound prompt automatically. Context cleanup is deliberate via agent tools (`dcp_opportunity`, `dcp_prune`, `dcp_compress`) prompted by unified tool-result reminders, or human `/dcp` slash commands.

## Architecture & Entrypoints

- **Server Plugin (`./server` -> `dist/server.js`)**: `Plugin.define({ id: "opencode-dcp", setup })` (`@opencode/plugin`)
  - **Context transforms (`ctx.session.hook("context")`)**: Applies in-place tool output / bulky-argument pruning, delegated compression summary blocks, reasoning stripping, `ignoreInstructionPatterns` filtering, host-permission tool & skill filtering, and unified tool-result opportunity reminders (`lib/unified-nudge.ts`).
  - **Agent tools (`ctx.tool.transform`, `{ codemode: false }`)**:
    - `dcp_opportunity` — read-only combined snapshot of compressible topic rows (`[STALE]`/`[IDLE]`/`[ACTIVE]`), per-row prunable breakdowns, `[tail]`, and post-compress residuals.
    - `dcp_prune` — targeted pruning of tool outputs, optional `--tool-arguments` stubbing (`write`/`edit`/`patch`/`peer_start`/`peer_send`), `--reasoning`, `--rows` scoping, and multi-clause `;` batches, with protected skill-load preservation (`prune.protectedSkills` + built-in `dcp-pruning`).
    - `dcp_compress` — out-of-band delegated compression of concluded topic ranges or block roll-ups (`--blocks`) into `[Compressed conversation section] (bN — <topic>)` blocks.
  - **Slash commands (`ctx.command.transform`)**: `/dcp` (`help`, `opportunity`, `context`, `stats`, `prune`, `unprune`, `topics`, `decompress`) using `ctx.session.synthetic({ resume: false })` (tagged and stripped from model context) and targeted prompt admission where interactive execution is needed.
  - **Side-LLM calls**: Executed via `ctx.session.generate` + `ctx.session.hook("generate")` with per-session tag isolation and ledger accounting (`lib/state/side-call-ledger.ts`). Same-provider `delegatedCompress.model` overrides rewrite the `Request` JSON `model` inside `ctx.session.hook("http.request")`.
  - **Events & Toasts**: Tracks steps, tool calls, and compactions via `ctx.event.subscribe({ signal })`, and emits toast events over `ctx.rpc.register(DcpToastRpc, {})` (`rpc.opencode-dcp.toast`).
- **Companion TUI Plugin (`./tui` -> `dist/tui.js`)**: `Plugin.define({ id: "opencode-dcp", setup })` (`@opencode/plugin/tui`)
  - Subscribes to `rpc.opencode-dcp.toast` via `ctx.client.rpc(DcpToastRpc).events.on("toast", ...)` and `ctx.data.listen`, rendering toasts via `ctx.ui.toast.show`.
- **Experimental GUI Plugin (`./gui-experimental` -> `dist/gui-experimental.cjs`)**:
  - Browser-safe `@opencode/plugin/gui` companion (`src/gui.ts`) subscribing to `rpc.opencode-dcp.toast` with deduplication and toast dispatch.

## Bundled Core Skill & Example Configs

- **Core Agent Skill**: [`skills/dcp-pruning/SKILL.md`](skills/dcp-pruning/SKILL.md) — teaches primary agents how to combine `dcp_opportunity`, parallel `dcp_compress` + `dcp_prune`, multi-clause selectors, and fresh-start cleanup. Symlink this directory into your OpenCode profile's `skills/dcp-pruning` directory (for example `~/.config/opencode/profiles/work/skills/dcp-pruning`).
- **Sanitized Config Templates**:
  - [`config/dcp.base.jsonc`](config/dcp.base.jsonc) — base global template (`~/.config/opencode/dcp.jsonc`).
  - [`config/dcp.work.jsonc`](config/dcp.work.jsonc) — profile override template (`$OPENCODE_CONFIG_DIR/dcp.jsonc`).
  - [`dcp.schema.json`](dcp.schema.json) — JSON Schema for editor validation and autocomplete.
- **Config Layering Order**: `~/.config/opencode/dcp.jsonc` → `$OPENCODE_CONFIG_DIR/dcp.jsonc` → `<project>/.opencode/dcp.jsonc`.
- **Persisted Session State**: `~/.local/share/opencode/storage/plugin/dcp/{sessionId}.json`.

## Development & Verification

```bash
npm run build
npm run typecheck
npm run typecheck:pinned
npm test
node scripts/verify-package.mjs
```

## Recorded Parity Notes

1. **Cross-provider `delegatedCompress.model`**: Same-provider model overrides work plugin-only via `ctx.session.hook("http.request")` model rewrite on tagged `generate` calls. Cross-provider overrides require host provider credentials/transport not exposed to plugins; cross-provider requests are rejected and logged in `runtime.crossProviderSkips`.

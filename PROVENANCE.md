# `@vikrant82/opencode-dcp` — OpenCode v2 Plugin Provenance

v2-only context management plugin (`v4.0.0`) for **OpenCode v2** (built and typechecked against `@opencode/plugin@2.1.4` and `@opencode/client@2.1.4`).

## Architecture Overview

1. **`src/server.ts` (`Plugin.define({ id: "opencode-dcp", setup })` from `@opencode/plugin`)**:
   - Bridges dynamic `XDG_CONFIG_HOME` to `OPENCODE_CONFIG_DIR` around `getConfig(...)` so layered config resolution (`~/.config/opencode/dcp.jsonc` -> `$OPENCODE_CONFIG_DIR/dcp.jsonc` -> `<project>/.opencode/dcp.jsonc`) works deterministically in runtime and tests.
   - Registers `DcpToastRpc` via `ctx.rpc.register(DcpToastRpc, {})` so server toast notifications emit official `rpc.opencode-dcp.toast` events to connected TUI and GUI clients.
   - Wires `ctx.session.hook("context", async (input) => ...)` (`SessionContext` single-object hook) to run in-plugin tool/skill permission filtering on `input.tools`, convert v2 messages to `WithParts[]`, execute `chatMessageTransformHandler` (pruning tool outputs/arguments, applying delegated compression topic blocks, stripping ignored instruction files, and appending unified tool-result opportunity reminders via `lib/unified-nudge.ts`), and apply mutations back in-place while dropping standalone synthetic DCP notices and stripping embedded `[Synthetic context]` DCP notice blocks inside `<conversation-checkpoint>` sections.
   - Wires `ctx.session.hook("generate", async (input) => ...)` to isolate side-LLM `ctx.session.generate` calls (`dcp_compress` and `/dcp topics --llm`) via per-session active tags and track side-call usage via `lib/state/side-call-ledger.ts`.
   - Wires `ctx.session.hook("http.request", async (input) => ...)` to rewrite `input.request` JSON `model` for tagged same-provider side-LLM calls (`config.delegatedCompress.model`) across OpenAI Chat Completions / Responses, Anthropic Messages, Bedrock Converse, and Gemini `contents` shapes.
   - Registers `dcp_opportunity`, `dcp_prune`, and `dcp_compress` via `ctx.tool.transform((editor) => editor.add(...))` with `options: { codemode: false }`, bridging `ask` to `ctx.permission.assert` and `metadata` to `toolCtx.progress`.
   - Registers `/dcp` (`help`, `opportunity`, `stats`, `context`, `prune`, `unprune`, `topics`, `decompress`) via `ctx.command.transform((editor) => editor.add(...))` using `ctx.session.synthetic({ resume: false })` and ephemeral side-LLM sessions for `/dcp topics --llm`.
   - Subscribes to `session.step.started`, `session.tool.*`, and `session.compaction.ended` via `ctx.event.subscribe({ signal })` for step, tool-cache, and compaction tracking.
2. **`src/tui.tsx` (`Plugin.define({ id: "opencode-dcp", setup })` from `@opencode/plugin/tui`)**:
   - Companion TUI plugin forwarding DCP server toast notifications via `ctx.client.rpc(DcpToastRpc).events.on("toast", ...)` and `ctx.data.listen` for `rpc.opencode-dcp.toast` to `ctx.ui.toast.show`, with an opt-in bounded `0600` file-queue fallback and cleanup on dispose.
3. **`src/gui.ts` (`./gui-experimental` -> `dist/gui-experimental.cjs`)**:
   - Experimental `@opencode/plugin/gui` companion subscribing to `rpc.opencode-dcp.toast` with a JSON-Schema RPC definition (browser-safe, no Node filesystem or `zod` dependency) and toast deduplication.
4. **`src/v2-adapter.ts` & `src/toast-bus.ts`**:
   - Bidirectional conversion between v2 `SessionMessage.Info[]` / LLM `Message[]` and `WithParts[]` (supporting nested 2.1.4 `item.state` tool parts and `providerMetadata` preservation).
   - Mtime-gated loading and bounded (`MAX_PERSISTED_IGNORED_MESSAGE_IDS = 500`, mode `0600`) persistence of `ignored-messages.json`.
   - Official `@opencode/client` (`OpenCode.make`) + `@opencode/client/service` (`Service.discover()`) fallback for history/session inspection.
   - In-plugin evaluation of denied tools and denied `<skill>` blocks from agent/config permissions.
5. **Bundled Assets**:
   - `skills/dcp-pruning/SKILL.md`: Canonical agent skill for `dcp_opportunity`, `dcp_prune`, and `dcp_compress`.
   - `config/dcp.base.jsonc` & `config/dcp.work.jsonc`: Sanitized example configuration templates matching `dcp.schema.json`.

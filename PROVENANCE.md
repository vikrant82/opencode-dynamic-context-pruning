# 07-opencode-dcp — OpenCode 2.1.4 Isolated Plugin Port Provenance

This isolated, unactivated port lives solely inside `/Users/chauv/.local/share/opencode-v2-pilot/2.1.4/ports/07-opencode-dcp`. No snapshots, other ports, live sources, `~/.config/opencode`, migration ledger, or git repositories were modified.

## Source of Truth & Verbatim Reuse

- **Frozen 1.x snapshot**: `/Users/chauv/.local/share/opencode-v2-pilot/2.1.4/plugins/07-opencode-dcp-r2/` (`@vikrant82/opencode-dcp@3.7.0`).
- **Pinned v2 host reference**: `/Users/chauv/vibe-tools/opencodev2` (`@opencode/plugin@2.1.4`, `@opencode/client@2.1.4`).
- **Verbatim 1.x logic (55 files)**:
  - `lib/**` (34 TypeScript files: all pruning strategies, compression tools, state persistence, token accounting, message formatting, prompts, host-permission evaluators, command handlers, and hooks) copied 100% verbatim.
  - `index.ts` (1.x entrypoint retained at root for verbatim 1.x test suite compatibility).
  - `tests/**` (13 TypeScript test files: existing 1.x behavior tests) copied 100% verbatim.
  - `config-and-prompts/**` (6 files: `dcp.base.jsonc`, `dcp.work.jsonc`, `dcp-prompts/**`), `dcp.schema.json`, and `LICENSE` copied 100% verbatim.

## Adapted Host-Wiring Layer (`src/**`)

1. **`src/server.ts` (`Plugin.define({ id: "opencode-dcp", setup })` from `@opencode/plugin`)**:
   - Enforces Work-only registration (`isWorkProfileEnv()` + `dcp.base.jsonc` `"enabled": false` vs `dcp.work.jsonc` `"enabled": true`).
   - Bridges dynamic `XDG_CONFIG_HOME` to `OPENCODE_CONFIG_DIR` around `getConfig(...)` so tests that swap `XDG_CONFIG_HOME` at runtime load `$XDG_CONFIG_HOME/opencode/dcp.jsonc` without `configOverride`.
   - Registers `DcpToastRpc` via `ctx.rpc.register(DcpToastRpc, {})` so server toast notifications emit official `rpc.opencode-dcp.toast` events to connected TUI clients.
   - Wires `ctx.session.hook("context", async (input) => ...)` (`SessionContext` single-object hook) to run in-plugin tool/skill permission filtering on `input.tools` (`Record<string, { description, input }>`), convert v2 messages to 1.x `WithParts[]`, execute 1.x `systemPromptHandler` and `chatMessageTransformHandler`, and apply mutations back in-place while dropping standalone synthetic DCP notices and stripping only embedded `[Synthetic context]: <marker>...` blocks inside `<conversation-checkpoint>` `<recent-context>` sections (never dropping or persisting checkpoint message IDs).
   - Wires `ctx.session.hook("generate", async (input) => ...)` (`SessionGenerate` single-object hook) to isolate side-LLM `ctx.session.generate` calls (`--llm` topic discovery) by matching per-session active tags against the trailing user prompt (`Message.user(input.prompt)`), consuming each tag at most once and cleaning up only that tag reference while leaving unrelated concurrent `generate` calls untouched, and to drop standalone synthetic DCP notices and strip embedded `[Synthetic context]` DCP notice blocks from `<conversation-checkpoint>` messages.
   - Wires `ctx.session.hook("http.request", async (input) => ...)` (`SessionHttpRequest` single-object hook with Fetch `Request`) to rewrite `input.request` JSON `model` for tagged same-provider (`github-copilot`) side-LLM calls without host credentials, matching only tags already isolated by the `generate` hook (`handled && !httpHandled`) against an isolated single-user-message request body across OpenAI Chat Completions / Responses, Anthropic Messages, Bedrock Converse, and Gemini `contents` shapes (with no single-tag fallback, and unknown shapes passing through untouched).
   - Registers `dcp_prune` and `compress` via `ctx.tool.transform((editor) => editor.add(...))` with `options: { codemode: false }`, bridging `bridgedContext.ask` to `ctx.permission.assert({ sessionID, agent, action, resources, save, metadata, source })` and `bridgedContext.metadata` to `toolCtx.progress` with pinned types.
   - Registers `/dcp` and `/dcp-compress` via `ctx.command.transform((editor) => editor.add(...))` reading `invocation.prompt.text`; `/dcp` help/stats/context/sweep/manual/clear/protected/topics post output via `ctx.session.synthetic({ resume: false })` with no prompt admission, and `/dcp topics --llm` (and `/dcp-compress topics --llm`) run side-LLM clustering through `ctx.session.generate` via an in-memory ephemeral session shim without creating visible host sessions or turns.
   - Subscribes to `session.step.started`, `session.tool.*`, and `session.compaction.ended` via `ctx.event.subscribe({ signal })` (`AsyncIterable<OpenCodeEvent>`) for step, tool-cache, and compaction tracking.
2. **`src/tui.tsx` (`Plugin.define({ id: "opencode-dcp", setup })` from `@opencode/plugin/tui`)**:
   - Companion TUI plugin strictly limited to forwarding DCP server toast notifications via the official 2.1.4 RPC/data event stream (`ctx.client.rpc(DcpToastRpc).events.on("toast", ...)` and `ctx.data.listen` for `rpc.opencode-dcp.toast`) to `ctx.ui.toast.show`, with an opt-in bounded `0600` file-queue fallback and cleanup on dispose.
3. **`src/v2-adapter.ts` & `src/toast-bus.ts`**:
   - Bidirectional conversion between v2 `SessionMessage.Info[]` / LLM `Message[]` and 1.x `WithParts[]` (supporting nested 2.1.4 `item.state` tool parts and `providerMetadata` preservation).
   - Mtime-gated loading and bounded (`MAX_PERSISTED_IGNORED_MESSAGE_IDS = 500`, keeping newest IDs, mode `0600`) persistence of `ignored-messages.json`.
   - Official `@opencode/client` (`OpenCode.make`) + `@opencode/client/service` (`Service.discover()`) fallback for history/session inspection, typed against pinned `@opencode/plugin@2.1.4` contracts.
   - In-plugin evaluation of denied tools and denied `<skill>` blocks from agent/config permissions.

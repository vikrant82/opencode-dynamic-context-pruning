# Dynamic Context Pruning (DCP v4) — Agent-Managed, Cache-Aware Context for OpenCode

**Give your coding agent deliberate control over its own context window — without thrashing your prompt cache or suffering black-box auto-compaction.**

`@vikrant82/opencode-dcp` (`v4.0.0`) is a v2-only context management plugin for official **OpenCode `2.1.4`** (`@opencode/plugin@2.1.4` + `@opencode/plugin/tui@2.1.4`), forked and re-architected from [`Opencode-DCP/opencode-dynamic-context-pruning`](https://github.com/Opencode-DCP/opencode-dynamic-context-pruning).

---

## Why Agent-Managed Context?

Long agentic coding sessions usually break down at one of two extremes:

| Approach | What Happens | What Goes Wrong |
| --- | --- | --- |
| **Black-box auto-compaction** | Runs silently when context hits the ceiling and collapses the whole transcript into one generic summary. | Drops active file contents, exact contracts, and subtle working-set state — right when you need them most — while forcing a cold cache rebuild. |
| **Silent background auto-pruning (classic DCP v3)** | Mutates earlier messages automatically on every request (deduping reads, purging errors, superseding writes). | Every edit to an earlier turn **invalidates the LLM provider's prompt-cache prefix**, turning cheap cache-read hits into expensive cache-write misses, and removes outputs blindly without knowing what the agent is still editing. |
| **Agent-managed context (DCP v4)** | **Zero silent prompt mutations.** History stays byte-stable while you work; when cleanup is worthwhile, the agent inspects one snapshot and performs surgical, batched cleanup itself. | Prompt cache stays hot between cleanups; the agent keeps its active working set verbatim, distills concluded phases with explicit `--keep`/`--drop` guidance, and pays **one** cache rebuild per batch. |

---

## How It Works (Conceptually)

DCP v4 treats context like working memory with three distinct phases:

```mermaid
flowchart LR
    A["1. Stay Cache-Hot<br/>(Byte-stable history, zero silent edits)"]
    B["2. Unified Opportunity X-Ray<br/>(Tool-result reminder or dcp_opportunity)"]
    C1["3a. dcp_compress<br/>(Distill finished topic rows<br/>with --keep / --drop)"]
    C2["3b. dcp_prune<br/>(Strip noisy logs, sweeps,<br/>reasoning & bulky write args)"]
    D["Single Prefix Rebuild<br/>(Lean context, active files intact,<br/>fully reversible)"]

    A -->|"Threshold + min savings met<br/>(or task boundary)"| B
    B -->|"Same assistant turn<br/>(parallel, auto-coordinated)"| C1
    B -->|"Same assistant turn<br/>(skips compressed rows)"| C2
    C1 --> D
    C2 --> D
    D -->|"Resume work"| A
```

### 1. Stay Cache-Hot by Default
During normal work, DCP does **not** alter older messages or inject dynamic IDs into the system prompt. Your outbound prompt prefix remains unchanged turn over turn so provider prompt caching stays warm.

### 2. Unified Opportunity X-Ray (`dcp_opportunity` + Event-Driven Nudges)
When reported prompt tokens cross `contextThreshold` *and* there are meaningful reclaimable savings (e.g. `>= 20%` net tool savings or stale finished topics above `minStaleTokens`), DCP appends a single structured **opportunity snapshot** inside the latest tool result — never touching earlier messages.

The snapshot gives the agent (or human via `/dcp opportunity`) an X-ray of its own session:
- Numbered topic rows tagged `[STALE]`, `[IDLE]`, or `[ACTIVE]`
- Per-row `Prunable:` token breakdowns by tool name and reasoning
- Protected recent `[tail]` and post-compress residuals

### 3. Two Complementary Surgical Layers — Executed in Parallel
Instead of treating all context the same, the agent combines two complementary tools **in a single assistant response**:

1. **`dcp_compress` — Memory Distillation (for concluded earlier phases)**
   - Sends only the selected topic spans (`--rows 1,3,5` or `--older-than N`) to an out-of-band side model (such as a fast, lower-cost model on the same provider).
   - Replaces each span in-place with a compact `[Compressed conversation section] (bN — <topic>)` block.
   - **Agent-steered fidelity**: The main agent tells the summarizer *exactly* what matters via `--keep` (decisions, file paths, symbols, numbers, open blockers) and what to discard via `--drop` (dead ends, failed retries, verbose logs).
   - **Block roll-ups (`--blocks`)**: On marathon sessions, older `b1..bN` summary blocks can be consolidated into rolled-up summaries in the same call.

2. **`dcp_prune` — Payload Surgery (for kept/active phases & tail)**
   - Deterministic, **zero-LLM** removal of bulky raw payloads without losing narrative flow.
   - Targets transient churn first (`shell` logs, `grep`/`glob` sweeps, prior `--reasoning`) while **preserving active `read` / symbol outputs** so the agent avoids cold re-reads.
   - **Smart `--tool-arguments` stubbing**: Strips bulky `write`/`edit`/`patch` file contents and `peer_start`/`peer_send` message bodies while preserving file paths, patch headers, and routing metadata.
   - **Multi-clause `;` batches**: Combine different tool/row/argument rules in one atomic call (and one undoable batch).

> **Why parallel matters**: Dispatching `dcp_compress` (on finished rows) and `dcp_prune` (on active rows / `tail`) in the **same turn** pays **one** prompt-cache prefix rebuild instead of two, prevents the summarizer from reading already-pruned `[Output removed ...]` stubs, and automatically skips any rows claimed by `dcp_compress`.

### 4. Tools Give Capability; the Bundled Skill Gives Judgment
Tools alone aren't enough — an agent needs judgment on *when* to compress vs. prune vs. leave its working set alone. DCP ships its canonical agent skill at [`skills/dcp-pruning/SKILL.md`](skills/dcp-pruning/SKILL.md), teaching primary agents:
- How to read a unified opportunity snapshot without redundant `dcp_opportunity` calls
- How to pair `dcp_compress` + `dcp_prune` in parallel and protect active files
- How to execute one-step **"fresh start"** cleanup when you pivot to a new task

---

## Built-In Safety, Subagents & Guardrails

- **Non-destructive & reversible**: Persisted OpenCode session history is **never modified**. All pruning and compression apply only to the outbound LLM request view and can be reverted anytime via `/dcp unprune` or `/dcp decompress <bN>`.
- **Subagent self-preservation**: Primary-only tools (`dcp_opportunity`, `dcp_compress`) are automatically hidden from subagent schemas. Instead, subagents receive a single-tier budget nudge (default `90%` of `prune.subagent.contextBudget`, overridable per role via `agentContextBudgets`) so they can run a focused `dcp_prune` pass and finish cleanly without hitting context limits.
- **Permission control**: Configure `prune.permission` and `delegatedCompress.permission` as `"ask"` (fail-closed native approval with target re-verification), `"allow"` (autonomous execution), or `"deny"`.
- **Protections**:
  - `prune.protectedSkills` — latest load of listed skills (plus built-in `dcp-pruning`) survives both `dcp_prune` and `dcp_compress`.
  - `protectedFilePatterns` & `commands.protectedTools` — protect critical files and tools from default pruning.
  - `ignoreInstructionPatterns` — glob rules (with `!` negation, evaluated in order) to omit noisy template/fixture `AGENTS.md` or `CLAUDE.md` files from outbound context.
- **Live feedback**: Companion TUI plugin (`./tui`) and experimental GUI plugin (`./gui-experimental`) subscribe to `rpc.opencode-dcp.toast` to show live pruning and compression savings.

---

## Quick Start (OpenCode `2.1.4`)

### 1. Build the Plugin
```bash
npm install
npm run build
```
This builds:
- `dist/server.js` — OpenCode server plugin (`oc-plugin.server`)
- `dist/tui.js` — Companion TUI toast plugin (`oc-plugin.tui`)
- `dist/gui-experimental.cjs` — Experimental browser-safe `@opencode/plugin/gui` companion (`./gui-experimental`)

### 2. Register in OpenCode
Add the repo path (or installed package) to your OpenCode profile's server config (`opencode.json`) and TUI config (`cli.json`):

```jsonc
// opencode.json (server)
{
  "plugins": [
    "/path/to/opencode-dynamic-context-pruning-v2"
  ]
}
```

```jsonc
// cli.json (TUI toast companion)
{
  "plugins": [
    "/path/to/opencode-dynamic-context-pruning-v2"
  ]
}
```

### 3. Link the Core Agent Skill
Symlink [`skills/dcp-pruning`](skills/dcp-pruning) into the OpenCode profile where DCP is enabled (so the skill loads only where DCP tools exist):

```bash
ln -s /path/to/opencode-dynamic-context-pruning-v2/skills/dcp-pruning \
      ~/.config/opencode/profiles/work/skills/dcp-pruning
```

### 4. Configure `dcp.jsonc` (Layered)
DCP merges up to three configuration layers in order (later layers override earlier ones):
1. `~/.config/opencode/dcp.jsonc` — global defaults (template: [`config/dcp.base.jsonc`](config/dcp.base.jsonc))
2. `$OPENCODE_CONFIG_DIR/dcp.jsonc` — active profile overrides (template: [`config/dcp.work.jsonc`](config/dcp.work.jsonc))
3. `<project>/.opencode/dcp.jsonc` — optional per-repository overrides

Full JSON Schema for editor validation & autocomplete: [`dcp.schema.json`](dcp.schema.json).

---

## Tools & Slash Commands Reference

### Agent Tools

```text
# Inspect compressible topics + per-row prunable breakdown (read-only)
dcp_opportunity({})

# Compress concluded earlier topic rows with explicit preservation guidance
dcp_compress({
  "args": "--rows 1,3-4 --keep \"API contract in src/server.ts, chosen retry budget, failing edge case\" --drop \"verbose test retries and grep sweeps\""
})

# Roll up older summary blocks alongside new rows in one call
dcp_compress({
  "args": "--blocks b1-b6 --rows 7 --keep \"...\""
})

# Surgical multi-clause prune on kept/active rows (one atomic call, one undo batch)
dcp_prune({
  "args": "--rows 6 --tools shell,grep --reasoning ; --rows 6 --tools write,edit,patch --tool-arguments --skip-tool-outputs"
})
```

### Human Slash Commands (`/dcp`)

| Command | Behavior |
| --- | --- |
| `/dcp opportunity [--local\|--llm]` | Unified read-only snapshot of compressible topic rows, per-row prunables, and residuals |
| `/dcp context` | Current prompt token breakdown (system prompt, tool schemas, messages, pruned/compressed savings) |
| `/dcp stats` | Session and cumulative token savings statistics |
| `/dcp prune <args>` | Manual prune with the same selectors as `dcp_prune` (`--dry-run`, `--rows`, `--tools`, `--tool-arguments`, `--reasoning`, `;` clauses) |
| `/dcp unprune` | Restore the latest pruned tool batch (`--all` restores all batches; reasoning cannot be restored) |
| `/dcp topics [--local\|--llm]` | List compressible topic rows and save them for `--rows` selection |
| `/dcp decompress [bN]` | List active `bN` summary blocks or restore block `bN`'s original messages |
| `/dcp help` | Command reference |

---

## Runtime Storage & Parity Notes

- **Persisted session state**: `~/.local/share/opencode/storage/plugin/dcp/{sessionId}.json` (survives OpenCode restarts; stores IDs, blocks, and estimates only).
- **Same-provider `delegatedCompress.model`**: Overriding the side model (e.g. a faster model on the same provider) works plugin-only via `ctx.session.hook("http.request")` model rewrite on tagged `generate` calls. Cross-provider overrides require host credentials not exposed to plugins and are safely rejected and logged in `runtime.crossProviderSkips`.
- **Technical architecture & hook details**: See [`PROVENANCE.md`](PROVENANCE.md).

## Development & Verification

```bash
npm run build                  # Build dist/server.js, dist/tui.js, dist/gui-experimental.cjs
npm run typecheck              # TypeScript check (tsconfig.json)
npm run typecheck:pinned       # TypeScript check against pinned OpenCode 2.1.4 plugin types
npm test                       # Run full unit test suite (node --import tsx --test)
node scripts/verify-package.mjs # Verify dist outputs, package.json exports, and npm pack manifest
```

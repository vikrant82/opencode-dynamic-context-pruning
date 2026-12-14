# Dynamic Context Pruning (DCP v4) — Agent-Managed, Cache-Aware Context for OpenCode v2

**Give your coding agent deliberate control over its own context window — without thrashing your prompt cache or suffering black-box auto-compaction.**

[`@vikrant82/opencode-dcp`](https://www.npmjs.com/package/@vikrant82/opencode-dcp) (`v4.1.1`) is a context management plugin for **OpenCode v2** (`@opencode/plugin` + `@opencode/plugin/tui`, compatible across OpenCode v2 releases), forked and re-architected from [`Opencode-DCP/opencode-dynamic-context-pruning`](https://github.com/Opencode-DCP/opencode-dynamic-context-pruning).

---

## Why Agent-Managed Context?

Long agentic coding sessions usually break down at one of two extremes:

| Approach | What Happens | What Goes Wrong |
| --- | --- | --- |
| **Black-box auto-compaction** | Runs silently when context hits the ceiling and collapses the entire transcript into one generic chronological summary. | Drops active file contents, exact contracts, and still-relevant earlier threads — right when you need them most — while forcing a cold cache rebuild. |
| **Silent background auto-pruning (classic DCP v3)** | Mutates earlier messages automatically on every request (deduping reads, purging errors, superseding writes). | Every edit to an earlier turn **invalidates the LLM provider's prompt-cache prefix**, turning cheap cache-read hits into expensive cache-write misses, and removes outputs blindly without knowing what the agent is still editing. |
| **Agent-managed context (DCP v4)** | **Zero silent prompt mutations.** History stays byte-stable while you work; behind the scenes, DCP groups messages into semantic topic layers so the agent can selectively compress irrelevant layers and prune noisy payloads itself. | Prompt cache stays hot between cleanups; still-relevant threads stay verbatim (even non-contiguously), concluded layers get distilled with explicit `--keep`/`--drop` guidance, and you pay **one** cache rebuild per batch. |

---

## How It Works (Conceptually)

DCP v4 treats conversation history as structured working memory across three phases:

```mermaid
flowchart LR
    A["1. Stay Cache-Hot<br/>(Byte-stable history,<br/>zero silent edits)"]
    B["2. Behind-the-Scenes Topic Layering<br/>(Side-LLM or deterministic clustering<br/>groups turns into semantic rows)"]
    C1["3a. dcp_compress<br/>(Selectively compress irrelevant rows<br/>e.g. --rows 1,3,5 with --keep / --drop)"]
    C2["3b. dcp_prune<br/>(Strip noisy logs, sweeps,<br/>reasoning & bulky write args)"]
    D["Single Prefix Rebuild<br/>(Relevant layers & active files stay<br/>verbatim; fully reversible)"]

    A -->|"Threshold + min savings met<br/>(or dcp_opportunity)"| B
    B -->|"Same assistant turn<br/>(parallel, auto-coordinated)"| C1
    B -->|"Same assistant turn<br/>(skips compressed rows)"| C2
    C1 --> D
    C2 --> D
    D -->|"Resume work"| A
```

### 1. Stay Cache-Hot by Default
During normal work, DCP does **not** alter older messages or inject dynamic IDs into the system prompt. Your outbound prompt prefix remains unchanged turn over turn so provider prompt caching stays warm.

### 2. Behind-the-Scenes Semantic Topic Layering (`dcp_opportunity` & Unified Nudges)
Real coding sessions aren't strictly linear — you might investigate a bug, dig into a side issue, revisit the original design, and run a test wave. Chopping off everything before "turn N" throws away still-active context.

Instead, whenever context crosses `contextThreshold` with meaningful reclaimable savings (or on demand via `dcp_opportunity` / `/dcp opportunity`), **DCP works behind the scenes to segment the raw message stream into semantically coherent topic layers**:

- **Side-LLM semantic clustering (default, `delegatedCompress.llmTopics: true`)**: An out-of-band call to your configured side model groups related turns into named topic layers — invisibly, without adding turns or cluttering the main session.
- **Deterministic local clustering (`--local` or automatic fallback)**: When LLM clustering is disabled or unavailable, DCP groups turns deterministically with zero extra LLM calls.

DCP delivers the resulting **Unified Opportunity X-Ray** inside the latest tool result (leaving earlier turns untouched), showing:
- Numbered semantic topic layers tagged `[STALE]`, `[IDLE]`, or `[ACTIVE]`
- Each layer's token footprint and per-tool `Prunable:` breakdown (plus reasoning)
- Protected recent `[tail]` and post-compress residuals

Because every layer is named, sized, and indexed, **the agent can judge which layers are irrelevant to its current thread and compress only those** — leaving earlier layers that still matter completely verbatim (even non-contiguously, like `--rows 1,3,5`).

### 3. Two Complementary Surgical Layers — Executed in Parallel
Armed with the semantic map, the agent combines two complementary tools **in a single assistant response**:

1. **`dcp_compress` — Selective Memory Distillation (for irrelevant / concluded layers)**
   - Targets only the rows the agent chooses (`--rows 1,3,5` or `--older-than N`), leaving skipped rows untouched verbatim.
   - An out-of-band side model summarizes each selected span into a compact `[Compressed conversation section] (bN — <topic>)` block in-place.
   - **Agent-steered fidelity**: The main agent directs the summarizer via `--keep` (decisions, exact file paths, symbols, numbers, open blockers) and `--drop` (dead ends, failed retries, verbose logs).
   - **Deterministic Artifact Trail & Pinned Human Constraints**: Every `bN` block automatically preserves verified modified/inspected files, symbols, latest command verdicts, and verbatim `[mNNNN]` standing human constraints extracted from raw unpruned history — and merges them losslessly across `--blocks` roll-ups.
   - **Block roll-ups (`--blocks`)**: On marathon sessions, older `b1..bN` summary blocks can be consolidated into rolled-up blocks in the same call.

2. **`dcp_prune` — Payload Surgery (for kept/active layers & tail)**
   - Deterministic, **zero-LLM** removal of bulky raw payloads without losing narrative flow.
   - Targets transient churn first (`shell` logs, `grep`/`glob` sweeps, prior `--reasoning`) while **preserving active `read` / symbol outputs** so the agent avoids cold re-reads.
   - **Smart `--tool-arguments` stubbing**: Strips bulky `write`/`edit`/`patch` file contents and `peer_start`/`peer_send` message bodies while preserving file paths, patch headers, and routing metadata.
   - **Multi-clause `;` batches**: Combine different tool/row/argument rules in one atomic call (and one undoable batch).

3. **`dcp_recall` — Cache-Safe Lossless Tail Recall (primary & subagents)**
   - Strictly read-only, 3-parameter tool (`ref?`, `query?`, `lines?`) that retrieves exact details from compressed `(bN)` blocks, `[mNNNN]` messages, pruned tool outputs/arguments, or pruned `peer_message` envelopes straight from OpenCode's untouched raw history.
   - Appends a bounded (`<= 12,000` chars) excerpt at the **tail** with **zero prompt-cache prefix invalidation**, ranks conversation/provenance hits above workspace tools and skill/doc loads, leads multi-item searches with a compact `Matches:` index, and stays prunable by later `dcp_prune` sweeps.

> **Why parallel matters**: Dispatching `dcp_compress` (on irrelevant/finished rows) and `dcp_prune` (on kept/active rows or `tail`) in the **same turn** pays **one** prompt-cache prefix rebuild instead of two, feeds full transcripts (not pruned stubs) to the summarizer, and automatically skips any rows claimed by `dcp_compress`.

### 4. Tools Give Capability; the Bundled Skill Gives Judgment
Tools alone aren't enough — an agent needs judgment on *which* semantic layers to compress, *what* raw payloads to prune, and *which* active files to keep verbatim. DCP ships its canonical agent skill at [`skills/dcp-pruning/SKILL.md`](skills/dcp-pruning/SKILL.md), teaching primary agents:
- How to act directly on a unified opportunity snapshot without redundant `dcp_opportunity` calls
- How to cherry-pick concluded/irrelevant topic rows for `dcp_compress` while preserving active working sets in `dcp_prune`
- How to execute one-step **"fresh start"** cleanup when pivoting to a new task

---

## Built-In Safety, Subagents & Guardrails

- **Non-destructive & reversible**: Persisted OpenCode session history is **never modified**. All pruning and compression apply only to the outbound LLM request view and can be reverted anytime via `/dcp unprune` or `/dcp decompress <bN>`.
- **Subagent self-preservation**: Primary-only tools (`dcp_opportunity`, `dcp_compress`) are automatically hidden from subagent schemas, while `dcp_prune` and read-only `dcp_recall` remain available to both primary sessions and subagents. Subagents receive a single-tier budget nudge (default `90%` of `prune.subagent.contextBudget`, overridable per role via `agentContextBudgets`) so they can run a focused `dcp_prune` pass and finish cleanly without hitting context limits.
- **Permission control**: Configure `prune.permission` and `delegatedCompress.permission` as `"ask"` (fail-closed native approval with target re-verification), `"allow"` (autonomous execution), or `"deny"`.
- **Protections**:
  - `prune.protectedSkills` — latest load of listed skills (plus built-in `dcp-pruning`) survives both `dcp_prune` and `dcp_compress`.
  - `protectedFilePatterns` & `commands.protectedTools` — protect critical files and tools from default pruning.
  - `ignoreInstructionPatterns` — glob rules (with `!` negation, evaluated in order) to omit noisy template/fixture `AGENTS.md` or `CLAUDE.md` files from outbound context.
- **Live feedback**: Companion TUI plugin (`./tui`) and experimental GUI plugin (`./gui-experimental`) subscribe to `rpc.opencode-dcp.toast` to show live pruning and compression savings.

---

## Quick Start (OpenCode v2)

### 1. Register the Published npm Package in OpenCode
Add `@vikrant82/opencode-dcp` directly to your OpenCode profile's server config (`opencode.json`) and TUI config (`cli.json`) — OpenCode fetches the published npm package automatically (no local clone or build required):

```jsonc
// opencode.json (server)
{
  "plugins": [
    "@vikrant82/opencode-dcp"
  ]
}
```

```jsonc
// cli.json (TUI toast companion)
{
  "plugins": [
    "@vikrant82/opencode-dcp"
  ]
}
```

*(Pin a specific version with `"@vikrant82/opencode-dcp@4.1.1"` if desired. For local development from a source checkout, run `npm install && npm run build` and point `"plugins"` at your local directory path `"/path/to/opencode-dynamic-context-pruning-v2"` instead.)*

### 2. Link or Copy the Core Agent Skill
Install [`skills/dcp-pruning/SKILL.md`](skills/dcp-pruning/SKILL.md) (bundled inside `@vikrant82/opencode-dcp/skills/dcp-pruning`) into the OpenCode profile where DCP is enabled so the skill loads only where DCP tools exist:

```bash
# Example: copy from a local npm install or symlink from a local checkout
ln -s /path/to/node_modules/@vikrant82/opencode-dcp/skills/dcp-pruning \
      ~/.config/opencode/profiles/work/skills/dcp-pruning
```

### 3. Configure `dcp.jsonc` (Layered)
DCP merges up to three configuration layers in order (later layers override earlier ones):
1. `~/.config/opencode/dcp.jsonc` — global defaults (template: [`config/dcp.base.jsonc`](config/dcp.base.jsonc))
2. `$OPENCODE_CONFIG_DIR/dcp.jsonc` — active profile overrides (template: [`config/dcp.work.jsonc`](config/dcp.work.jsonc))
3. `<project>/.opencode/dcp.jsonc` — optional per-repository overrides

Full JSON Schema for editor validation & autocomplete: [`dcp.schema.json`](dcp.schema.json).

---

## Tools & Slash Commands Reference

### Agent Tools

```text
# Inspect semantic topic layers + per-row prunable breakdown (read-only; side-LLM or --local)
dcp_opportunity({})

# Selectively compress only irrelevant/concluded topic layers (even non-contiguously)
dcp_compress({
  "args": "--rows 1,3,5 --keep \"API contract in src/server.ts, chosen retry budget, failing edge case\" --drop \"verbose test retries and grep sweeps\""
})

# Roll up older summary blocks alongside newly concluded rows in one call
dcp_compress({
  "args": "--blocks b1-b6 --rows 7 --keep \"...\""
})

# Surgical multi-clause prune on kept/active layers (one atomic call, one undo batch)
dcp_prune({
  "args": "--rows 6 --tools shell,grep --reasoning ; --rows 6 --tools write,edit,patch --tool-arguments --skip-tool-outputs"
})

# Cache-safe lossless recall from compressed (bN) blocks or pruned tool calls (read-only; primary & subagents)
dcp_recall({})                                            # Overview of active bN blocks and standalone pruned refs
dcp_recall({ "query": "AssertionError" })                 # 1-hop search across all pruned/compressed items
dcp_recall({ "ref": "b1", "query": "/foo|bar/" })         # Scoped regex search inside b1 (ranked conversation first)
dcp_recall({ "ref": "call_...", "lines": "tail:40" })     # Read an exact or tail line slice without cache bust
```

### Human Slash Commands (`/dcp`)

| Command | Behavior |
| --- | --- |
| `/dcp opportunity [--local\|--llm]` | Unified read-only snapshot of semantic topic layers, per-row prunables, and residuals |
| `/dcp context` | Current prompt token breakdown (system prompt, tool schemas, messages, pruned/compressed savings) |
| `/dcp stats` | Session and cumulative token savings statistics |
| `/dcp prune <args>` | Manual prune with the same selectors as `dcp_prune` (`--dry-run`, `--rows`, `--tools`, `--tool-arguments`, `--reasoning`, `;` clauses) |
| `/dcp unprune` | Restore the latest pruned tool batch (`--all` restores all batches; reasoning cannot be restored) |
| `/dcp topics [--local\|--llm]` | Group history into semantic topic layers (side-LLM or deterministic `--local`) and save for `--rows` |
| `/dcp decompress [bN]` | List active `bN` summary blocks or restore block `bN`'s original messages |
| `/dcp help` | Command reference |

---

## Runtime Storage & Parity Notes

- **Persisted session state**: `~/.local/share/opencode/storage/plugin/dcp/{sessionId}.json` (survives OpenCode restarts; stores IDs, blocks, and estimates only).
- **Same-provider `delegatedCompress.model`**: Overriding the side model (e.g. a faster model on the same provider) works plugin-only via `ctx.session.hook("http.request")` model rewrite on tagged `generate` calls. Cross-provider overrides require host credentials not exposed to plugins and are safely rejected and logged in `runtime.crossProviderSkips`.
- **Technical architecture & hook details**: See [`PROVENANCE.md`](PROVENANCE.md).

## Development & Verification

```bash
npm run build                   # Build dist/server.js, dist/tui.js, dist/gui-experimental.cjs
npm run typecheck               # TypeScript check (tsconfig.json)
npm run typecheck:pinned        # TypeScript check against pinned OpenCode v2 plugin types
npm test                        # Run full unit test suite (node --import tsx --test)
node scripts/verify-package.mjs # Verify dist outputs, package.json exports, and npm pack manifest
```

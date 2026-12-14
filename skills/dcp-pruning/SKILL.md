---
name: dcp-pruning
description: Use when DCP emits a pruning or stale-topics opportunity, the human signals a new task or fresh start, high context calls for pruning old tool content or compressing finished topics, dcp_prune, dcp_compress, or dcp_recall is being considered, recalling pruned or compressed details is needed, or the human asks about /dcp prune, /dcp topics, /dcp unprune, or /dcp decompress.
---

# DCP Pruning

`dcp_opportunity`, `dcp_compress`, and loading `dcp-pruning` are primary-session
only; `dcp_prune` and `dcp_recall` work in **both** primary sessions and
subagents. Subagents deny `dcp_opportunity`/`dcp_compress`/`dcp-pruning`, act
directly on their 90%-budget `dcp_prune` opportunity reminder (`>= 20%` combined
tool + reasoning savings) in one call without `--dry-run`, and never prune
automatically on resume.

## Choose the tool (complementary layers)

- **Inspect on demand (`dcp_opportunity`)** ONLY at a human-requested cleanup,
  task/phase boundary ("start fresh", pause), or peer round wrap-up when **no**
  recent automatic DCP opportunity reminder is already in context. It returns one
  combined snapshot (pre-indexing topic rows for `--rows`, `[STALE]`/`[IDLE]`/`[ACTIVE]`
  tags, per-row `Prunable:` breakdowns, `[tail]`, and post-compress residuals)
  without mutating history. **Never** call `dcp_opportunity` right after DCP
  already injected an opportunity reminder — act directly from that reminder.

`dcp_compress` and `dcp_prune` handle different parts of conversation history and
work best together — pruning verbose logs or compressing concluded phases is safe
because exact historical details remain losslessly recallable via `dcp_recall`
without invalidating the prompt cache:

1. **Compress finished earlier phases (`dcp_compress`)** when an investigation,
   implementation slice, or `subagent` wave is **concluded** and you only need
   its distilled decisions, contracts, findings, and touched files — not the
   turn-by-turn prose, dead ends, or raw `subagent` transcripts. Compression
   replaces those message spans in-place earlier in context with
   `[Compressed conversation section] (bN — <topic>)` blocks. `[STALE]` and
   `[IDLE]` tags are heuristics — skip any row whose exact prose or code is still
   needed verbatim for the current task (e.g. `--rows 1,3,5`).
2. **Prune unneeded raw payloads (`dcp_prune`)** in kept or `[ACTIVE]` rows /
   `tail` by choosing **explicit unneeded `--tools`** from `dcp_opportunity`'s
   per-row `Prunable:` breakdown rather than `--tools *` or `all`:
   - **Prune transient churn first**: `shell` command/test logs, `grep`/`glob`
     sweeps, finished exploratory reads, and prior `--reasoning`.
   - **Preserve your active working set**: keep `read` and `serena_find_symbol`
     outputs for files you are still actively modifying or verifying (evicting
     them forces cold re-reads on later steps); include `read` /
     `serena_find_symbol` only on concluded exploration rows (`--rows <N>`) or
     when transient churn alone does not clear budget.
   - **Keep read/search/shell arguments intact**: apply `--tool-arguments` ONLY
     to bulky-argument write/peer tools (`write,edit,patch` or
     `peer_start,peer_send`) in a separate `;` clause rather than repeating them
     in an output-only clause — add `--skip-tool-outputs` when you want to keep
     their short confirmation/diagnostic outputs, or omit it to prune both
     outputs and bulky arguments together while keeping file paths, symbol
     names, commands, and patch headers visible.
3. **Emit both in parallel in ONE assistant response when both apply**: dispatch
   `dcp_compress` (on finished rows) and at most one `dcp_prune` (on kept/active
   rows or `tail`) **in the same assistant tool-call response**. Never call
   `dcp_prune` in an earlier turn before `dcp_compress` — doing them sequentially
   pays two cache-prefix rewrites and feeds `[Output removed ...]` stubs to the
   summarizer. `dcp_prune` automatically skips rows claimed by a parallel
   `dcp_compress` (including when `--rows` is passed).

Make one substantial batch count: pruning or compressing old history updates the
cached prefix. Nudge thresholds are configured in `dcp.jsonc` (e.g., 200,000–260,000
reported prompt tokens, 20% estimated tool savings, and 50,000 tokens of growth
before another reminder).
Note that `Pre-prune baseline prompt` in `dcp_prune`'s applied summary reports
the *pre-cleanup* baseline — reductions from both `dcp_compress` and `dcp_prune`
take effect automatically on the next request without needing follow-up checks.

## Fresh start for a new task

When the human signals a task boundary — "get ready for a new task", "start
fresh", "clean up context", or wrapping up finished work — treat it as an
opportunity without waiting for a reminder (permissions still govern):

1. Record any open items or state a later session needs first (handoff or memory).
2. When **everything** before the human's fresh-start prompt is concluded,
   compress prior history in **one step** with
   `dcp_compress({"args":"--older-than 1 --keep \"...\" --drop \"...\""})`
   (the latest real human turn is preserved automatically as an island divider,
   while completed peer/subagent waves after it remain eligible). Pair in parallel
   with a targeted `dcp_prune` only if residual active/tail payloads warrant it.
   Otherwise, call `dcp_opportunity({})` once and select only finished `--rows`.
3. Protected skill loads stay. Name open items, branches/commits, active
   decisions, exact file paths, and handoff/memory pointers in `--keep`, and name
   exploratory chatter, failed retries, or verbose test logs in `--drop`.
4. Report briefly what was compressed/pruned, then start the new task.

## `dcp_prune` selectors & multi-clause batches

When the human names a specific selector (e.g. "use `all`"), honor that exact
selector (`{"args":"all"}`). Otherwise, prefer explicit tool names and optional
`--rows` scoping from `dcp_opportunity`:

| `args` | Selection |
| --- | --- |
| `--older-than 4 --tools shell,grep --reasoning` | Session-wide explicit unneeded tools aged ≥ 4 steps + prior reasoning (skips any parallel `dcp_compress` rows) |
| `--rows 2 --tools shell --reasoning` | Strip `shell` outputs + reasoning **only** inside kept row `#2`, leaving `[ACTIVE]` rows and `tail` untouched |
| `--rows 4,tail --older-than 4 --tools grep,read` | Strip `grep,read` exploration outputs aged ≥ 4 steps inside row `#4` and protected `tail` (`unlisted` targets a preserved human turn before peer rows) |
| `--rows 8 --tools shell,grep --reasoning ; --rows 8 --tools write,edit,patch --tool-arguments --skip-tool-outputs` | **Multi-clause `;` batch**: prune transient `shell,grep` outputs + reasoning AND stub bulky `write,edit,patch` bodies in one atomic call while keeping active `read`/`serena_*` outputs and file/symbol headers |
| `--rows 2 --tools shell ; --rows 4,tail --older-than 4 --tools grep` | **Multi-clause `;` batch across rows**: prune different tools in different rows in one call and one `/dcp unprune` batch |
| `--older-than 1 --tools peer_message,peer_start,peer_send --tool-arguments` | Closed peer round-boundary cleanup: answered inbound `peer_message` bodies + outbound `peer_start`/`peer_send` results and bulky `message` args (routing fields preserved) |
| `all` | Broad fallback (age ≥ 1, wildcard tools, top 5 groups + reasoning; enforces `--skip-subagents` and leaves arguments intact) — prefer explicit `--tools` unless requested |

Selection rules:
- **`--rows` vs. `--indexes`**: Optional `--rows <spec>` (`2`, `2-4`, `4,tail`, `unlisted`) selects conversation topic rows from the saved `dcp_opportunity` / `topics` listing. `--indexes <list>` selects numbered tool-group rows from a `--dry-run` table.
- **Outputs vs. `--tool-arguments`**: Tool outputs are pruned by default; whole arguments require explicit `--tool-arguments` on that clause. Put bulky-argument tools in a separate `; ... --tools <bulky-arg-tools> --tool-arguments` clause instead of duplicating them in the first clause (pair with `--skip-tool-outputs` only when keeping their short outputs; omit it to prune both outputs and arguments):
  - `peer_start` / `peer_send`: preserves routing fields (`sessionID`, `peer`, `peerID`, `ownerID`, `title`, `task`, `backend`, `model`, `variant`, `agent`, `duration`, `report`) and stubs `message` (>160 chars) to `[pruned peer message: <N> chars]`.
  - `write` / `edit` / `patch` (`apply_patch`): `write`/`edit` preserve `path`, `filePath`, `replaceAll` and stub `content` / `oldString` / `newString` (>160 chars) to `[pruned file content: <N> chars]`; `patch`/`apply_patch` preserve `*** Add/Delete/Update File` and `*** Move to` headers and stub `patchText` / `patch` (>160 chars) to `[pruned patch content: <N> chars]`.
  - Do **not** pass `--tool-arguments` on `read`, `grep`, `shell`, or `serena_*` (which scrubs file/symbol query parameters for tiny token gain).
- **Ordinary & skill protections**: Without `all` or `--tools`, pruning skips `commands.protectedTools`, `question`/`edit`/`write`, and `protectedFilePatterns`. Explicit `--tools` bypasses those for named tools and selects all matching groups unless capped with `--top-N` (`all` defaults to top 5). The latest load of `dcp-pruning` and `prune.protectedSkills` is always protected (including across `dcp_compress`).
- **Flag precedence & previews**: Skip flags (`--skip-*`) always win and never restore earlier prunes; `--skip-tool-outputs` disables the whole default output/error-input scrub when paired with `--tool-arguments`. `--dry-run` never commits or carries flags forward — repeat desired `--tool-arguments` and `--skip-*` flags on apply.
- **Subagent (`subagent`) & peer preservation**: Prefer `dcp_compress` over `--tools subagent` for finished `subagent` waves so findings survive in summary form; on `dcp_prune`, `--skip-subagents`, `--skip-subagents-inputs`, and `--skip-subagents-outputs` govern parent-session `subagent`/`task` calls only (not child histories or `peer_*` tools; `all` enforces `--skip-subagents`). Prune `peer_message` only after active peer pairs settle and their findings are synthesized.

## Delegated compression (`dcp_compress`)

A side model summarizes selected ranges without seeing the rest of the session;
each range becomes `[Compressed conversation section] (bN — <topic>)` in-place
earlier in your context (`dcp_compress` prints a 1-line receipt naming the active
`bN` blocks rather than repeating the summary text in tool output).

| `args` | Effect |
| --- | --- |
| `topics` (`--llm` \| `--local`) | List compressible earlier topics as numbered rows and save for `--rows` (only needed when no active `dcp_opportunity` listing is saved or a selected row changed). |
| `--rows 1,3,5-6 --keep "<preserve>" [--drop "<omit>"]` | Summarize selected rows from the saved listing (adjacent rows merge; new tail turns do **not** invalidate older rows — fails closed only on compaction or if a selected row changed; non-contiguous rows like `1,3,5` leave skipped rows verbatim). |
| `--blocks b1-b10,b12 --keep "<preserve>" [--drop "<omit>"]` | Consolidate older active `bN` summary blocks (when `[BLOCKS]` hits `>= 15k` tokens, or `>= 12` blocks & `>= 10k` tokens) into rolled-up block(s) in anchor order; combine directly with `--rows` or `--older-than` in one `dcp_compress` call (single cache-prefix rebuild); fails closed if any listed block ID is inactive. |
| `--older-than N --keep "<preserve>" [--drop "<omit>"]` | Summarize all uncompressed turns aged ≥ `N` (`N >= 1`) without a listing (preserving the latest real human turn island). |
| add `--dry-run` | Show target row/turn ranges and token counts without calling the side model. |

- **`--keep` (required)**: Selects what the summarizer preserves from the transcript without adding facts. Name concrete decisions/rationale, active file paths and symbols, test/benchmark numbers, open blockers, and ordering/causal constraints that later work depends on.
- **`--drop` (recommended when noisy)**: Names exploratory dead ends, failed retries, redundant worker prompts, or verbose command logs to omit completely; disables summary minimum-length padding so predominantly noisy slices stay compact.

## Recalling pruned or compressed details (`dcp_recall`)

`dcp_recall` reads untouched raw session history and returns a bounded (`<= 12,000` chars) excerpt at the **tail** of your conversation — strictly read-only, with **zero prompt-cache prefix invalidation**.

- **Prefer `dcp_recall` over `/dcp unprune` or `/dcp decompress`**: `/dcp unprune` and `/dcp decompress` rewrite earlier messages in place and invalidate the cached prefix; `dcp_recall` leaves history untouched and works in both primary sessions and subagents without approval prompts.
- **When to reach for `dcp_recall`**: Use it for **provenance and exact wording** that summaries drop (*"who raised/claimed X?"*, *"why did we decide or reject Y?"*, *"what did the user, peer, or reviewer actually say?"*), and for **historical ephemeral outputs** (earlier test/command logs, tracebacks, pruned patch diffs, pre-edit snapshots) that disk or `git` cannot reproduce.
- **When *not* to recall**: Skip `dcp_recall` when a `bN` summary, `### Artifact Trail`, or `### Pinned Human Constraints` already answers the question **verifiably without guessing**, or when you only need current workspace state (`read` / `git` is better for live files).

| Call | Effect |
| --- | --- |
| `dcp_recall({})` | Overview index of active `bN` blocks and standalone pruned tool/peer refs |
| `dcp_recall({ "query": "AssertionError" })` | 1-hop search across all active compressed `bN` blocks and pruned items (`query` accepts substring or `/regex/` e.g. `/foo\|bar/`, ranked conversation → work → reference docs) |
| `dcp_recall({ "ref": "b1", "query": "pytest" })` | Scoped search inside `b1` (omit `query` for block TOC, or pass `lines: "1-80"` for transcript slice) |
| `dcp_recall({ "ref": "call_...", "lines": "tail:40" })` | Read a line slice of a pruned/compressed tool call (`"1-80"`, `"80-"`, `"42"`, or `"tail:40"`; accepts `[mNNNN]` message refs too) |

- **Prunable by design**: `dcp_recall` outputs are intentionally prunable by later `dcp_prune` sweeps so recalled excerpts never accumulate permanently, while `{ ref, query, lines }` input breadcrumbs stay preserved under `--tool-arguments`.

## Permission mode and consequences

With `allow` (and effective host `allow`), decide from context usefulness and
execute one substantial batch autonomously without asking the human or running
routine `--dry-run` gates. Under `ask`, native approval governs (do not bypass
prompts or retry rejected episodes; continue work after rejection). `/dcp unprune`
restores pruned tool outputs/arguments and `peer_message` bodies (not reasoning).

## Human commands

| Command | Behavior |
| --- | --- |
| `/dcp opportunity [--local\|--llm]` | Unified read-only snapshot of compressible topic rows, per-row prunables, and residuals |
| `/dcp prune <args>` | Same selector flags as `dcp_prune` (including `--rows <spec>`) |
| `/dcp unprune` | Restores the latest pruned tool batch (not reasoning) |
| `/dcp topics [--local\|--llm]` | Lists compressible topic rows |
| `/dcp decompress` / `/dcp decompress <bN>` | Lists active `bN` blocks or restores block `<bN>`'s original messages |
| `/dcp stats`, `/dcp context` | Savings and current context breakdown |

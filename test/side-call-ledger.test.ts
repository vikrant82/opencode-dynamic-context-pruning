import assert from "node:assert/strict"
import { afterEach, beforeEach, describe, it } from "node:test"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { register } from "node:module"

register(
    `data:text/javascript,${encodeURIComponent(`
import { readFile } from "node:fs/promises"
import { fileURLToPath } from "node:url"
export async function load(url, context, next) {
    if (url.includes("/node_modules/jsonc-parser/lib/esm/") && url.endsWith(".js")) {
        const source = await readFile(fileURLToPath(url), "utf-8")
        return { format: "module", source, shortCircuit: true }
    }
    return next(url, context)
}
`)}`,
)

const initialIsolatedRoot = fs.mkdtempSync(path.join(os.tmpdir(), "dcp-side-ledger-init-"))
const savedInitialEnv = {
    HOME: process.env.HOME,
    XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
    XDG_DATA_HOME: process.env.XDG_DATA_HOME,
    XDG_STATE_HOME: process.env.XDG_STATE_HOME,
    XDG_CACHE_HOME: process.env.XDG_CACHE_HOME,
    OPENCODE_PROFILE: process.env.OPENCODE_PROFILE,
    OPENCODE_CONFIG_DIR: process.env.OPENCODE_CONFIG_DIR,
    OPENCODE_CONFIG: process.env.OPENCODE_CONFIG,
}
process.env.HOME = path.join(initialIsolatedRoot, "home")
process.env.XDG_CONFIG_HOME = path.join(initialIsolatedRoot, "config")
process.env.XDG_DATA_HOME = path.join(initialIsolatedRoot, "data")
process.env.XDG_STATE_HOME = path.join(initialIsolatedRoot, "state")
process.env.XDG_CACHE_HOME = path.join(initialIsolatedRoot, "cache")
process.env.OPENCODE_PROFILE = "work"
delete process.env.OPENCODE_CONFIG_DIR
delete process.env.OPENCODE_CONFIG
process.on("exit", () => {
    for (const [key, val] of Object.entries(savedInitialEnv)) {
        if (val === undefined) delete process.env[key]
        else process.env[key] = val
    }
    try {
        fs.rmSync(initialIsolatedRoot, { recursive: true, force: true })
    } catch {}
})

const { setupDcpServer } = await import("../src/server")
import {
    createV2AdapterRuntime,
    createV2CompatClient,
    handleGenerateHook,
    handleSideGenerateHttpRequest,
} from "../src/v2-adapter"
import {
    SIDE_CALL_LEDGER_FILE,
    SIDE_CALL_LEDGER_MAX_BYTES,
    appendSideCallLedger,
    resolveSideCallLedgerDir,
    resolveSideCallLedgerPath,
    type SideCallLedgerEntry,
} from "../lib/state/side-call-ledger"
import { countTokens } from "../lib/token-utils"
import type { WithParts } from "../lib/state/types"
import type { Plugin as ServerPlugin } from "@opencode/plugin"

function readLedgerEntries(filePath = resolveSideCallLedgerPath()): SideCallLedgerEntry[] {
    if (!fs.existsSync(filePath)) return []
    const raw = fs.readFileSync(filePath, "utf8").trim()
    if (!raw) return []
    return raw.split("\n").map((line) => JSON.parse(line) as SideCallLedgerEntry)
}

describe("DCP side-call ledger & OpenCode 2.1.4 scratch-session capture", () => {
    let testRoot: string

    beforeEach(() => {
        testRoot = fs.mkdtempSync(path.join(os.tmpdir(), "dcp-side-ledger-"))
        process.env.HOME = path.join(testRoot, "home")
        process.env.XDG_CONFIG_HOME = path.join(testRoot, "config")
        process.env.XDG_DATA_HOME = path.join(testRoot, "data")
        process.env.XDG_STATE_HOME = path.join(testRoot, "state")
        process.env.XDG_CACHE_HOME = path.join(testRoot, "cache")
        process.env.OPENCODE_PROFILE = "work"
    })

    afterEach(() => {
        try {
            fs.rmSync(testRoot, { recursive: true, force: true })
        } catch {}
    })

    it("captures real tokens, cache, and cost via session.get(scratchId) before session.remove when session.generate returns text-only envelope", async () => {
        const runtime = createV2AdapterRuntime()
        const createCalls: any[] = []
        const removeCalls: any[] = []
        const generateCalls: any[] = []
        const getCalls: string[] = []
        const statelessGenerateCalls: any[] = []
        let scratchAlive = false
        let scratchUsage:
            | {
                  tokens: {
                      input: number
                      output: number
                      reasoning: number
                      cache: { read: number; write: number }
                  }
                  cost: number
              }
            | undefined
        let isolatedHookSnapshot:
            | {
                  system: any[]
                  messages: any[]
                  toolKeys: string[]
              }
            | undefined

        const compat = createV2CompatClient(
            {
                directory: testRoot,
                generate: {
                    text: async (input: any) => {
                        statelessGenerateCalls.push(input)
                        return { data: { text: "unexpected stateless fallback" } }
                    },
                },
                session: {
                    get: async ({ sessionID }: { sessionID: string }) => {
                        getCalls.push(sessionID)
                        if (sessionID === "ses_scratch_child_99") {
                            if (!scratchAlive) {
                                throw new Error("Scratch session was already removed before session.get!")
                            }
                            return {
                                data: {
                                    id: sessionID,
                                    parentID: "ses_parent_42",
                                    tokens: scratchUsage?.tokens ?? {
                                        input: 0,
                                        output: 0,
                                        reasoning: 0,
                                        cache: { read: 0, write: 0 },
                                    },
                                    cost: scratchUsage?.cost ?? 0,
                                },
                            }
                        }
                        return {
                            data: {
                                id: sessionID,
                                agent: "build_oc_peers",
                                model: {
                                    providerID: "github-copilot",
                                    id: "claude-opus-4.6",
                                },
                            },
                        }
                    },
                    context: async () => [],
                    synthetic: async () => ({ data: { messageID: "msg_syn" } }),
                    create: (async (opts: any) => {
                        createCalls.push(opts)
                        scratchAlive = true
                        return { data: { id: "ses_scratch_child_99" } }
                    }) as any,
                    remove: (async (opts: any) => {
                        removeCalls.push(opts)
                        if (opts.sessionID === "ses_scratch_child_99") {
                            scratchAlive = false
                        }
                    }) as any,
                    generate: (async (opts: any) => {
                        generateCalls.push(opts)
                        const hookInput = {
                            sessionID: opts.sessionID,
                            system: [{ type: "text" as const, text: "Default host system prompt" }],
                            messages: [
                                {
                                    role: "user",
                                    content: [{ type: "text", text: opts.prompt }],
                                },
                            ],
                            tools: {
                                bash: { description: "bash", input: {} },
                                read: { description: "read", input: {} },
                            } as Record<string, any>,
                        }
                        handleGenerateHook(hookInput, runtime)
                        isolatedHookSnapshot = {
                            system: structuredClone(hookInput.system),
                            messages: structuredClone(hookInput.messages),
                            toolKeys: Object.keys(hookInput.tools),
                        }
                        scratchUsage = {
                            tokens: {
                                input: 1840,
                                output: 312,
                                reasoning: 64,
                                cache: { read: 1200, write: 240 },
                            },
                            cost: 0.0042,
                        }
                        // Real SessionGenerateResponse strips tokens & cost, returning only text
                        return {
                            data: {
                                text: "COMPRESSED_SUMMARY_SECRET_PAYLOAD",
                            },
                        }
                    }) as any,
                },
            } as any,
            runtime,
        )

        const created = await compat.session.create({
            body: {
                parentID: "ses_parent_42",
                title: "DCP Delegated Compress (ephemeral)",
            },
        })

        const promptRes = await compat.session.prompt({
            path: { id: created.data.id },
            body: {
                model: {
                    providerID: "github-copilot",
                    modelID: "gpt-6-luna#low",
                },
                system: "CONFIDENTIAL_COMPRESS_SYSTEM_PROMPT",
                parts: [
                    {
                        type: "text",
                        text: "CONFIDENTIAL_TRANSCRIPT_BODY_WITH_SECRETS",
                    },
                ],
            },
        })
        await compat.session.delete({ path: { id: created.data.id } })

        assert.equal(statelessGenerateCalls.length, 0)
        assert.deepEqual(createCalls, [
            {
                parentID: "ses_parent_42",
                title: "DCP Delegated Compress (ephemeral)",
                model: {
                    providerID: "github-copilot",
                    id: "gpt-6-luna",
                    variant: "low",
                },
            },
        ])
        assert.deepEqual(generateCalls, [
            {
                sessionID: "ses_scratch_child_99",
                prompt: "CONFIDENTIAL_TRANSCRIPT_BODY_WITH_SECRETS",
            },
        ])
        assert.equal(getCalls.includes("ses_scratch_child_99"), true)
        assert.equal(scratchAlive, false)
        assert.deepEqual(isolatedHookSnapshot, {
            system: [{ type: "text", text: "CONFIDENTIAL_COMPRESS_SYSTEM_PROMPT" }],
            messages: [
                {
                    role: "user",
                    content: [
                        {
                            type: "text",
                            text: "CONFIDENTIAL_TRANSCRIPT_BODY_WITH_SECRETS",
                        },
                    ],
                },
            ],
            toolKeys: [],
        })
        assert.deepEqual(removeCalls, [{ sessionID: "ses_scratch_child_99" }])
        assert.equal(runtime.activeSideGenerateBySession.has("ses_scratch_child_99"), false)
        assert.equal(promptRes.data.parts[0].text, "COMPRESSED_SUMMARY_SECRET_PAYLOAD")

        const ledgerPath = resolveSideCallLedgerPath()
        const rawLedger = fs.readFileSync(ledgerPath, "utf8")
        assert.equal(rawLedger.includes("CONFIDENTIAL_COMPRESS_SYSTEM_PROMPT"), false)
        assert.equal(rawLedger.includes("CONFIDENTIAL_TRANSCRIPT_BODY_WITH_SECRETS"), false)
        assert.equal(rawLedger.includes("COMPRESSED_SUMMARY_SECRET_PAYLOAD"), false)
        assert.equal(rawLedger.includes("ses_scratch_child_99"), false)
        assert.equal(rawLedger.includes("dcp_ephemeral_"), false)

        const entries = readLedgerEntries(ledgerPath)
        assert.equal(entries.length, 1)
        const entry = entries[0]!
        assert.equal(entry.v, 1)
        assert.match(entry.id, /^dcp_side_\d+_\d+$/)
        assert.equal(Number.isInteger(entry.at), true)
        assert.equal(Number.isInteger(entry.completedAt), true)
        assert.equal(entry.completedAt >= entry.at, true)
        assert.equal(entry.latencyMs, entry.completedAt - entry.at)
        assert.equal(entry.sessionID, "ses_parent_42")
        assert.equal(entry.agent, "build_oc_peers")
        assert.equal(entry.purpose, "compress")
        assert.equal(entry.label, "DCP Delegated Compress")
        assert.equal(entry.providerID, "github-copilot")
        assert.equal(entry.modelID, "gpt-6-luna")
        assert.equal(entry.variant, "low")
        assert.equal(entry.inputTokens, 1840)
        assert.equal(entry.outputTokens, 312)
        assert.equal(entry.reasoningTokens, 64)
        assert.equal(entry.cacheRead, 1200)
        assert.equal(entry.cacheWrite, 240)
        assert.equal(entry.cost, 0.0042)
        assert.equal(entry.estimated, false)
    })

    it("retries ctx.session.create without parentID when parentSessionID is missing in host DB and still logs parentSessionID", async () => {
        const runtime = createV2AdapterRuntime()
        const createCalls: any[] = []
        const removeCalls: any[] = []

        const compat = createV2CompatClient(
            {
                directory: testRoot,
                session: {
                    get: async ({ sessionID }: { sessionID: string }) => {
                        if (sessionID === "ses_scratch_orphan_1") {
                            return {
                                data: {
                                    id: sessionID,
                                    tokens: {
                                        input: 420,
                                        output: 55,
                                        reasoning: 0,
                                        cache: { read: 0, write: 0 },
                                    },
                                    cost: 0,
                                },
                            }
                        }
                        throw new Error("Session not found")
                    },
                    context: async () => [],
                    synthetic: async () => ({ data: { messageID: "msg_syn" } }),
                    create: (async (opts: any) => {
                        createCalls.push(opts)
                        if (opts.parentID) {
                            throw new Error("FOREIGN KEY constraint failed: parent session missing")
                        }
                        return { data: { id: "ses_scratch_orphan_1" } }
                    }) as any,
                    remove: (async (opts: any) => {
                        removeCalls.push(opts)
                    }) as any,
                    generate: (async () => ({
                        data: {
                            text: '[{"startRef":"m0001","endRef":"m0002","title":"Auth","summary":"Fixed auth"}]',
                        },
                    })) as any,
                },
            } as any,
            runtime,
        )

        const created = await compat.session.create({
            body: {
                parentID: "ses_unpersisted_parent",
                title: "DCP Topic Analysis (ephemeral)",
            },
        })
        await compat.session.prompt({
            path: { id: created.data.id },
            body: {
                model: { providerID: "github-copilot", modelID: "gpt-6-luna" },
                parts: [{ type: "text", text: "Analyze conversation topics" }],
            },
        })

        assert.equal(createCalls.length, 2)
        assert.equal(createCalls[0].parentID, "ses_unpersisted_parent")
        assert.equal("parentID" in createCalls[1], false)
        assert.deepEqual(removeCalls, [{ sessionID: "ses_scratch_orphan_1" }])

        const entries = readLedgerEntries()
        assert.equal(entries.length, 1)
        assert.equal(entries[0]!.sessionID, "ses_unpersisted_parent")
        assert.equal(entries[0]!.agent, "main")
        assert.equal(entries[0]!.purpose, "topics")
        assert.equal(entries[0]!.label, "DCP Topic Analysis")
        assert.equal(entries[0]!.inputTokens, 420)
        assert.equal(entries[0]!.outputTokens, 55)
        assert.equal(entries[0]!.cost, 0)
        assert.equal(entries[0]!.estimated, false)
        assert.equal(entries[0]!.variant, undefined)
        assert.equal("variant" in entries[0]!, false)
    })

    it("rejects immediately on abort when ctx.session.generate hangs, invokes interrupt + remove, and writes no ledger entry on error or abort", async () => {
        const runtime = createV2AdapterRuntime()
        const interruptCalls: string[] = []
        const removeCalls: string[] = []
        let generateStartedResolve: (() => void) | undefined
        const generateStarted = new Promise<void>((resolve) => {
            generateStartedResolve = resolve
        })

        const compat = createV2CompatClient(
            {
                directory: testRoot,
                session: {
                    get: async ({ sessionID }: { sessionID: string }) => ({
                        data: { id: sessionID, agent: "build" },
                    }),
                    context: async () => [],
                    synthetic: async () => ({ data: { messageID: "msg_syn" } }),
                    create: (async () => ({
                        data: { id: `ses_scratch_${removeCalls.length + 1}` },
                    })) as any,
                    interrupt: (async ({ sessionID }: { sessionID: string }) => {
                        interruptCalls.push(sessionID)
                        return { interrupted: true }
                    }) as any,
                    remove: (async ({ sessionID }: { sessionID: string }) => {
                        removeCalls.push(sessionID)
                    }) as any,
                    // Matches adaptApiMethod: ignores 2nd options argument and hangs forever on ses_scratch_2
                    generate: (async ({ sessionID }: { sessionID: string }) => {
                        assert.equal(runtime.activeSideGenerateBySession.has(sessionID), true)
                        if (sessionID === "ses_scratch_1") {
                            throw new Error("Upstream rate limit 429")
                        }
                        generateStartedResolve?.()
                        return await new Promise<never>(() => {})
                    }) as any,
                },
            } as any,
            runtime,
        )

        const ephem1 = await compat.session.create({
            body: { parentID: "ses_p1", title: "DCP Delegated Compress (ephemeral)" },
        })
        await assert.rejects(
            () =>
                compat.session.prompt({
                    path: { id: ephem1.data.id },
                    body: { parts: [{ type: "text", text: "Compress turn" }] },
                }),
            /Upstream rate limit 429/,
        )
        assert.equal(runtime.activeSideGenerateBySession.size, 0)
        assert.deepEqual(interruptCalls, [])
        assert.deepEqual(removeCalls, ["ses_scratch_1"])

        const abortController = new AbortController()
        const ephem2 = await compat.session.create({
            body: { parentID: "ses_p2", title: "DCP Delegated Compress (ephemeral)" },
        })
        const pendingPrompt = compat.session.prompt({
            path: { id: ephem2.data.id },
            signal: abortController.signal,
            body: { parts: [{ type: "text", text: "Hanging compress prompt" }] },
        })

        await generateStarted
        abortController.abort()

        await assert.rejects(() => pendingPrompt, /Aborted/)
        assert.deepEqual(interruptCalls, ["ses_scratch_2"])
        assert.deepEqual(removeCalls, ["ses_scratch_1", "ses_scratch_2"])
        assert.equal(runtime.activeSideGenerateBySession.size, 0)
        assert.deepEqual(readLedgerEntries(), [])
    })

    it("skips handleSideGenerateHttpRequest model rewrite and crossProviderSkips on unmodeled Path A scratch calls when delegatedCompress.model is configured", async () => {
        const runtime = createV2AdapterRuntime()
        const rewrittenModels: string[] = []

        const compat = createV2CompatClient(
            {
                directory: testRoot,
                session: {
                    get: async ({ sessionID }: { sessionID: string }) => ({
                        data: {
                            id: sessionID,
                            agent: "build_oc_peers",
                            model: { providerID: "github-copilot", id: "gpt-4.1" },
                            ...(sessionID === "ses_scratch_unmodeled"
                                ? {
                                      tokens: {
                                          input: 210,
                                          output: 35,
                                          reasoning: 0,
                                          cache: { read: 0, write: 0 },
                                      },
                                      cost: 0.0004,
                                  }
                                : {}),
                        },
                    }),
                    context: async () => [],
                    synthetic: async () => ({ data: { messageID: "msg_syn" } }),
                    create: (async () => ({
                        data: { id: "ses_scratch_unmodeled" },
                    })) as any,
                    remove: (async () => {}) as any,
                    generate: (async ({ sessionID, prompt }: { sessionID: string; prompt: string }) => {
                        const genInput = {
                            sessionID,
                            system: [{ type: "text" as const, text: "Host default system" }],
                            messages: [{ role: "user", content: [{ type: "text", text: prompt }] }],
                            tools: { read: { description: "read", input: {} } } as Record<string, any>,
                        }
                        handleGenerateHook(genInput, runtime)

                        // 1) Same-provider configuredCompressModel must NOT rewrite unmodeled scratch request
                        const sameProviderHttp = {
                            sessionID,
                            agent: "build_oc_peers",
                            model: { providerID: "github-copilot", id: "gpt-4.1" },
                            kind: "generate" as const,
                            request: new Request("https://api.githubcopilot.com/chat/completions", {
                                method: "POST",
                                headers: { "content-type": "application/json" },
                                body: JSON.stringify({
                                    model: "gpt-4.1",
                                    messages: [{ role: "user", content: prompt }],
                                }),
                            }),
                        }
                        await handleSideGenerateHttpRequest(
                            sameProviderHttp,
                            runtime,
                            "github-copilot/gpt-4o",
                        )
                        rewrittenModels.push(
                            JSON.parse(await sameProviderHttp.request.text()).model,
                        )

                        // 2) Cross-provider configuredCompressModel must NOT record crossProviderSkips on scratch
                        const crossProviderHttp = {
                            sessionID,
                            agent: "build_oc_peers",
                            model: { providerID: "github-copilot", id: "gpt-4.1" },
                            kind: "generate" as const,
                            request: new Request("https://api.githubcopilot.com/chat/completions", {
                                method: "POST",
                                headers: { "content-type": "application/json" },
                                body: JSON.stringify({
                                    model: "gpt-4.1",
                                    messages: [{ role: "user", content: prompt }],
                                }),
                            }),
                        }
                        await handleSideGenerateHttpRequest(
                            crossProviderHttp,
                            runtime,
                            "anthropic/claude-3-5-haiku",
                        )
                        rewrittenModels.push(
                            JSON.parse(await crossProviderHttp.request.text()).model,
                        )

                        return { data: { text: "Unmodeled side response" } }
                    }) as any,
                },
            } as any,
            runtime,
        )

        const ephem = await compat.session.create({
            body: {
                parentID: "ses_parent_unmodeled",
                title: "Custom helper call (ephemeral)",
            },
        })
        const res = await compat.session.prompt({
            path: { id: ephem.data.id },
            body: {
                parts: [{ type: "text", text: "Check helper status" }],
            },
        })

        assert.equal(res.data.parts[0].text, "Unmodeled side response")
        assert.deepEqual(rewrittenModels, ["gpt-4.1", "gpt-4.1"])
        assert.deepEqual(runtime.crossProviderSkips, [])

        const entries = readLedgerEntries()
        assert.equal(entries.length, 1)
        assert.equal(entries[0]!.sessionID, "ses_parent_unmodeled")
        assert.equal(entries[0]!.providerID, "github-copilot")
        assert.equal(entries[0]!.modelID, "gpt-4.1")
        assert.equal(entries[0]!.inputTokens, 210)
        assert.equal(entries[0]!.outputTokens, 35)
        assert.equal(entries[0]!.estimated, false)
    })

    it("falls back to stateless ctx.generate.text on Path B with estimated token counts and resolves agent from cached context messages", async () => {
        const runtime = createV2AdapterRuntime()
        const cachedMessages: WithParts[] = [
            {
                info: {
                    id: "msg_u1",
                    sessionID: "ses_cached_parent",
                    role: "user",
                    agent: "build",
                    time: { created: 10 },
                } as any,
                parts: [{ id: "p_u1", type: "text", text: "Inspect repo" } as any],
            },
            {
                info: {
                    id: "msg_a1",
                    sessionID: "ses_cached_parent",
                    role: "assistant",
                    agent: "architect",
                    providerID: "anthropic",
                    modelID: "claude-sonnet-4.5",
                    time: { created: 11, completed: 12 },
                } as any,
                parts: [{ id: "p_a1", type: "text", text: "Inspected." } as any],
            },
        ]

        const systemPrompt = "Return valid JSON topic boundaries."
        const userPrompt = "m0001 user: Inspect repo\nm0002 assistant: Inspected."
        const fullPrompt = `${systemPrompt}\n\n${userPrompt}`
        const outputText = '[{"startRef":"m0001","endRef":"m0002","title":"Repo inspection","summary":"Inspected repo."}]'

        const compat = createV2CompatClient(
            {
                directory: testRoot,
                generate: {
                    text: async () => ({ data: { text: outputText } } as any),
                },
                session: {
                    get: async ({ sessionID }: { sessionID: string }) => ({
                        data: { id: sessionID },
                    }),
                    context: async () => [],
                    synthetic: async () => ({ data: { messageID: "msg_syn" } }),
                    generate: async () => {
                        throw new Error("must not call session.generate when generate.text handles Path B")
                    },
                },
            } as any,
            runtime,
            {
                getLatestContextMessages: (id) =>
                    id === "ses_cached_parent" ? cachedMessages : undefined,
            },
        )

        const created = await compat.session.create({
            body: {
                parentID: "ses_cached_parent",
                title: "DCP Topic Analysis (ephemeral)",
            },
        })
        const res = await compat.session.prompt({
            path: { id: created.data.id },
            body: {
                model: { providerID: "github-copilot", modelID: "gpt-6-luna" },
                variant: "medium",
                system: systemPrompt,
                parts: [{ type: "text", text: userPrompt }],
            },
        })

        assert.equal(res.data.parts[0].text, outputText)
        const entries = readLedgerEntries()
        assert.equal(entries.length, 1)
        const entry = entries[0]!
        assert.equal(entry.sessionID, "ses_cached_parent")
        assert.equal(entry.agent, "architect")
        assert.equal(entry.purpose, "topics")
        assert.equal(entry.label, "DCP Topic Analysis")
        assert.equal(entry.providerID, "github-copilot")
        assert.equal(entry.modelID, "gpt-6-luna")
        assert.equal(entry.variant, "medium")
        assert.equal(entry.inputTokens, countTokens(fullPrompt))
        assert.equal(entry.outputTokens, countTokens(outputText))
        assert.equal(entry.reasoningTokens, 0)
        assert.equal(entry.cacheRead, 0)
        assert.equal(entry.cacheWrite, 0)
        assert.equal("cost" in entry, false)
        assert.equal(entry.estimated, true)
    })

    it("falls back to ctx.generate.text when ctx.session.create returns no scratch id and extracts real usage when present", async () => {
        const runtime = createV2AdapterRuntime()
        let generateTextCalled = false

        const compat = createV2CompatClient(
            {
                directory: testRoot,
                generate: {
                    text: async () => {
                        generateTextCalled = true
                        return {
                            text: "Stateless summary output",
                            usage: {
                                inputTokens: 610,
                                outputTokens: 92,
                                reasoningTokens: 16,
                                cachedInputTokens: 400,
                                cacheWriteTokens: 50,
                            },
                            cost: 0.0009,
                        }
                    },
                },
                session: {
                    get: async ({ sessionID }: { sessionID: string }) => ({
                        data: {
                            id: sessionID,
                            agent: "reviewer",
                        },
                    }),
                    context: async () => [],
                    synthetic: async () => ({ data: { messageID: "msg_syn" } }),
                    create: (async () => ({ data: {} })) as any,
                    remove: (async () => {
                        throw new Error("must not call remove when create returned no id")
                    }) as any,
                    generate: (async () => {
                        throw new Error("must not call session.generate without scratchId")
                    }) as any,
                },
            } as any,
            runtime,
        )

        const created = await compat.session.create({
            body: {
                parentID: "ses_no_scratch_id",
                title: "DCP Delegated Compress (ephemeral)",
            },
        })
        const res = await compat.session.prompt({
            path: { id: created.data.id },
            body: {
                model: { providerID: "github-copilot", modelID: "gpt-6-luna" },
                parts: [{ type: "text", text: "Compress turn" }],
            },
        })

        assert.equal(generateTextCalled, true)
        assert.equal(res.data.parts[0].text, "Stateless summary output")
        const entries = readLedgerEntries()
        assert.equal(entries.length, 1)
        const entry = entries[0]!
        assert.equal(entry.sessionID, "ses_no_scratch_id")
        assert.equal(entry.agent, "reviewer")
        assert.equal(entry.purpose, "compress")
        assert.equal(entry.inputTokens, 610)
        assert.equal(entry.outputTokens, 92)
        assert.equal(entry.reasoningTokens, 16)
        assert.equal(entry.cacheRead, 400)
        assert.equal(entry.cacheWrite, 50)
        assert.equal(entry.cost, 0.0009)
        assert.equal(entry.estimated, false)
    })

    it("wires end-to-end dcp_compress tool execution and abort cancellation through setupDcpServer scratch session", async () => {
        const addedTools: any[] = []
        const sessionHooks = new Map<string, (input: any) => Promise<void> | void>()
        const scratchInterrupted: string[] = []
        const scratchRemoved: string[] = []
        let scratchCounter = 0
        let hangNextGenerate = false
        let hangingGenerateStartedResolve: (() => void) | undefined
        const hangingGenerateStarted = new Promise<void>((resolve) => {
            hangingGenerateStartedResolve = resolve
        })
        const bigToolOutput = "detailed build verification log line\n".repeat(120)

        const sessionMessages: any[] = [
            {
                id: "m_u1",
                type: "user",
                time: { created: 100 },
                text: "Run full build verification.",
            },
            {
                id: "m_a1",
                type: "assistant",
                time: { created: 110, completed: 115 },
                agent: "build_oc_peers",
                model: { providerID: "github-copilot", id: "claude-opus-4.6" },
                content: [
                    {
                        type: "tool",
                        id: "call_build_1",
                        name: "bash",
                        state: {
                            status: "completed",
                            input: { command: "npm test" },
                            output: bigToolOutput,
                            time: { created: 111, completed: 114 },
                        },
                    },
                    { type: "text", text: "Build verification finished." },
                ],
            },
            {
                id: "m_u2",
                type: "user",
                time: { created: 200 },
                text: "Now compress the build verification block and continue.",
            },
            {
                id: "m_a2",
                type: "assistant",
                time: { created: 210, completed: 215 },
                agent: "build_oc_peers",
                model: { providerID: "github-copilot", id: "claude-opus-4.6" },
                content: [{ type: "text", text: "Compressing range now." }],
            },
        ]

        const mockCtx: ServerPlugin.Context = {
            options: {},
            location: {
                directory: testRoot,
                project: { id: "proj_1", directory: testRoot, name: "proj" },
            } as any,
            tool: {
                list: async () => [],
                hook: async () => ({ dispose: async () => {} }),
                transform: async (cb: (editor: any) => void) => {
                    cb({
                        add(tool: any) {
                            addedTools.push(tool)
                        },
                        get: () => undefined,
                        replace: () => {},
                        remove: () => {},
                        list: () => addedTools,
                    })
                    return { dispose: async () => {} }
                },
            } as any,
            command: {
                list: async () => [],
                transform: async () => ({ dispose: async () => {} }),
            } as any,
            session: {
                hook: async (name: string, fn: any) => {
                    sessionHooks.set(name, fn)
                    return { dispose: async () => {} }
                },
                get: async ({ sessionID }: { sessionID: string }) => {
                    if (sessionID.startsWith("ses_scratch_e2e_")) {
                        return {
                            data: {
                                id: sessionID,
                                tokens: {
                                    input: 950,
                                    output: 48,
                                    reasoning: 12,
                                    cache: { read: 512, write: 0 },
                                },
                                cost: 0.0011,
                            },
                        }
                    }
                    return {
                        data: {
                            id: sessionID,
                            agent: "build_oc_peers",
                            model: { providerID: "github-copilot", id: "claude-opus-4.6" },
                        },
                    }
                },
                context: async () => sessionMessages,
                todo: async () => [],
                prompt: async () => ({ data: { messageID: "msg_p1" } }),
                synthetic: async () => ({ data: { messageID: "msg_s1" } }),
                create: async () => {
                    scratchCounter += 1
                    return { data: { id: `ses_scratch_e2e_${scratchCounter}` } }
                },
                interrupt: async ({ sessionID }: { sessionID: string }) => {
                    scratchInterrupted.push(sessionID)
                    return { interrupted: true }
                },
                remove: async ({ sessionID }: { sessionID: string }) => {
                    scratchRemoved.push(sessionID)
                },
                generate: async ({ sessionID, prompt }: { sessionID: string; prompt: string }) => {
                    const genHook = sessionHooks.get("generate")
                    if (genHook) {
                        await genHook({
                            sessionID,
                            system: [{ type: "text", text: "Host default system" }],
                            messages: [{ role: "user", content: [{ type: "text", text: prompt }] }],
                            tools: { bash: { description: "bash", input: {} } },
                        })
                    }
                    if (hangNextGenerate) {
                        hangingGenerateStartedResolve?.()
                        return await new Promise<never>(() => {})
                    }
                    return {
                        data: {
                            text: "Verified build passed with zero failures.",
                        },
                    }
                },
                abort: async () => {},
            } as any,
            permission: {
                list: async () => [],
                check: async () => "allow",
                assert: async () => {},
                reply: async () => {},
                hook: async () => ({ dispose: async () => {} }),
            } as any,
            agent: {
                get: async () => undefined,
                list: async () => [],
                transform: async () => ({ dispose: async () => {} }),
            } as any,
            skill: {
                get: async () => undefined,
                list: async () => [],
                transform: async () => ({ dispose: async () => {} }),
            } as any,
            mcp: {
                list: async () => [],
                transform: async () => ({ dispose: async () => {} }),
            } as any,
            rpc: {
                register: async () => ({
                    events: { emit: async () => {} },
                    dispose: async () => {},
                }),
            } as any,
            storage: {
                read: async () => undefined,
                write: async () => {},
                remove: async () => {},
                list: async () => [],
            } as any,
            event: {
                subscribe: () => ({
                    async *[Symbol.asyncIterator]() {},
                }),
            } as any,
        } as unknown as ServerPlugin.Context

        const server = await setupDcpServer(mockCtx, {
            configOverride: {
                turnProtection: { enabled: false, turns: 0 },
                delegatedCompress: {
                    enabled: true,
                    permission: "allow",
                    model: "github-copilot/gpt-6-luna",
                    protectRecentTurns: 1,
                    showCompression: false,
                    minSavingsTokens: 10,
                    minSavingsRatio: 0.05,
                    protectedTools: [],
                    nudge: {
                        enabled: false,
                        contextThreshold: 80000,
                        minSavingsTokens: 1000,
                        minRangeMessages: 4,
                        olderThanTurns: 2,
                    },
                } as any,
            },
        })

        try {
            const compressTool = addedTools.find((t) => t.name === "dcp_compress")
            assert.ok(compressTool)

            // 1) Aborting toolCtx.signal during dcp_compress propagates through runEphemeralSidePrompt -> compat.session.prompt
            hangNextGenerate = true
            const toolAbort = new AbortController()
            const pendingCompress = compressTool.execute(
                {
                    args: '--older-than 1 --keep "Preserve build pass/fail outcome."',
                },
                {
                    sessionID: "ses_e2e_parent",
                    messageID: "m_a2",
                    id: "call_compress_abort",
                    agent: "build_oc_peers",
                    signal: toolAbort.signal,
                },
            )
            await hangingGenerateStarted
            toolAbort.abort()
            await assert.rejects(() => pendingCompress, /Delegated compression aborted/)
            assert.deepEqual(scratchInterrupted, ["ses_scratch_e2e_1"])
            assert.deepEqual(scratchRemoved, ["ses_scratch_e2e_1"])
            assert.deepEqual(readLedgerEntries(), [])

            // 2) Normal completion records real usage from session.get(scratchId)
            hangNextGenerate = false
            const toolResult = await compressTool.execute(
                {
                    args: '--older-than 1 --keep "Preserve build pass/fail outcome."',
                },
                {
                    sessionID: "ses_e2e_parent",
                    messageID: "m_a2",
                    id: "call_compress_1",
                    agent: "build_oc_peers",
                    signal: new AbortController().signal,
                },
            )

            assert.match(String(toolResult.content?.[0]?.text ?? ""), /\(1 compressed\)/)
            assert.deepEqual(scratchRemoved, ["ses_scratch_e2e_1", "ses_scratch_e2e_2"])

            const entries = readLedgerEntries()
            assert.equal(entries.length, 1)
            assert.equal(entries[0]!.sessionID, "ses_e2e_parent")
            assert.equal(entries[0]!.agent, "build_oc_peers")
            assert.equal(entries[0]!.purpose, "compress")
            assert.equal(entries[0]!.label, "DCP Delegated Compress")
            assert.equal(entries[0]!.providerID, "github-copilot")
            assert.equal(entries[0]!.modelID, "gpt-6-luna")
            assert.equal(entries[0]!.inputTokens, 950)
            assert.equal(entries[0]!.outputTokens, 48)
            assert.equal(entries[0]!.reasoningTokens, 12)
            assert.equal(entries[0]!.cacheRead, 512)
            assert.equal(entries[0]!.cacheWrite, 0)
            assert.equal(entries[0]!.cost, 0.0011)
            assert.equal(entries[0]!.estimated, false)
        } finally {
            await server.cleanup()
        }
    })

    it("resolves XDG_DATA_HOME dynamically, sets 0o700/0o600 permissions, skips zero-token calls, rotates at exact 5 MiB boundary, and never throws on I/O errors", () => {
        const customXdgA = path.join(testRoot, "xdg-a")
        const customXdgB = path.join(testRoot, "xdg-b")

        process.env.XDG_DATA_HOME = customXdgA
        assert.equal(
            resolveSideCallLedgerDir(),
            path.join(customXdgA, "opencode", "storage", "plugin", "dcp"),
        )

        const skipped = appendSideCallLedger({
            at: 1000,
            completedAt: 1010,
            sessionID: "ses_zero",
            inputTokens: 0,
            outputTokens: 0,
            reasoningTokens: 0,
            cacheRead: 0,
            cacheWrite: 0,
            estimated: false,
        })
        assert.equal(skipped, null)
        assert.equal(fs.existsSync(resolveSideCallLedgerPath()), false)

        process.env.XDG_DATA_HOME = customXdgB
        const dirB = resolveSideCallLedgerDir()
        const fileB = resolveSideCallLedgerPath()
        const backupB = path.join(dirB, `${SIDE_CALL_LEDGER_FILE}.1`)

        const firstEntry = appendSideCallLedger({
            at: 2000,
            completedAt: 2055,
            sessionID: "ses_rot",
            agent: "main",
            title: "Custom helper call",
            providerID: "openai",
            modelID: "openai/gpt-4.1-mini#high",
            cost: Number.NaN,
            inputTokens: 120,
            outputTokens: 30,
            estimated: false,
        })
        assert.ok(firstEntry)
        assert.equal(firstEntry.purpose, "side")
        assert.equal(firstEntry.label, "Custom helper call")
        assert.equal(firstEntry.modelID, "gpt-4.1-mini")
        assert.equal("cost" in firstEntry, false)

        const dirMode = fs.statSync(dirB).mode & 0o777
        const fileMode = fs.statSync(fileB).mode & 0o777
        assert.equal(dirMode, 0o700)
        assert.equal(fileMode, 0o600)

        const probeDir = path.join(testRoot, "probe")
        appendSideCallLedger(
            {
                at: 3000,
                completedAt: 3010,
                sessionID: "ses_boundary",
                agent: "main",
                title: "Boundary probe",
                providerID: "github-copilot",
                modelID: "gpt-6-luna",
                inputTokens: 100,
                outputTokens: 25,
                estimated: false,
            },
            probeDir,
        )
        const probeBytes = fs.statSync(path.join(probeDir, SIDE_CALL_LEDGER_FILE)).size

        const nextSeqSample = fs
            .readFileSync(path.join(probeDir, SIDE_CALL_LEDGER_FILE), "utf8")
            .replace(/_(\d+)"/, (_, n) => `_${Number(n) + 1}"`)
        const exactNextLineBytes = Buffer.byteLength(nextSeqSample, "utf8")
        assert.equal(exactNextLineBytes >= probeBytes, true)

        const prefillBytes = SIDE_CALL_LEDGER_MAX_BYTES - exactNextLineBytes
        fs.writeFileSync(fileB, Buffer.alloc(prefillBytes, 0x61), { mode: 0o600 })

        appendSideCallLedger({
            at: 3000,
            completedAt: 3010,
            sessionID: "ses_boundary",
            agent: "main",
            title: "Boundary probe",
            providerID: "github-copilot",
            modelID: "gpt-6-luna",
            inputTokens: 100,
            outputTokens: 25,
            estimated: false,
        })
        assert.equal(fs.statSync(fileB).size, SIDE_CALL_LEDGER_MAX_BYTES)
        assert.equal(fs.existsSync(backupB), false)

        const postRotate = appendSideCallLedger({
            at: 4000,
            completedAt: 4020,
            sessionID: "ses_after_rotate",
            agent: "build",
            title: "DCP Delegated Compress (ephemeral)",
            providerID: "github-copilot",
            modelID: "gpt-6-luna",
            inputTokens: 500,
            outputTokens: 80,
            estimated: false,
        })
        assert.ok(postRotate)
        assert.equal(fs.existsSync(backupB), true)
        assert.equal(fs.statSync(backupB).size, SIDE_CALL_LEDGER_MAX_BYTES)
        const rotatedActiveEntries = readLedgerEntries(fileB)
        assert.equal(rotatedActiveEntries.length, 1)
        assert.equal(rotatedActiveEntries[0]!.sessionID, "ses_after_rotate")

        const blockingFile = path.join(testRoot, "not-a-directory")
        fs.writeFileSync(blockingFile, "blocker")
        process.env.XDG_DATA_HOME = blockingFile
        assert.doesNotThrow(() => {
            appendSideCallLedger({
                at: 5000,
                completedAt: 5005,
                sessionID: "ses_unwritable",
                inputTokens: 10,
                outputTokens: 5,
                estimated: true,
            })
        })
    })
})

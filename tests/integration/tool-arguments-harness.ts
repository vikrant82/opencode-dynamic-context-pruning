import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { randomBytes } from "node:crypto"
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises"
import { createServer } from "node:http"
import os from "node:os"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { setTimeout as delay } from "node:timers/promises"

type Json = any
export type Provider = "github-copilot" | "anthropic"
export type ComponentScenario =
    | "arguments-only"
    | "task-input-skip"
    | "task-output-skip"
    | "task-both-skip"
    | "all"
    | "all-task"
    | "explicit-task"
    | "prior-marks"
const project = fileURLToPath(new URL("../../", import.meta.url))
const temporary = "/var/folders/xs/vvl558_13v9f8drrrfthfz300000gp/T/opencode"
const binary = path.join(os.homedir(), ".opencode/bin/opencode")
const version = "1.18.35"
const removed = "[Output removed to save context - information superseded or no longer needed]"
const reasoning = "SYNTHETIC_REASONING"
const encrypted = "SYNTHETIC_ENCRYPTED_REASONING"
const signature = "SYNTHETIC_THINKING_SIGNATURE"

function environment(root: string): NodeJS.ProcessEnv {
    return {
        PATH: process.env.PATH,
        TMPDIR: temporary,
        HOME: path.join(root, "home"),
        XDG_CONFIG_HOME: path.join(root, "config"),
        XDG_DATA_HOME: path.join(root, "data"),
        XDG_CACHE_HOME: path.join(root, "cache"),
        XDG_STATE_HOME: path.join(root, "state"),
        OPENCODE_DB: path.join(root, "test.db"),
        OPENCODE_CONFIG: path.join(root, "config.json"),
        OPENCODE_TEST_MANAGED_CONFIG_DIR: path.join(root, "managed"),
        OPENCODE_DISABLE_DEFAULT_PLUGINS: "1",
        OPENCODE_DISABLE_MODELS_FETCH: "1",
        OPENCODE_DISABLE_AUTOUPDATE: "1",
        OPENCODE_DISABLE_PROJECT_CONFIG: "1",
        OPENCODE_DISABLE_EXTERNAL_SKILLS: "1",
        OPENCODE_DISABLE_CLAUDE_CODE_SKILLS: "1",
        OPENCODE_EXPERIMENTAL_DISABLE_FILEWATCHER: "1",
        OPENCODE_DISABLE_FFF: "1",
        OPENCODE_AUTH_CONTENT: JSON.stringify({
            ["github-copilot"]: { type: "api", key: "synthetic-offline-key" },
            anthropic: { type: "api", key: "synthetic-offline-key" },
        }),
        npm_config_userconfig: path.join(root, "user.npmrc"),
        npm_config_globalconfig: path.join(root, "global.npmrc"),
        npm_config_cache: path.join(root, "cache/npm"),
        npm_config_registry: "https://registry.npmjs.org",
        npm_config_ignore_scripts: "true",
        npm_config_offline: "true",
    }
}

async function execute(command: string, args: string[], root: string, timeout = 25000) {
    const child = spawn(command, args, {
        cwd: root,
        env: environment(root),
        stdio: ["pipe", "pipe", "pipe"],
    })
    child.stdin.end()
    let stdout = ""
    child.stdout.on("data", (chunk) => {
        stdout += chunk
        if (stdout.length > 1048576) child.kill("SIGKILL")
    })
    child.stderr.on("data", () => {})
    const timer = setTimeout(() => child.kill("SIGKILL"), timeout)
    try {
        const code = await new Promise((resolve, reject) => {
            child.once("close", resolve)
            child.once("error", () => reject(new Error("isolated process unavailable")))
        })
        assert.equal(code, 0, "isolated process completed within its deadline")
        return stdout
    } finally {
        clearTimeout(timer)
    }
}

function responses(
    model: string,
    tool?: { name: string; id: string; args: Json },
    withReasoning = false,
) {
    const events: Json[] = [
        { type: "response.created", response: { id: "resp_synthetic", created_at: 1, model } },
    ]
    let index = 0
    if (withReasoning) {
        events.push(
            {
                type: "response.output_item.added",
                output_index: index,
                item: {
                    type: "reasoning",
                    id: "rs_synthetic",
                    summary: [],
                    encrypted_content: encrypted,
                },
            },
            {
                type: "response.reasoning_summary_part.added",
                item_id: "rs_synthetic",
                output_index: index,
                summary_index: 0,
                part: { type: "summary_text", text: "" },
            },
            {
                type: "response.reasoning_summary_text.delta",
                item_id: "rs_synthetic",
                output_index: index,
                summary_index: 0,
                delta: reasoning,
            },
            {
                type: "response.output_item.done",
                output_index: index++,
                item: {
                    type: "reasoning",
                    id: "rs_synthetic",
                    summary: [{ type: "summary_text", text: reasoning }],
                    encrypted_content: encrypted,
                },
            },
        )
    }
    if (tool) {
        const item = {
            type: "function_call",
            id: `fc_${tool.id}`,
            call_id: tool.id,
            name: tool.name,
            arguments: JSON.stringify(tool.args),
        }
        events.push(
            {
                type: "response.output_item.added",
                output_index: index,
                item: { ...item, arguments: "" },
            },
            {
                type: "response.function_call_arguments.delta",
                output_index: index,
                item_id: item.id,
                delta: item.arguments,
            },
            { type: "response.output_item.done", output_index: index, item },
        )
    } else {
        events.push(
            {
                type: "response.output_item.added",
                output_index: index,
                item: { type: "message", id: "msg_synthetic", role: "assistant", content: [] },
            },
            {
                type: "response.output_text.delta",
                output_index: index,
                content_index: 0,
                item_id: "msg_synthetic",
                delta: "OFFLINE_DONE",
            },
            {
                type: "response.output_item.done",
                output_index: index,
                item: { type: "message", id: "msg_synthetic", role: "assistant", content: [] },
            },
        )
    }
    events.push({
        type: "response.completed",
        response: {
            id: "resp_synthetic",
            status: "completed",
            usage: { input_tokens: 10, output_tokens: 5 },
        },
    })
    return events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("")
}

function anthropic(
    model: string,
    tool?: { name: string; id: string; args: Json },
    withReasoning = false,
) {
    const events: Json[] = [
        {
            type: "message_start",
            message: {
                id: "msg_synthetic",
                type: "message",
                role: "assistant",
                model,
                content: [],
                stop_reason: null,
                stop_sequence: null,
                usage: { input_tokens: 10, output_tokens: 0 },
            },
        },
    ]
    let index = 0
    if (withReasoning) {
        events.push(
            {
                type: "content_block_start",
                index,
                content_block: { type: "thinking", thinking: "", signature: "" },
            },
            {
                type: "content_block_delta",
                index,
                delta: { type: "thinking_delta", thinking: reasoning },
            },
            { type: "content_block_delta", index, delta: { type: "signature_delta", signature } },
            { type: "content_block_stop", index: index++ },
        )
    }
    if (tool) {
        events.push(
            {
                type: "content_block_start",
                index,
                content_block: { type: "tool_use", id: tool.id, name: tool.name, input: {} },
            },
            {
                type: "content_block_delta",
                index,
                delta: { type: "input_json_delta", partial_json: JSON.stringify(tool.args) },
            },
            { type: "content_block_stop", index },
        )
    } else {
        events.push(
            { type: "content_block_start", index, content_block: { type: "text", text: "" } },
            {
                type: "content_block_delta",
                index,
                delta: { type: "text_delta", text: "OFFLINE_DONE" },
            },
            { type: "content_block_stop", index },
        )
    }
    events.push(
        {
            type: "message_delta",
            delta: { stop_reason: tool ? "tool_use" : "end_turn", stop_sequence: null },
            usage: { output_tokens: 5 },
        },
        { type: "message_stop" },
    )
    return events
        .map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
        .join("")
}

/** Real installed host and built plugin; only the external model HTTP service is fake.
 * Owns fresh state, kills bounded children, and returns no source payloads or identifiers.
 * Throws sanitized failures instead of falling back to another provider or converter.
 */
export async function exerciseToolArguments(
    provider: Provider,
    scenario?: ComponentScenario,
    options: {
        commandFault?: "invalid-model" | "invalid-later-model" | "invalid-noop-option"
    } = {},
) {
    assert.equal((await stat(temporary)).isDirectory(), true)
    const root = await realpath(await mkdtemp(path.join(temporary, "dcp-tool-arguments-")))
    await chmod(root, 0o700)
    let host: ReturnType<typeof spawn> | undefined
    let hostTimer: ReturnType<typeof setTimeout> | undefined
    let backend: ReturnType<typeof createServer> | undefined
    try {
        for (const dir of [
            "home",
            "config",
            "data",
            "cache",
            "state",
            "work",
            "managed",
            "config/opencode",
        ])
            await mkdir(path.join(root, dir), { mode: 0o700 })
        for (const name of ["user.npmrc", "global.npmrc"])
            await writeFile(path.join(root, name), "", { mode: 0o600 })
        assert.equal(
            (await execute(binary, ["--version"], root)).trim(),
            version,
            "approved installed runtime",
        )
        // Materialize the host's pinned public dependency before it can auto-install.
        const deps = path.join(root, "config/opencode")
        await writeFile(
            path.join(deps, "package.json"),
            JSON.stringify({ private: true, dependencies: { "@opencode-ai/plugin": version } }),
        )
        const npm = path.resolve(
            path.dirname(process.execPath),
            "../lib/node_modules/npm/bin/npm-cli.js",
        )
        await execute(
            process.execPath,
            [
                npm,
                "install",
                "--prefix",
                deps,
                "--ignore-scripts",
                "--no-audit",
                "--no-fund",
                "--offline",
                "--cache",
                path.join(os.homedir(), ".npm"),
                "--logs-max=0",
                "--registry=https://registry.npmjs.org",
            ],
            root,
            60000,
        )
        assert.equal(
            JSON.parse(
                await readFile(
                    path.join(deps, "node_modules/@opencode-ai/plugin/package.json"),
                    "utf8",
                ),
            ).version,
            version,
        )
        const fixture = path.join(root, "work/fixture.txt")
        await writeFile(fixture, "SYNTHETIC_READ_RESULT\n", { mode: 0o600 })
        const original = { filePath: fixture, offset: 1, limit: 50 }
        const targetID = "call_synthetic_read"
        const taskID = "call_synthetic_task"
        const taskInput = {
            prompt: "SYNTHETIC_TASK_BRIEF",
            description: "synthetic worker",
            subagent_type: "explore",
            nested: { enabled: true, attempts: 2 },
        }
        const taskOutput = "<task_result>SYNTHETIC_TASK_FINDING</task_result>"
        let readOutput: string | undefined
        const controls = [
            {
                id: "call_synthetic_protected",
                name: "write",
                input: { filePath: fixture, content: "NOT_EXECUTED", nested: { flag: true } },
            },
            { id: "call_synthetic_unselected", name: "grep", input: { pattern: "SYNTHETIC" } },
            { id: "call_synthetic_running", name: "read", input: { filePath: fixture, offset: 2 } },
        ]
        const records: Json[] = []
        let responseTool: { name: string; id: string; args: Json } | undefined = {
            name: "read",
            id: targetID,
            args: original,
        }
        let first = true
        let backendFailure = false
        let backendCategory = ""
        const model = provider === "github-copilot" ? "gpt-5" : "claude-sonnet-4-20250514"
        backend = createServer(async (request, response) => {
            try {
                let raw = ""
                for await (const chunk of request) {
                    raw += chunk
                    if (raw.length > 1048576) throw new Error("request too large")
                }
                const body = JSON.parse(raw)
                backendCategory =
                    body.model !== model
                        ? "model-mismatch"
                        : request.url !==
                            (provider === "github-copilot" ? "/responses" : "/v1/messages")
                          ? `route-${["/responses", "/chat/completions", "/v1/responses", "/v1/messages"].includes(request.url ?? "") ? request.url : "other"}`
                          : "projection"
                assert.equal(body.model, model)
                assert.equal(
                    request.url,
                    provider === "github-copilot" ? "/responses" : "/v1/messages",
                )
                assert.equal(records.length < 16, true, "bounded external requests")
                const items =
                    provider === "github-copilot"
                        ? body.input
                        : body.messages.flatMap((m: Json) =>
                              Array.isArray(m.content) ? m.content : [],
                          )
                const calls = items
                    .filter(
                        (i: Json) =>
                            i.type ===
                            (provider === "github-copilot" ? "function_call" : "tool_use"),
                    )
                    .map((i: Json) => ({
                        id: i.call_id ?? i.id,
                        name: i.name,
                        input: provider === "github-copilot" ? JSON.parse(i.arguments) : i.input,
                    }))
                const results = items
                    .filter(
                        (i: Json) =>
                            i.type ===
                            (provider === "github-copilot"
                                ? "function_call_output"
                                : "tool_result"),
                    )
                    .map((i: Json) => ({
                        id: i.call_id ?? i.tool_use_id,
                        output:
                            typeof (i.output ?? i.content) === "string"
                                ? (i.output ?? i.content)
                                : (i.content ?? []).map((c: Json) => c.text ?? "").join(""),
                    }))
                const call = calls.find((c: Json) => c.id === targetID)
                const result = results.find((r: Json) => r.id === targetID)
                const cleanOutput = (output: string | undefined) =>
                    // Compare payloads exactly, excluding only the existing
                    // outbound-only DCP message-reference annotation.
                    output?.replace(
                        /\n(?:<dcp-message-id(?: priority="[^"]*")?>)?m\d{4}<\/dcp-message-id>$/,
                        "",
                    )
                const taskCall = calls.find((c: Json) => c.id === taskID)
                const taskResult = results.find((r: Json) => r.id === taskID)
                records.push({
                    paired: Boolean(
                        call &&
                        result &&
                        call.name === "read" &&
                        calls.filter((c: Json) => c.id === targetID).length === 1 &&
                        results.filter((r: Json) => r.id === targetID).length === 1,
                    ),
                    originalInput: Boolean(
                        call && JSON.stringify(call.input) === JSON.stringify(original),
                    ),
                    emptyInput: Boolean(call && JSON.stringify(call.input) === "{}"),
                    originalResult: Boolean(result?.output.includes("SYNTHETIC_READ_RESULT")),
                    exactOriginalResult:
                        readOutput !== undefined && cleanOutput(result?.output) === readOutput,
                    removedResult:
                        result?.output.replace(
                            /\n<dcp-message-id>m\d{4}<\/dcp-message-id>$/,
                            "",
                        ) === removed,
                    controls: controls.map((control) =>
                        calls.some(
                            (c: Json) =>
                                c.id === control.id &&
                                c.name === control.name &&
                                JSON.stringify(c.input) === JSON.stringify(control.input),
                        ),
                    ),
                    controlResults: controls
                        .slice(0, 2)
                        .map(
                            (control) =>
                                results.filter((r: Json) => r.id === control.id).length === 1 &&
                                cleanOutput(
                                    results.find((r: Json) => r.id === control.id)?.output,
                                ) === "SYNTHETIC_CONTROL_RESULT",
                        ),
                    task: {
                        paired: Boolean(
                            taskCall &&
                            taskResult &&
                            taskCall.name === "task" &&
                            calls.filter((c: Json) => c.id === taskID).length === 1 &&
                            results.filter((r: Json) => r.id === taskID).length === 1,
                        ),
                        originalInput: Boolean(
                            taskCall &&
                            JSON.stringify(taskCall.input) === JSON.stringify(taskInput),
                        ),
                        emptyInput: Boolean(taskCall && JSON.stringify(taskCall.input) === "{}"),
                        originalResult: cleanOutput(taskResult?.output) === taskOutput,
                        removedResult: cleanOutput(taskResult?.output) === removed,
                    },
                    // The bundled Copilot converter replays stateful reasoning
                    // by its original item reference, not by ciphertext content.
                    reasoning: items.some((i: Json) =>
                        provider === "github-copilot"
                            ? i.type === "item_reference" && i.id === "rs_synthetic"
                            : i.type === "thinking" &&
                              i.signature === signature &&
                              i.thinking === reasoning,
                    ),
                    storeFalse: body.store === false,
                    reasoningPresent: items.some((i: Json) => i.type === "reasoning"),
                    reasoningReference: items.some(
                        (i: Json) => i.type === "item_reference" && i.id === "rs_synthetic",
                    ),
                })
                const tool = responseTool
                responseTool = undefined
                // New scenarios warm the real cache before selection. Put their
                // reasoning in that latest user turn so conservative `all`
                // exercises task exclusions without selecting old reasoning.
                const withReasoning = scenario ? records.length === 3 : first
                response
                    .writeHead(200, { "content-type": "text/event-stream" })
                    .end(
                        provider === "github-copilot"
                            ? responses(model, tool, withReasoning)
                            : anthropic(model, tool, withReasoning),
                    )
                first = false
            } catch {
                backendFailure = true
                response.writeHead(400).end()
            }
        })
        await new Promise<void>((resolve) => backend!.listen(0, "127.0.0.1", resolve))
        const address = backend.address()
        assert.equal(typeof address, "object")
        const endpoint = `http://127.0.0.1:${(address as { port: number }).port}`
        const entry = path.join(root, "dcp-plugin.mjs")
        await writeFile(
            entry,
            `export { default } from ${JSON.stringify(pathToFileURL(path.join(project, "dist/index.js")).href)};\n`,
            { mode: 0o600 },
        )
        await writeFile(
            path.join(deps, "dcp.json"),
            JSON.stringify({
                autoUpdate: false,
                pruneNotification: "off",
                turnProtection: { enabled: false },
                prune: { enabled: true, permission: "ask", nudge: { enabled: false } },
                manualMode: { enabled: true, automaticStrategies: false },
                strategies: {
                    deduplication: { enabled: false },
                    purgeErrors: { enabled: false },
                    staleTools: { enabled: false },
                },
            }),
        )
        await writeFile(
            path.join(root, "config.json"),
            JSON.stringify({
                plugin: [pathToFileURL(entry).href],
                enabled_providers: [provider],
                model: `${provider}/${model}`,
                small_model: `${provider}/${model}`,
                autoupdate: false,
                share: "disabled",
                snapshot: false,
                lsp: false,
                formatter: false,
                permission: {
                    "*": "deny",
                    read: { "*": "deny", [path.relative("/", fixture)]: "allow" },
                    dcp_prune: "ask",
                    compress: "ask",
                },
                agent: { build: { steps: 4 } },
                provider: {
                    [provider]: {
                        npm:
                            provider === "github-copilot"
                                ? "@ai-sdk/github-copilot"
                                : "@ai-sdk/anthropic",
                        options: {
                            apiKey: "synthetic-offline-key",
                            baseURL: provider === "anthropic" ? `${endpoint}/v1` : endpoint,
                        },
                        models: {
                            [model]: {
                                reasoning: true,
                                interleaved: true,
                                limit: { context: 100000, output: 1000 },
                                options:
                                    provider === "github-copilot"
                                        ? { store: true, reasoningEffort: "high" }
                                        : { thinking: { type: "enabled", budgetTokens: 1024 } },
                            },
                        },
                    },
                },
            }),
        )
        host = spawn(
            binary,
            [
                "serve",
                "--hostname",
                "127.0.0.1",
                "--port",
                "0",
                "--print-logs",
                "--log-level",
                "ERROR",
            ],
            {
                cwd: path.join(root, "work"),
                env: environment(root),
                stdio: ["pipe", "pipe", "pipe"],
            },
        )
        host.stdin!.end()
        hostTimer = setTimeout(() => host?.kill("SIGKILL"), 30000)
        let output = ""
        let hostErrors = ""
        const commandReceipts: Json[] = []
        const hostURL = await new Promise<string>((resolve, reject) => {
            host!.stdout!.on("data", (chunk) => {
                output += chunk
                const match = output.match(/http:\/\/127\.0\.0\.1:\d+/)
                if (match) resolve(match[0])
            })
            host!.stderr!.on("data", (chunk) => {
                hostErrors = (hostErrors + chunk).slice(-65536)
            })
            host!.once("error", () => reject(new Error("isolated host unavailable")))
            host!.once("close", () => reject(new Error("isolated host exited before listening")))
        })
        const api = async (route: string, method = "GET", body?: Json, handled?: string) => {
            const errorsBefore = hostErrors.length
            const response = await fetch(hostURL + route, {
                method,
                headers: {
                    "content-type": "application/json",
                    "x-opencode-directory": path.join(root, "work"),
                },
                ...(body === undefined ? {} : { body: JSON.stringify(body) }),
                signal: AbortSignal.timeout(20000),
            })
            const text = await response.text()
            if (handled) {
                assert.equal(response.status, 500, "DCP command terminates before inference")
                // The host masks exceptions on this route; 500 alone is not a
                // receipt. Return only evidence from this request, never an old
                // sentinel already present in the captured host log.
                return {
                    expectedSentinel:
                        text.includes(handled) || hostErrors.slice(errorsBefore).includes(handled),
                    modelFailure:
                        text.includes("ModelNotFound") ||
                        hostErrors.slice(errorsBefore).includes("ModelNotFound"),
                }
            }
            if (!response.ok) {
                const schemaFields = [
                    "metadata",
                    "title",
                    "input",
                    "time",
                    "type",
                    "partID",
                    "raw",
                    "callID",
                ].filter((field) => text.includes(field))
                throw new Error(
                    `public host API ${method} ${route.split("/")[1]} status ${response.status}; schema fields ${schemaFields.join(",")}`,
                )
            }
            return text ? JSON.parse(text) : undefined
        }
        const session = await api("/session", "POST", { title: "synthetic-offline-tool-arguments" })
        const providers = await api("/provider")
        const runtimeModel = providers.all.find((p: Json) => p.id === provider)?.models[model]
        assert.equal(
            runtimeModel?.api.npm,
            provider === "github-copilot" ? "@ai-sdk/github-copilot" : "@ai-sdk/anthropic",
            "real bundled adapter identity",
        )
        const commands = await api("/command")
        if (!commands.some((command: Json) => command.name === "dcp")) {
            const categories = [
                "failed to load",
                "Cannot find",
                "resolve",
                "Plugin",
                "tokenizer",
                "config",
                "SyntaxError",
                "TypeError",
            ].filter((word) => hostErrors.includes(word))
            throw new Error(`built plugin command unavailable; categories ${categories.join(",")}`)
        }
        assert.match(session.id, /^ses_[a-zA-Z0-9]+$/)
        const prompt = async () => {
            const result = await api(`/session/${session.id}/message`, "POST", {
                model: { providerID: provider, modelID: model },
                parts: [{ type: "text", text: "Synthetic offline task" }],
            })
            assert.equal(result.info.providerID, provider)
            assert.equal(result.info.modelID, model)
            if (result.info.error) {
                const error = result.info.error
                const categories = [
                    "parse",
                    "reasoning",
                    "tool",
                    "permission",
                    "schema",
                    "index",
                    "undefined",
                ].filter((word) => JSON.stringify(error).toLowerCase().includes(word))
                throw new Error(
                    `host failure ${error.name}; categories ${categories.join(",")}; requests ${records.length}; backend failure ${backendFailure}; ${backendCategory}`,
                )
            }
            assert.equal(result.info.finish, "stop", "bounded normal completion")
            assert.equal(result.info.error, undefined, "host/provider conversion succeeded")
        }
        const command = async (
            args: string,
            sentinel = "__DCP_PRUNE_HANDLED__",
            expectNoOp = false,
        ) => {
            const count = records.length
            const beforeSource = await source()
            const before = new Set(beforeSource.map((part: Json) => part.id))
            const receipt = await api(
                `/session/${session.id}/command`,
                "POST",
                {
                    command: "dcp",
                    arguments:
                        options.commandFault === "invalid-noop-option"
                            ? `${args} --synthetic-invalid-option`
                            : args,
                    model:
                        options.commandFault === "invalid-model" ||
                        (options.commandFault === "invalid-later-model" &&
                            commandReceipts.length === 1)
                            ? "synthetic-missing-provider/synthetic-missing-model"
                            : `${provider}/${model}`,
                },
                sentinel,
            )
            assert.equal(records.length, count, "slash command performs no inference")
            const afterSource = await source()
            const historyPayloads = (parts: Json[]) =>
                parts.filter((part: Json) => part.type === "tool" || part.type === "reasoning")
            assert.equal(
                JSON.stringify(historyPayloads(afterSource)) ===
                    JSON.stringify(historyPayloads(beforeSource)),
                true,
                "slash command leaves saved tool and reasoning parts untouched",
            )
            const notices = afterSource.filter(
                (part: Json) =>
                    !before.has(part.id) && part.type === "text" && part.ignored === true,
            )
            const noOpNotification = notices.some(
                (part: Json) =>
                    part.text.startsWith(
                        "Nothing to prune: no eligible tools or reasoning parts.",
                    ) || part.text === "Nothing to prune: no meaningful new components.",
            )
            assert.equal(
                receipt.expectedSentinel,
                true,
                "DCP command lacks fresh handled completion",
            )
            assert.equal(
                notices.length > 0,
                true,
                "DCP command lacks fresh notification completion",
            )
            if (expectNoOp) {
                assert.equal(
                    noOpNotification,
                    true,
                    "DCP command lacks fresh successful no-op completion",
                )
            }
            commandReceipts.push({
                ...receipt,
                notifications: notices.length,
                noOpNotification,
                noOpExpected: expectNoOp,
            })
        }
        const source = async () => {
            const raw = await execute(
                "/usr/bin/sqlite3",
                [
                    "-readonly",
                    "-json",
                    path.join(root, "test.db"),
                    `SELECT id,message_id,session_id,data FROM part WHERE session_id='${session.id}' ORDER BY id`,
                ],
                root,
                5000,
            )
            return JSON.parse(raw || "[]").map((row: Json) => ({
                ...JSON.parse(row.data),
                id: row.id,
                messageID: row.message_id,
                sessionID: row.session_id,
            }))
        }
        await prompt()
        assert.equal(records.length, 2, "one real read followed by a final response")
        const initialSource = await source()
        const target = initialSource.find((p: Json) => p.type === "tool" && p.callID === targetID)
        assert.equal(target?.state.status, "completed", "real host read completed")
        assert.equal(JSON.stringify(target.state.input) === JSON.stringify(original), true)
        readOutput = target.state.output
        const originalSource = JSON.stringify(target)
        let reasoningSource = initialSource.filter((p: Json) => p.type === "reasoning")
        for (const control of controls) {
            const id = `prt_${randomBytes(12).toString("hex")}`
            const running = control.id === "call_synthetic_running"
            await api(`/session/${session.id}/message/${target.messageID}/part/${id}`, "PATCH", {
                id,
                sessionID: session.id,
                messageID: target.messageID,
                type: "tool",
                callID: control.id,
                tool: control.name,
                state: {
                    status: running ? "running" : "completed",
                    input: control.input,
                    time: running ? { start: 1 } : { start: 1, end: 2 },
                    ...(running
                        ? {}
                        : {
                              output: "SYNTHETIC_CONTROL_RESULT",
                              title: "synthetic control",
                              metadata: {},
                          }),
                },
            })
        }
        if (scenario) {
            // Seed only a completed parent task at the public history seam. No
            // task is emitted by the fake model, no worker runs, and no child
            // session is referenced or fetched by the real result injector.
            const id = `prt_${randomBytes(12).toString("hex")}`
            await api(`/session/${session.id}/message/${target.messageID}/part/${id}`, "PATCH", {
                id,
                sessionID: session.id,
                messageID: target.messageID,
                type: "tool",
                callID: taskID,
                tool: "task",
                state: {
                    status: "completed",
                    input: taskInput,
                    output: taskOutput,
                    title: "synthetic worker",
                    metadata: {},
                    time: { start: 1, end: 2 },
                },
            })
        }
        // Age is measured in completed host LLM steps, not wall time. A fresh
        // normal prompt advances the real transform/cache beyond the read step.
        await prompt()
        if (scenario) reasoningSource = (await source()).filter((p: Json) => p.type === "reasoning")
        assert.equal(reasoningSource.length, 1)
        assert.equal(
            JSON.stringify(reasoningSource).includes(
                provider === "github-copilot" ? encrypted : signature,
            ),
            true,
            "nonempty original provider metadata",
        )
        const selector = "--older-than 1 --top-1"
        const ledgerState = async (allowMissing = false) => {
            try {
                return JSON.parse(
                    await readFile(
                        path.join(root, `data/opencode/storage/plugin/dcp/${session.id}.json`),
                        "utf8",
                    ),
                )
            } catch (error) {
                if (allowMissing && (error as NodeJS.ErrnoException).code === "ENOENT") return
                const categories = [
                    "__DCP_PRUNE_HANDLED__",
                    "TypeError",
                    "NotFound",
                    "ensureInitialized",
                    "messages",
                    "saveSessionState",
                    "Cannot",
                    "is not a function",
                    "undefined",
                    "compress",
                    "filterMessages",
                    "syncToolCache",
                    "checkSession",
                ].filter((word) => hostErrors.includes(word))
                throw new Error(`command ledger unavailable; categories ${categories.join(",")}`)
            }
        }
        if (scenario) {
            const baseline = await source()
            const fixtureIDs = new Set([targetID, taskID, ...controls.map((control) => control.id)])
            const fixtures = (parts: Json[]) =>
                parts.filter((part: Json) => part.type === "tool" && fixtureIDs.has(part.callID))
            const originalFixtures = JSON.stringify(fixtures(baseline))
            const args: Record<ComponentScenario, string> = {
                "arguments-only":
                    "--older-than 1 --tools read,task --tool-arguments --skip-tool-outputs",
                "task-input-skip":
                    "--older-than 1 --tools read,task --tool-arguments --skip-subagents-inputs",
                "task-output-skip":
                    "--older-than 1 --tools read,task --tool-arguments --skip-subagents-outputs",
                "task-both-skip":
                    "--older-than 1 --tools read,task --tool-arguments --skip-subagents",
                all: "all --tool-arguments --tools read,task",
                "all-task": "all --tool-arguments --tools task",
                "explicit-task": "--older-than 1 --tools task --tool-arguments",
                "prior-marks":
                    "--older-than 1 --tools read,task --tool-arguments --skip-tool-outputs",
            }
            if (scenario === "prior-marks") {
                await command("prune --older-than 1 --tools read")
                await prompt()
            }
            await command(
                `prune ${args[scenario]}`,
                "__DCP_PRUNE_HANDLED__",
                scenario === "all-task",
            )
            await prompt()
            const applied = records.at(-1)
            const appliedSource = await source()
            const committed = await ledgerState(scenario === "all-task")
            const markEvidence = (state: Json) => ({
                readDefault: Object.hasOwn(state?.prune.tools ?? {}, targetID),
                readArguments: Object.hasOwn(state?.prune.toolArguments ?? {}, targetID),
                taskDefault: Object.hasOwn(state?.prune.tools ?? {}, taskID),
                taskArguments: Object.hasOwn(state?.prune.toolArguments ?? {}, taskID),
                batches: state?.prune.batches.length ?? 0,
            })
            // Later skips suppress new work; they cannot restore old components
            // or gain batch ownership over a previously committed mark.
            const laterTools =
                scenario === "all-task" || scenario === "explicit-task" ? "task" : "read,task"
            await command(
                `prune --older-than 1 --tools ${laterTools} --tool-arguments --skip-tool-outputs --skip-subagents`,
                "__DCP_PRUNE_HANDLED__",
                true,
            )
            await prompt()
            const laterSkips = records.at(-1)
            const laterSkipsSource = await source()
            const afterSkips = await ledgerState(scenario === "all-task")
            if (scenario !== "all-task") {
                await command("unprune", "__DCP_UNPRUNE_HANDLED__")
                await prompt()
            }
            const undone = records.at(-1)
            const finalLedger = await ledgerState(scenario === "all-task")
            const finalSource = await source()
            const ledger = JSON.stringify(finalLedger ?? {})
            assert.equal(backendFailure, false, "only bounded expected loopback transport")
            return {
                version,
                provider,
                scenario,
                requests: records.length,
                commandReceipts,
                applied,
                laterSkips,
                undone,
                committed: markEvidence(committed),
                afterSkips: markEvidence(afterSkips),
                final: markEvidence(finalLedger),
                sourceUnchanged: JSON.stringify(fixtures(finalSource)) === originalFixtures,
                appliedSourceUnchanged:
                    JSON.stringify(fixtures(appliedSource)) === originalFixtures,
                laterSkipsSourceUnchanged:
                    JSON.stringify(fixtures(laterSkipsSource)) === originalFixtures,
                reasoningSourceUnchanged:
                    JSON.stringify(
                        finalSource.filter((part: Json) => part.type === "reasoning"),
                    ) === JSON.stringify(reasoningSource),
                appliedReasoningSourceUnchanged:
                    JSON.stringify(
                        appliedSource.filter((part: Json) => part.type === "reasoning"),
                    ) === JSON.stringify(reasoningSource),
                laterSkipsReasoningSourceUnchanged:
                    JSON.stringify(
                        laterSkipsSource.filter((part: Json) => part.type === "reasoning"),
                    ) === JSON.stringify(reasoningSource),
                completedReadCount: finalSource.filter(
                    (part: Json) =>
                        part.type === "tool" &&
                        part.tool === "read" &&
                        part.state.status === "completed",
                ).length,
                taskCount: finalSource.filter(
                    (part: Json) => part.type === "tool" && part.tool === "task",
                ).length,
                ledgerHasNoArguments:
                    !ledger.includes(fixture) &&
                    !ledger.includes("SYNTHETIC_TASK_BRIEF") &&
                    !ledger.includes("NOT_EXECUTED") &&
                    !ledger.includes("filePath"),
            }
        }
        await command(`prune ${selector}`)
        assert.equal(
            Object.hasOwn((await ledgerState()).prune.tools, targetID),
            true,
            "public command added the result mark",
        )
        assert.equal(
            Object.hasOwn((await ledgerState()).prune.toolArguments, targetID),
            false,
            "default command has no argument mark",
        )
        await prompt()
        const defaultRecord = records.at(-1)
        await command(`prune ${selector} --tool-arguments`)
        assert.equal(
            Object.hasOwn((await ledgerState()).prune.toolArguments, targetID),
            true,
            "public command added the argument upgrade",
        )
        await prompt()
        const upgradedRecord = records.at(-1)
        await command("unprune", "__DCP_UNPRUNE_HANDLED__")
        assert.equal(
            Object.hasOwn((await ledgerState()).prune.tools, targetID),
            true,
            "latest undo preserves the earlier result mark",
        )
        assert.equal(
            Object.hasOwn((await ledgerState()).prune.toolArguments, targetID),
            false,
            "latest undo removes only the argument mark",
        )
        await prompt()
        const undoneRecord = records.at(-1)
        // Agent tool uses native ask + the public permission reply, not a permissive
        // host rule (the production tool deliberately rejects host allow rules).
        responseTool = {
            name: "dcp_prune",
            id: "call_synthetic_prune",
            args: { args: `${selector} --tool-arguments` },
        }
        let settled = false
        const agentPrompt = prompt().finally(() => {
            settled = true
        })
        let approvals = 0
        while (!settled) {
            const pending = await api("/permission")
            for (const permission of pending) {
                assert.equal(
                    permission.sessionID === session.id && permission.permission === "dcp_prune",
                    true,
                    "only this synthetic prune can be approved",
                )
                await api(`/permission/${permission.id}/reply`, "POST", { reply: "once" })
                approvals++
            }
            await delay(15)
        }
        await agentPrompt
        const agentRecord = records.at(-1)
        const agentSource = await source()
        assert.equal(
            agentSource.some(
                (p: Json) =>
                    p.type === "tool" &&
                    p.callID === "call_synthetic_prune" &&
                    p.state.status === "completed",
            ),
            true,
            "actual agent prune committed",
        )
        await command("unprune", "__DCP_UNPRUNE_HANDLED__")
        await prompt()
        const agentUndoRecord = records.at(-1)
        const finalSource = await source()
        const stored = finalSource.find((p: Json) => p.type === "tool" && p.callID === targetID)
        const ledger = await readFile(
            path.join(root, `data/opencode/storage/plugin/dcp/${session.id}.json`),
            "utf8",
        )
        assert.equal(backendFailure, false, "only bounded expected loopback transport")
        return {
            version,
            provider,
            requests: records.length,
            commandReceipts,
            approvals,
            copilotSource: {
                item: reasoningSource[0]?.metadata?.copilot?.itemId === "rs_synthetic",
                encrypted:
                    reasoningSource[0]?.metadata?.copilot?.reasoningEncryptedContent === encrypted,
            },
            initial: records[1],
            default: defaultRecord,
            upgraded: upgradedRecord,
            undone: undoneRecord,
            agent: agentRecord,
            agentUndo: agentUndoRecord,
            sourceUnchanged: JSON.stringify(stored) === originalSource,
            reasoningSourceUnchanged:
                JSON.stringify(finalSource.filter((p: Json) => p.type === "reasoning")) ===
                JSON.stringify(reasoningSource),
            historicalReadCount: finalSource.filter(
                (p: Json) => p.type === "tool" && p.callID === targetID,
            ).length,
            completedReadCount: finalSource.filter(
                (p: Json) =>
                    p.type === "tool" && p.tool === "read" && p.state.status === "completed",
            ).length,
            originalResultUnchanged: stored.state.output === target.state.output,
            ledgerHasNoArguments:
                !ledger.includes(fixture) &&
                !ledger.includes("NOT_EXECUTED") &&
                !ledger.includes("filePath"),
        }
    } finally {
        if (hostTimer) clearTimeout(hostTimer)
        if (host && host.exitCode === null) {
            host.kill("SIGKILL")
            await new Promise((resolve) => host!.once("close", resolve))
        }
        if (backend) {
            backend.closeAllConnections()
            await new Promise<void>((resolve) => backend!.close(() => resolve()))
        }
        await rm(root, { recursive: true, force: true })
    }
}

import { build } from "esbuild"
import { mkdirSync, rmSync, writeFileSync } from "node:fs"
import { builtinModules } from "node:module"
import path from "node:path"
import { fileURLToPath } from "node:url"

const __dirname = path.dirname(fileURLToPath(import.meta.url))
rmSync(path.join(__dirname, "dist"), { recursive: true, force: true })
mkdirSync(path.join(__dirname, "dist"), { recursive: true })

const alias = {
    "@opencode-ai/plugin/tui": path.resolve(__dirname, "src/compat/opencode-ai-plugin-tui.ts"),
    "@opencode-ai/plugin": path.resolve(__dirname, "src/compat/opencode-ai-plugin.ts"),
    "@opencode-ai/sdk/v2": path.resolve(__dirname, "src/compat/opencode-ai-sdk-v2.ts"),
}

const external = [
    "@opencode/plugin",
    "@opencode/plugin/tui",
    "@opencode/client",
    "@opencode/client/service",
    "@anthropic-ai/tokenizer",
    "zod",
]

await build({
    entryPoints: [
        path.join(__dirname, "src/server.ts"),
        path.join(__dirname, "src/tui.tsx"),
    ],
    outdir: path.join(__dirname, "dist"),
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node22",
    sourcemap: true,
    external,
    alias,
})

const guiExternal = [
    "effect",
    "@opencode/plugin/gui",
    "@opencode/plugin/gui/main",
    "@opencode/plugin/rpc",
    "@opencode/schema/rpc",
    "@opencode/client",
    "@opencode/client/effect",
    "solid-js",
    "solid-js/web",
    "solid-js/store",
    "@opencode/plugin/gui/file",
    "@opencode/plugin/gui/review",
    "@opencode/plugin/gui/browser",
    "@opencode/client/solid",
    "electron",
    ...builtinModules,
    ...builtinModules.map((mod) => `node:${mod}`),
]

await build({
    entryPoints: [path.join(__dirname, "src/gui.ts")],
    outfile: path.join(__dirname, "dist/gui-experimental.cjs"),
    bundle: true,
    platform: "node",
    format: "cjs",
    target: "node22",
    sourcemap: true,
    external: guiExternal,
})

writeFileSync(
    path.join(__dirname, "dist/server.d.ts"),
    `import type { Plugin } from "@opencode/plugin";\ndeclare const plugin: Plugin.Plugin;\nexport default plugin;\nexport * from "../src/server.js";\n`,
)

writeFileSync(
    path.join(__dirname, "dist/tui.d.ts"),
    `import type { Plugin } from "@opencode/plugin/tui";\ndeclare const plugin: Plugin.Definition;\nexport default plugin;\nexport * from "../src/tui.js";\n`,
)

console.log("Built dist/server.js, dist/tui.js, dist/gui-experimental.cjs")

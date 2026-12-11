import { existsSync, readFileSync } from "node:fs"
import { execFileSync } from "node:child_process"
import path from "node:path"
import process from "node:process"
import { fileURLToPath } from "node:url"

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)))

const requiredRepoFiles = [
    "dist/server.js",
    "dist/server.d.ts",
    "dist/tui.js",
    "dist/tui.d.ts",
    "dist/gui-experimental.cjs",
    "dcp.schema.json",
    "config/dcp.base.jsonc",
    "config/dcp.work.jsonc",
    "skills/dcp-pruning/SKILL.md",
    "README.md",
    "PROVENANCE.md",
    "PORT_ORIGIN.json",
    "LICENSE",
]

const requiredTarballFiles = [
    "package.json",
    ...requiredRepoFiles,
]

const forbiddenTarballPatterns = [
    /^node_modules\//,
    /^test\//,
    /^tests\//,
    /^scripts\//,
    /^docs\//,
    /^assets\//,
    /^notes\//,
    /^\.github\//,
    /^\.agents\//,
    /^\.serena\//,
    /^config-and-prompts\//,
    /^package-lock\.json$/,
    /^tsconfig\.json$/,
    /^dcp-summary-/,
]

function fail(message) {
    console.error(`package verification failed: ${message}`)
    process.exit(1)
}

function assertRepoFilesExist() {
    for (const relativePath of requiredRepoFiles) {
        if (!existsSync(path.join(root, relativePath))) {
            fail(`missing required file: ${relativePath}`)
        }
    }
}

function assertPackageJsonShape() {
    const pkg = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"))

    if (pkg.main !== "./dist/server.js") {
        fail(`package.json main must be ./dist/server.js, found ${pkg.main ?? "<missing>"}`)
    }

    if (pkg.exports?.["."]?.default !== "./dist/server.js") {
        fail("expected package.json exports['.'].default to be './dist/server.js'")
    }

    if (pkg.exports?.["./server"]?.default !== "./dist/server.js") {
        fail("expected package.json exports['./server'].default to be './dist/server.js'")
    }

    if (pkg.exports?.["./tui"]?.default !== "./dist/tui.js") {
        fail("expected package.json exports['./tui'].default to be './dist/tui.js'")
    }

    if (pkg.exports?.["./gui-experimental"] !== "./dist/gui-experimental.cjs") {
        fail("expected package.json exports['./gui-experimental'] to be './dist/gui-experimental.cjs'")
    }

    if (pkg["oc-plugin"]?.server !== "./dist/server.js") {
        fail("expected package.json oc-plugin.server to be './dist/server.js'")
    }

    if (pkg["oc-plugin"]?.tui !== "./dist/tui.js") {
        fail("expected package.json oc-plugin.tui to be './dist/tui.js'")
    }

    const files = Array.isArray(pkg.files) ? pkg.files : []
    for (const entry of [
        "dist",
        "dcp.schema.json",
        "config",
        "skills",
        "README.md",
        "PROVENANCE.md",
        "PORT_ORIGIN.json",
        "LICENSE",
    ]) {
        if (!files.includes(entry)) {
            fail(`package.json files must include ${entry}`)
        }
    }
}

function validatePackedFiles() {
    const output = execFileSync("npm", ["pack", "--dry-run", "--json"], {
        cwd: root,
        encoding: "utf8",
    })

    const [result] = JSON.parse(output)
    if (!result || !Array.isArray(result.files)) {
        fail("npm pack --dry-run --json did not return file metadata")
    }

    const packedPaths = result.files.map((file) => file.path)
    for (const required of requiredTarballFiles) {
        if (!packedPaths.includes(required)) {
            fail(`packed tarball is missing ${required}`)
        }
    }

    const forbidden = packedPaths.find((file) =>
        forbiddenTarballPatterns.some((pattern) => pattern.test(file)),
    )
    if (forbidden) {
        fail(`packed tarball contains forbidden path ${forbidden}`)
    }

    console.log(`package verification passed for ${result.name}@${result.version}`)
    console.log(`tarball entries: ${result.entryCount}`)
}

assertRepoFilesExist()
assertPackageJsonShape()
validatePackedFiles()

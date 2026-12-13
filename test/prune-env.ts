import { join } from "node:path"
import { tmpdir } from "node:os"
import { mkdirSync } from "node:fs"

// Isolate all test state/config/toast writes from live ~/.local/share and ~/.config.
const testDataHome = join(tmpdir(), `opencode-dcp-prune-tests-${process.pid}`)
const testConfigHome = join(tmpdir(), `opencode-dcp-prune-config-tests-${process.pid}`)
const testStateHome = join(tmpdir(), `opencode-dcp-prune-state-tests-${process.pid}`)

process.env.XDG_DATA_HOME = testDataHome
process.env.XDG_CONFIG_HOME = testConfigHome
process.env.XDG_STATE_HOME = testStateHome

mkdirSync(testDataHome, { recursive: true })
mkdirSync(testConfigHome, { recursive: true })
mkdirSync(testStateHome, { recursive: true })

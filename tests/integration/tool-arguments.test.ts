import assert from "node:assert/strict"
import test from "node:test"
import {
    exerciseToolArguments,
    type ComponentScenario,
    type Provider,
} from "./tool-arguments-harness"

// These component expectations come from the approved exclusion contract,
// independently of the plugin's resolver or estimator implementation.
const scenarios: {
    scenario: ComponentScenario
    behavior: string
    readArguments: boolean
    readDefault: boolean
    taskArguments: boolean
    taskDefault: boolean
    batches: number
    requests: number
}[] = [
    {
        scenario: "arguments-only",
        behavior: "arguments-only retains exact read and task results",
        readArguments: true,
        readDefault: false,
        taskArguments: true,
        taskDefault: false,
        batches: 1,
        requests: 6,
    },
    {
        scenario: "task-input-skip",
        behavior: "task input exclusion keeps the worker brief while removing its finding",
        readArguments: true,
        readDefault: true,
        taskArguments: false,
        taskDefault: true,
        batches: 1,
        requests: 6,
    },
    {
        scenario: "task-output-skip",
        behavior: "task output exclusion keeps the finding while removing the worker brief",
        readArguments: true,
        readDefault: true,
        taskArguments: true,
        taskDefault: false,
        batches: 1,
        requests: 6,
    },
    {
        scenario: "task-both-skip",
        behavior: "combined task exclusion preserves both worker components",
        readArguments: true,
        readDefault: true,
        taskArguments: false,
        taskDefault: false,
        batches: 1,
        requests: 6,
    },
    {
        scenario: "all",
        behavior: "all preserves both task components while pruning eligible ordinary components",
        readArguments: true,
        readDefault: true,
        taskArguments: false,
        taskDefault: false,
        batches: 1,
        requests: 6,
    },
    {
        scenario: "all-task",
        behavior: "all with an explicit task glob cannot override task preservation",
        readArguments: false,
        readDefault: false,
        taskArguments: false,
        taskDefault: false,
        batches: 0,
        requests: 5,
    },
    {
        scenario: "explicit-task",
        behavior: "non-all explicit task selection deliberately removes both worker components",
        readArguments: false,
        readDefault: false,
        taskArguments: true,
        taskDefault: true,
        batches: 1,
        requests: 6,
    },
    {
        scenario: "prior-marks",
        behavior: "later exclusions and latest argument undo preserve an earlier result removal",
        readArguments: true,
        readDefault: true,
        taskArguments: true,
        taskDefault: false,
        batches: 2,
        requests: 7,
    },
]

for (const provider of ["github-copilot", "anthropic"] satisfies Provider[]) {
    for (const commandFault of [
        "invalid-model",
        "invalid-later-model",
        "invalid-noop-option",
    ] as const) {
        test(
            `${provider}: unrelated command 500 cannot masquerade as a successful no-op (${commandFault})`,
            { timeout: 100000 },
            async () => {
                await assert.rejects(
                    exerciseToolArguments(provider, "all-task", { commandFault }),
                    /DCP command lacks fresh .*completion/,
                )
            },
        )
    }
    test(
        `${provider}: real outbound argument upgrade and latest undo preserve the earlier result prune and source history`,
        { timeout: 100000 },
        async () => {
            const evidence = await exerciseToolArguments(provider)
            assert.equal(evidence.version, "1.18.35")
            assert.equal(evidence.provider, provider)
            assert.equal(evidence.requests, 9)
            assert.equal(evidence.approvals, 1)
            assert.equal(evidence.initial.paired, true)
            assert.equal(evidence.initial.originalInput, true)
            assert.equal(evidence.initial.originalResult, true)
            for (const record of [evidence.default, evidence.undone, evidence.agentUndo]) {
                assert.equal(record.paired, true)
                assert.equal(record.originalInput, true)
                assert.equal(record.emptyInput, false)
                assert.equal(record.removedResult, true)
            }
            for (const record of [evidence.upgraded, evidence.agent]) {
                assert.equal(record.paired, true)
                assert.equal(record.emptyInput, true)
                assert.equal(record.originalInput, false)
                assert.equal(record.removedResult, true)
            }
            for (const record of [
                evidence.default,
                evidence.upgraded,
                evidence.undone,
                evidence.agent,
                evidence.agentUndo,
            ]) {
                assert.deepEqual(
                    record.controls,
                    [true, true, true],
                    "protected, unselected and running arguments are retained",
                )
                assert.equal(
                    record.reasoning,
                    true,
                    "original provider reasoning metadata is replayed unchanged",
                )
            }
            assert.equal(evidence.sourceUnchanged, true)
            assert.equal(evidence.originalResultUnchanged, true)
            assert.equal(evidence.reasoningSourceUnchanged, true)
            assert.equal(evidence.historicalReadCount, 1)
            assert.equal(evidence.completedReadCount, 1, "historical read was not re-executed")
            assert.equal(evidence.ledgerHasNoArguments, true)
        },
    )

    for (const expected of scenarios) {
        test(`${provider}: ${expected.behavior}`, { timeout: 100000 }, async () => {
            const evidence = await exerciseToolArguments(provider, expected.scenario)
            assert.equal(evidence.version, "1.18.35")
            assert.equal(evidence.provider, provider)
            assert.equal(evidence.scenario, expected.scenario)
            assert.equal(evidence.requests, expected.requests)
            assert.equal(
                evidence.commandReceipts.every(
                    (receipt: any) => receipt.expectedSentinel && receipt.notifications > 0,
                ),
                true,
                "each actual slash command has its own handled sentinel and fresh ignored notification",
            )
            assert.equal(
                evidence.commandReceipts.filter(
                    (receipt: any) => receipt.noOpExpected && receipt.noOpNotification,
                ).length,
                expected.scenario === "all-task" ? 2 : 1,
                "all-task and later exclusions have fresh successful no-op acknowledgements",
            )
            const expectedMarks = {
                readDefault: expected.readDefault,
                readArguments: expected.readArguments,
                taskDefault: expected.taskDefault,
                taskArguments: expected.taskArguments,
                batches: expected.batches,
            }
            assert.deepEqual(evidence.committed, expectedMarks)
            assert.deepEqual(
                evidence.afterSkips,
                expectedMarks,
                "later skips add no batch and restore no old mark",
            )
            for (const record of [evidence.applied, evidence.laterSkips]) {
                assert.equal(
                    record.paired,
                    true,
                    "original read name and unique call/result IDs remain paired",
                )
                assert.equal(record.emptyInput, expected.readArguments)
                assert.equal(record.originalInput, !expected.readArguments)
                assert.equal(record.removedResult, expected.readDefault)
                assert.equal(record.exactOriginalResult, !expected.readDefault)
                assert.equal(
                    record.task.paired,
                    true,
                    "original task name and unique call/result IDs remain paired",
                )
                assert.equal(record.task.emptyInput, expected.taskArguments)
                assert.equal(record.task.originalInput, !expected.taskArguments)
                assert.equal(record.task.removedResult, expected.taskDefault)
                assert.equal(record.task.originalResult, !expected.taskDefault)
            }
            for (const record of [evidence.applied, evidence.laterSkips, evidence.undone]) {
                assert.equal(record.paired, true)
                assert.equal(record.task.paired, true)
                assert.deepEqual(
                    record.controls,
                    [true, true, true],
                    "protected, unselected and running inputs remain intact",
                )
                assert.deepEqual(
                    record.controlResults,
                    [true, true],
                    "protected and unselected results remain intact",
                )
                assert.equal(
                    record.reasoning,
                    true,
                    "original provider reasoning metadata is replayed unchanged",
                )
            }
            assert.equal(evidence.undone.originalInput, true)
            assert.equal(evidence.undone.emptyInput, false)
            assert.equal(evidence.undone.task.originalInput, true)
            assert.equal(evidence.undone.task.emptyInput, false)
            assert.equal(evidence.undone.task.originalResult, true)
            assert.equal(evidence.undone.task.removedResult, false)
            const earlierResult = expected.scenario === "prior-marks"
            assert.equal(evidence.undone.removedResult, earlierResult)
            assert.equal(evidence.undone.exactOriginalResult, !earlierResult)
            assert.deepEqual(
                evidence.final,
                {
                    readDefault: earlierResult,
                    readArguments: false,
                    taskDefault: false,
                    taskArguments: false,
                    batches: earlierResult ? 1 : 0,
                },
                "latest undo owns only this scenario's newly added components",
            )
            assert.equal(
                evidence.sourceUnchanged,
                true,
                "saved inputs, outputs, status, IDs, times and metadata remain unchanged",
            )
            assert.equal(evidence.reasoningSourceUnchanged, true)
            assert.equal(evidence.appliedSourceUnchanged, true)
            assert.equal(evidence.laterSkipsSourceUnchanged, true)
            assert.equal(evidence.appliedReasoningSourceUnchanged, true)
            assert.equal(evidence.laterSkipsReasoningSourceUnchanged, true)
            assert.equal(evidence.completedReadCount, 1, "historical read is not re-executed")
            assert.equal(evidence.taskCount, 1, "the historical task fixture launches no worker")
            assert.equal(evidence.ledgerHasNoArguments, true)
        })
    }
}

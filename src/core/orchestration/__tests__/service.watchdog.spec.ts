import { afterEach, describe, expect, it, vi } from "vitest"
import { OrchestrationService } from "../service"
import type { OrchestrationPersistence } from "../persistence"
import type { OrchestrationSnapshot, StartOrchestrationInput } from "../types"

const settings = {
	schemaVersion: 1 as const,
	enabled: true,
	orchestratorModeSlug: "orchestrator",
	maxParallelWorkers: 1,
	maxDepth: 1,
	timeoutMs: 100,
	maxReworkAttempts: 1,
	contextPolicy: "balanced" as const,
	conflictPolicy: "patch" as const,
	reviewPolicy: "off" as const,
	requirePlanApproval: false,
	requireIntegrationApproval: false,
	allowWorkerCommands: false,
	allowWorkerMcp: false,
	persistTranscripts: false,
	maxRunTokens: 100,
	maxChildTokens: 100,
}

const input = (): StartOrchestrationInput => ({
	runId: "run",
	rootTaskId: "root",
	goal: "goal",
	settings,
	nodes: [
		{
			nodeId: "node",
			role: "code",
			mode: "code",
			title: "node",
			objective: "node",
			inputContract: {
				contractVersion: 1,
				runId: "run",
				nodeId: "node",
				goal: "goal",
				objective: "node",
				acceptanceCriteria: [],
				constraints: [],
				mode: "code",
				fileScopes: { include: [], exclude: [] },
				dependencySummaries: [],
				relevantFacts: [],
				allowedTools: [],
				outputRequirements: [],
				tokenBudget: 1,
				parentContextDigest: "digest",
			},
		},
	],
})

function memory() {
	let snapshot: OrchestrationSnapshot | undefined
	const persistence: OrchestrationPersistence = {
		load: async () => snapshot,
		save: async (next) => {
			snapshot = structuredClone(next)
		},
		scanRecoverable: async () => (snapshot ? [snapshot] : []),
	}
	return { persistence, get: () => snapshot! }
}

afterEach(() => vi.useRealTimers())

describe("OrchestrationService watchdog", () => {
	it("keeps the other run's handle and timeout when node IDs match", async () => {
		vi.useFakeTimers()
		const stopped: string[] = []
		const service = new OrchestrationService(
			{ ...memory().persistence, load: async () => undefined },
			{
				start: async ({ run }) => ({
					taskId: run.runId,
					cancel: async () => {
						stopped.push(run.runId)
					},
				}),
			},
		)
		for (const runId of ["a", "b"]) {
			await service.start({ ...input(), runId })
			await service.dispatch(runId)
		}
		await service.cancel("a", "root")
		expect(stopped).toEqual(["a"])
		expect(service.getWorkerHandle("b", "node")?.taskId).toBe("b")
		await vi.advanceTimersByTimeAsync(100)
		expect(stopped).toEqual(["a", "b"])
		expect((await service.getSnapshot("b")).nodes[0].error?.code).toBe("timeout")
	})

	it("counts active time across manual pauses", async () => {
		vi.useFakeTimers()
		const store = memory()
		const cancel = vi.fn(async () => undefined)
		const handle = { taskId: "task", cancel, pausedMs: 0 }
		const service = new OrchestrationService(store.persistence, { start: async () => handle })
		await service.start(input())
		await service.dispatch("run")
		handle.pausedMs = 100
		await vi.advanceTimersByTimeAsync(199)
		expect(cancel).not.toHaveBeenCalled()
		await vi.advanceTimersByTimeAsync(1)
		expect(cancel).toHaveBeenCalledWith("orchestration timeout")
	})

	it("fails a silent node after timeout and cancels its execution handle", async () => {
		vi.useFakeTimers()
		const store = memory()
		const cancel = vi.fn(async () => undefined)
		const service = new OrchestrationService(store.persistence, {
			start: async () => ({ taskId: "task", cancel }),
		})

		await service.start(input())
		await service.dispatch("run")
		await vi.advanceTimersByTimeAsync(100)

		expect(cancel).toHaveBeenCalledWith("orchestration timeout")
		expect(store.get().nodes[0].status).toBe("failed")
		expect(store.get().nodes[0].error).toMatchObject({ code: "timeout", recoverable: true })
		expect(store.get().run.activeNodeIds).toEqual([])
	})

	it("clears the watchdog when a child event arrives", async () => {
		vi.useFakeTimers()
		const store = memory()
		const cancel = vi.fn(async () => undefined)
		const service = new OrchestrationService(store.persistence, {
			start: async () => ({ taskId: "task", cancel }),
		})
		await service.start(input())
		await service.dispatch("run")
		await service.handleChildEvent({ runId: "run", nodeId: "node", idempotencyKey: "done", status: "failed" })
		await vi.advanceTimersByTimeAsync(100)

		expect(cancel).not.toHaveBeenCalled()
	})
})

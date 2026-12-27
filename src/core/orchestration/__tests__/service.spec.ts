import { describe, expect, it, vi } from "vitest"
import { OrchestrationService } from "../service"
import type { OrchestrationPersistence } from "../persistence"
import type { OrchestrationSnapshot, StartOrchestrationInput } from "../types"

const settings = {
	schemaVersion: 1 as const,
	enabled: true,
	orchestratorModeSlug: "orchestrator",
	maxParallelWorkers: 1,
	maxDepth: 1,
	timeoutMs: 1000,
	maxReworkAttempts: 1,
	contextPolicy: "balanced",
	conflictPolicy: "patch",
	reviewPolicy: "off",
	requirePlanApproval: false,
	requireIntegrationApproval: false,
	allowWorkerCommands: false,
	allowWorkerMcp: false,
	persistTranscripts: false,
	maxRunTokens: 20,
	maxChildTokens: 10,
} as const
const contract = (nodeId: string) => ({
	contractVersion: 1 as const,
	runId: "r",
	nodeId,
	goal: "g",
	objective: nodeId,
	acceptanceCriteria: [],
	constraints: [],
	mode: "code",
	fileScopes: { include: [], exclude: [] },
	dependencySummaries: [],
	relevantFacts: [],
	allowedTools: [],
	outputRequirements: [],
	tokenBudget: 10,
	parentContextDigest: "x",
})
const input = (): StartOrchestrationInput => ({
	runId: "r",
	rootTaskId: "root",
	goal: "g",
	settings,
	nodes: [
		{
			nodeId: "a",
			role: "code",
			mode: "code",
			title: "a",
			objective: "a",
			payload: { source: "test" },
			inputContract: contract("a"),
		},
		{
			nodeId: "b",
			role: "code",
			mode: "code",
			title: "b",
			objective: "b",
			dependsOn: ["a"],
			inputContract: contract("b"),
		},
	],
})

function memory(initial?: OrchestrationSnapshot) {
	let snapshot = initial
	const order: string[] = []
	const persistence: OrchestrationPersistence = {
		load: async () => snapshot,
		save: async (s, e) => {
			snapshot = structuredClone(s)
			if (e) order.push(`save:${e.sequence}`)
		},
		scanRecoverable: async () => (snapshot ? [snapshot] : []),
	}
	return { persistence, order, get: () => snapshot! }
}

describe("OrchestrationService", () => {
	it("includes node attempt limits and payload in the snapshot", async () => {
		const store = memory()
		const service = new OrchestrationService(store.persistence, {} as never)
		await service.start(input())
		const snapshot = store.get()
		expect(snapshot.nodes[0]).toMatchObject({ attempt: 0, maxAttempts: 2, payload: { source: "test" } })
		expect(snapshot.nodes[1]).toMatchObject({ attempt: 0, maxAttempts: 2 })
	})

	it("persists monotonic events before publishing and dispatches dependencies within capacity", async () => {
		const store = memory(),
			starts: string[] = [],
			published: number[] = []
		const service = new OrchestrationService(
			store.persistence,
			{
				start: async ({ node }) => {
					starts.push(node.nodeId)
					return { taskId: node.nodeId, cancel: async () => undefined }
				},
			},
			async (e) => {
				expect(store.order.at(-1)).toBe(`save:${e.sequence}`)
				published.push(e.sequence)
			},
		)
		await service.start(input())
		await service.dispatch("r")
		expect(starts).toEqual(["a"])
		expect(store.get().run.activeNodeIds).toEqual(["a"])
		await service.handleChildEvent({
			runId: "r",
			nodeId: "a",
			idempotencyKey: "a-done",
			status: "integrated",
			usage: { inputTokens: 3 },
		})
		await service.dispatch("r")
		expect(starts).toEqual(["a", "b"])
		expect(published).toEqual([...published].sort((a, b) => a - b))
		expect(store.get().run.budget.reservedTokens).toBe(10)
	})

	it("does not double-reserve the plan estimate and the dispatched node", async () => {
		const store = memory()
		const service = new OrchestrationService(store.persistence, {
			start: async ({ node }) => ({ taskId: node.nodeId, cancel: async () => undefined }),
		})
		await service.start({ ...input(), estimatedTokens: 20 })
		expect(store.get().run.budget.reservedTokens).toBe(0)
		await service.dispatch("r")
		expect(store.get().nodes[0].status).toBe("running")
		expect(store.get().run.budget.reservedTokens).toBe(10)
	})

	it("deduplicates child events and blocks dependants after failure", async () => {
		const store = memory()
		const service = new OrchestrationService(store.persistence, {
			start: async ({ node }) => ({ taskId: node.nodeId, cancel: async () => undefined }),
		})
		await service.start(input())
		await service.dispatch("r")
		const event = {
			runId: "r",
			nodeId: "a",
			idempotencyKey: "failure",
			status: "failed" as const,
			usage: { outputTokens: 2 },
		}
		await service.handleChildEvent(event)
		await service.handleChildEvent(event)
		expect(store.get().nodes.find((n) => n.nodeId === "b")?.status).toBe("blocked")
		expect(store.get().run.budget.used.outputTokens).toBe(2)
	})

	it("publishes a terminal run summary when its only running node is canceled", async () => {
		const store = memory()
		const published: OrchestrationSnapshot[] = []
		let service: OrchestrationService
		service = new OrchestrationService(
			store.persistence,
			{
				start: async ({ node }) => ({ taskId: node.nodeId, cancel: async () => undefined }),
			},
			async () => {
				published.push(structuredClone(await service.getSnapshot("r")))
			},
		)
		const singleNodeInput = { ...input(), nodes: [input().nodes[0]] }
		await service.start(singleNodeInput)
		await service.dispatch("r")

		await service.cancelNode("r", "a", "root")

		const latest = published.at(-1)!
		expect(latest.nodes).toHaveLength(1)
		expect(latest.nodes[0].status).toBe("canceled")
		expect(latest.run.status).toBe("canceled")
		expect(latest.run.activeNodeIds).toEqual([])
	})

	it("restores pause state, cancels idempotently, and recovers running children", async () => {
		const store = memory()
		const cancel = vi.fn(async () => undefined)
		const service = new OrchestrationService(store.persistence, {
			start: async ({ node }) => ({ taskId: node.nodeId, cancel }),
			recover: async (run, node) => ({ taskId: node.nodeId, cancel }),
		})
		await service.start(input())
		await service.dispatch("r")
		await service.pause("r")
		await service.resume("r")
		expect(store.get().run.status).toBe("running")
		const recovered = new OrchestrationService(store.persistence, {
			start: vi.fn(),
			recover: async (run, node) => ({ taskId: node.nodeId, cancel }),
		})
		await recovered.recover()
		expect(store.get().nodes[0].status).toBe("running")
		await recovered.cancel("r", "root")
		await recovered.cancel("r", "root")
		expect(cancel).toHaveBeenCalledTimes(1)
		expect(store.get().nodes.every((n) => ["canceled", "integrated", "failed"].includes(n.status))).toBe(true)
	})
	it("isolates a corrupted run while recovering other runs", async () => {
		const valid = memory()
		await new OrchestrationService(valid.persistence, {
			start: async ({ node }) => ({ taskId: node.nodeId, cancel: async () => undefined }),
		}).start({ ...input(), runId: "valid" })
		const validSnapshot = valid.get()
		const recoveredIds: string[] = []
		const persistence: OrchestrationPersistence = {
			load: async () => undefined,
			save: async () => undefined,
			scanRecoverable: async () => [
				{ ...validSnapshot, run: { ...validSnapshot.run, runId: "valid", status: "paused" } },
				{ run: { runId: "corrupted" } } as never,
			],
		}
		const service = new OrchestrationService(persistence, {
			start: vi.fn(),
			recover: async (run) => {
				recoveredIds.push(run.runId)
				return undefined
			},
		})

		await expect(service.recover()).resolves.toBeUndefined()
		expect(recoveredIds).toEqual([])
		expect(await service.getSnapshot("valid")).toBeDefined()
	})

	it("runs review, approval, integration, and synthesis without duplicate dispatch", async () => {
		const store = memory()
		const starts: string[] = []
		const integration = {
			check: vi.fn(async () => ({ safe: true, conflicts: [] })),
			integrate: vi.fn(async () => ({ artifactRefs: ["merged.patch"] })),
		}
		const review = { review: vi.fn(async () => ({ findings: [], artifactRefs: [] })) }
		const service = new OrchestrationService(
			store.persistence,
			{
				start: async ({ node }) => {
					starts.push(node.nodeId)
					return { taskId: node.nodeId, cancel: async () => undefined }
				},
			},
			undefined,
			{ review, integration },
		)
		const reviewInput = input()
		reviewInput.nodes = reviewInput.nodes.map((node) => ({
			...node,
			inputContract: { ...node.inputContract, fileScopes: { include: ["child.patch"], exclude: [] } },
		}))
		await service.start({
			...reviewInput,
			settings: {
				...settings,
				requirePlanApproval: true,
				requireIntegrationApproval: true,
				reviewPolicy: "completion",
			},
		})
		await service.dispatch("r")
		expect(starts).toEqual([])
		await service.approvePlan("r")
		expect(starts).toEqual(["a"])
		const result = {
			contractVersion: 1 as const,
			status: "completed" as const,
			summary: "ok",
			filesRead: [],
			filesChanged: [],
			artifactRefs: ["child.patch"],
			tests: [],
			assumptions: [],
			risks: [],
			openQuestions: [],
			nextActions: [],
		}
		await service.handleChildEvent({
			runId: "r",
			nodeId: "a",
			idempotencyKey: "a-complete",
			status: "integrated",
			result,
			usage: { outputTokens: 1 },
		})
		await service.approveIntegration("r", "root")
		await service.dispatch("r")
		await service.handleChildEvent({
			runId: "r",
			nodeId: "b",
			idempotencyKey: "b-complete",
			status: "integrated",
			result,
			usage: { outputTokens: 1 },
		})
		await service.approveIntegration("r", "root")
		const snapshot = store.get()
		expect(snapshot.run.status).toBe("completed")
		expect(integration.integrate).toHaveBeenCalledTimes(2)
		expect(review.review).toHaveBeenCalledTimes(2)
		expect(starts).toContain("a")
	})

	it("bounds major review rework and permits one explicit retry", async () => {
		const store = memory()
		const review = {
			review: vi.fn(async () => ({
				findings: [
					{
						id: "major",
						severity: "major" as const,
						message: "fix",
						provenance: { artifactRefs: [], conflictRefs: [], detectedAt: 1 },
					},
				],
				artifactRefs: [],
			})),
		}
		const service = new OrchestrationService(
			store.persistence,
			{ start: async ({ node }) => ({ taskId: node.nodeId, cancel: async () => undefined }) },
			undefined,
			{ review },
		)
		await service.start({ ...input(), settings: { ...settings, reviewPolicy: "completion" } })
		await service.dispatch("r")
		const result = {
			contractVersion: 1 as const,
			status: "completed" as const,
			summary: "bad",
			filesRead: [],
			filesChanged: [],
			artifactRefs: ["a.patch"],
			tests: [],
			assumptions: [],
			risks: [],
			openQuestions: [],
			nextActions: [],
		}
		await service.handleChildEvent({ runId: "r", nodeId: "a", idempotencyKey: "a-1", status: "integrated", result })
		expect(["running", "needs_rework"]).toContain(store.get().nodes[0].status)
		await service.dispatch("r")
		await service.handleChildEvent({ runId: "r", nodeId: "a", idempotencyKey: "a-2", status: "integrated", result })
		expect(["failed", "running"]).toContain(store.get().nodes[0].status)
		expect(store.get().nodes[0].attempt).toBe(2)
		await expect(service.retryNode("r", "a", "root")).rejects.toThrow()
	})

	it("accepts minor and note findings without rework", async () => {
		const store = memory()
		const review = {
			review: vi.fn(async () => ({
				findings: [
					{
						id: "minor",
						severity: "minor" as const,
						message: "Consider documenting this edge case",
						provenance: { artifactRefs: [], conflictRefs: [], detectedAt: 1 },
					},
					{
						id: "note",
						severity: "note" as const,
						message: "Informational observation",
						provenance: { artifactRefs: [], conflictRefs: [], detectedAt: 1 },
					},
				],
				artifactRefs: [],
			})),
		}
		const service = new OrchestrationService(
			store.persistence,
			{ start: async ({ node }) => ({ taskId: node.nodeId, cancel: async () => undefined }) },
			undefined,
			{ review },
		)
		await service.start({ ...input(), settings: { ...settings, reviewPolicy: "completion" } })
		await service.dispatch("r")
		const result = {
			contractVersion: 1 as const,
			status: "completed" as const,
			summary: "ok",
			filesRead: [],
			filesChanged: [],
			artifactRefs: [],
			tests: [],
			assumptions: [],
			risks: [],
			openQuestions: [],
			nextActions: [],
		}
		await service.handleChildEvent({
			runId: "r",
			nodeId: "a",
			idempotencyKey: "a-minor",
			status: "integrated",
			result,
		})
		expect(store.get().nodes[0].status).toBe("ready_to_integrate")
		expect(review.review).toHaveBeenCalledTimes(1)
	})

	it("validates routes before starting workers and reports rejected capabilities", async () => {
		const store = memory()
		const start = vi.fn(async ({ node }) => ({ taskId: node.nodeId, cancel: async () => undefined }))
		const route = {
			resolve: vi.fn(async () => {
				throw new Error("model lacks tool capability")
			}),
		}
		const service = new OrchestrationService(store.persistence, { start }, undefined, { route })
		await service.start(input())
		await service.dispatch("r")
		expect(route.resolve).toHaveBeenCalledTimes(1)
		expect(start).not.toHaveBeenCalled()
		expect(store.get().nodes[0]).toMatchObject({ status: "failed", error: { code: "route_rejected" } })
	})

	it("starts at least two independent workers when both configured limits permit it", async () => {
		const store = memory()
		const start = vi.fn(async ({ node }) => ({
			taskId: node.nodeId,
			cancel: async () => undefined,
			workspacePath: `/workers/${node.nodeId}`,
		}))
		const service = new OrchestrationService(store.persistence, { maxParallel: 2, start })
		const parallelInput = input()
		parallelInput.settings = { ...settings, maxParallelWorkers: 2, maxRunTokens: 40 }
		parallelInput.nodes = [
			{
				nodeId: "a",
				role: "code",
				mode: "code",
				title: "a",
				objective: "a",
				inputContract: { ...contract("a"), fileScopes: { include: ["src/a"], exclude: [] } },
			},
			{
				nodeId: "b",
				role: "code",
				mode: "code",
				title: "b",
				objective: "b",
				inputContract: { ...contract("b"), fileScopes: { include: ["src/b"], exclude: [] } },
			},
		]
		await service.start(parallelInput)
		await service.dispatch("r")
		expect(start).toHaveBeenCalledTimes(2)
		expect(store.get().run.activeNodeIds).toEqual(["a", "b"])
		expect(service.getWorkerHandle("r", "a")?.workspacePath).not.toBe(
			service.getWorkerHandle("r", "b")?.workspacePath,
		)
	})
})

describe("native batch resilience", () => {
	const job = () => ({ ...input(), toolCallId: "tool", nodes: input().nodes.slice(0, 1) })
	const event = { runId: "r", nodeId: "a", idempotencyKey: "done", status: "integrated" as const }
	const executor = { start: async () => ({ taskId: "a", cancel: async () => undefined }) }
	it.each([true, false])("settles on storage failure, persistent=%s", async (permanent) => {
		const store = memory()
		const service = new OrchestrationService(store.persistence, executor)
		await service.start(job())
		await service.dispatch("r")
		const pending = service.joinBatch("r", "root")
		const spy = vi.spyOn(store.persistence, "save")
		if (permanent) spy.mockRejectedValue(new Error("disk"))
		else spy.mockRejectedValueOnce(new Error("disk"))
		const finish = service.handleChildEvent(event)
		if (permanent) await expect(finish).rejects.toThrow("disk")
		else await finish
		const result = await pending
		expect(result.run.status).toBe(permanent ? "failed" : "completed")
		expect(result.events.filter((e) => e.idempotencyKey === "done")).toHaveLength(1)
	})
	it.each(["ready_to_integrate", "awaiting_review", "integrated"] as const)(
		"recovers %s without spawning a worker",
		async (status) => {
			const store = memory()
			const first = new OrchestrationService(store.persistence, executor)
			await first.start(job())
			await first.dispatch("r")
			const disk = store.get()
			disk.run.activeNodeIds = []
			Object.assign(disk.nodes[0], {
				status,
				workspaceMode: "shared",
				outputContract: { status: "completed", summary: "done", filesChanged: [] },
			})
			const start = vi.fn(executor.start)
			const service = new OrchestrationService(store.persistence, { start })
			await service.resumeBatch("r", "root")
			expect((await service.getSnapshot("r")).run.status).toBe("completed")
			expect(start).not.toHaveBeenCalled()
		},
	)
	it.each([true, false])(
		"reconciles an interrupted approval without applying on resume, applied=%s",
		async (applied) => {
			const store = memory()
			const first = new OrchestrationService(store.persistence, executor)
			await first.start(job())
			await first.dispatch("r")
			const disk = store.get()
			disk.run.status = "integrating"
			disk.run.activeNodeIds = []
			disk.pendingApproval = "integration"
			Object.assign(disk.nodes[0], {
				status: "ready_to_integrate",
				workspaceMode: "isolated",
				artifactRefs: ["change.patch"],
			})
			const integration = {
				check: vi.fn(async () => ({ safe: true, conflicts: [], alreadyApplied: applied })),
				integrate: vi.fn(async () => ({ artifactRefs: ["change.patch"] })),
			}
			const start = vi.fn(executor.start)
			const service = new OrchestrationService(store.persistence, { start }, undefined, { integration })
			await service.resumeBatch("r", "root")
			expect(store.get().run.status).toBe(applied ? "completed" : "integrating")
			expect(store.get().pendingApproval).toBe(applied ? undefined : "integration")
			expect(integration.integrate).not.toHaveBeenCalled()
			expect(start).not.toHaveBeenCalled()
		},
	)

	it("never launches a canceled route", async () => {
		const store = memory()
		let release!: () => void
		const gate = new Promise<void>((resolve) => {
			release = resolve
		})
		const start = vi.fn(executor.start)
		const resolve = vi.fn(async () => {
			await gate
			throw new Error("stale route")
		})
		const service = new OrchestrationService(store.persistence, { start }, undefined, { route: { resolve } })
		await service.start(job())
		const dispatch = service.dispatch("r")
		await vi.waitFor(() => expect(resolve).toHaveBeenCalled())
		await service.cancel("r", "root")
		release()
		await dispatch
		expect(start).not.toHaveBeenCalled()
		expect(store.get().run.activeNodeIds).toEqual([])
		expect(store.get().run.status).toBe("canceled")
	})
	it.each([{ inputTokens: 11 }, { cost: 2 }])("rejects child overrun %j", async (usage) => {
		const store = memory()
		const service = new OrchestrationService(store.persistence, executor)
		await service.start({ ...job(), settings: { ...settings, maxChildCost: 1 } })
		await service.dispatch("r")
		await service.handleChildEvent({ ...event, usage })
		expect(store.get().nodes[0].error?.code).toBe("child_budget_exceeded")
		expect(store.get().run.status).toBe("failed")
	})
})

it.each(["allowWorkerCommands", "allowWorkerMcp"])("serializes unscoped worker access with %s", async (key) => {
	const store = memory()
	const start = vi.fn(async ({ node }) => ({ taskId: node.nodeId, cancel: async () => undefined }))
	const service = new OrchestrationService(store.persistence, { maxParallel: 2, start })
	const job = input()
	job.nodes[1].dependsOn = []
	job.settings = { ...settings, maxParallelWorkers: 2, [key]: true }
	await service.start(job)
	await service.dispatch("r")
	expect(start).toHaveBeenCalledTimes(1)
	await service.cancel("r", "root")
})

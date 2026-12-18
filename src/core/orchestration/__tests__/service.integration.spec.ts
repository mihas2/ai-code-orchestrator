import { describe, expect, it, vi } from "vitest"
import { GitIntegrationAdapter } from "../integrationAdapter"
import { batchReport, parseAndValidatePlan } from "../planner"
import { OrchestrationService } from "../service"
import type { OrchestrationPersistence } from "../persistence"
import type { OrchestrationSnapshot, ResultContract, StartOrchestrationInput } from "../types"

const settings = {
	schemaVersion: 1 as const,
	enabled: true,
	orchestratorModeSlug: "orchestrator",
	maxParallelWorkers: 2,
	maxDepth: 2,
	timeoutMs: 1_000,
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
	maxChildTokens: 20,
}

const contract = (nodeId: string, scope = `src/${nodeId}`) => ({
	contractVersion: 1 as const,
	runId: "integration-run",
	nodeId,
	goal: "Implement the user task",
	objective: nodeId,
	acceptanceCriteria: ["tests pass"],
	constraints: [],
	mode: "code",
	fileScopes: { include: [scope], exclude: [], write: [scope] },
	dependencySummaries: [],
	relevantFacts: [],
	allowedTools: [],
	outputRequirements: ["ResultContract"],
	tokenBudget: 10,
	parentContextDigest: "root-digest",
})

const result = (summary = "done"): ResultContract => ({
	contractVersion: 1,
	status: "completed",
	summary,
	filesRead: [],
	filesChanged: [],
	artifactRefs: [],
	tests: [],
	assumptions: [],
	risks: [],
	openQuestions: [],
	nextActions: [],
})

function memory(initial?: OrchestrationSnapshot) {
	let snapshot = initial
	const persistence: OrchestrationPersistence = {
		load: async () => snapshot && structuredClone(snapshot),
		save: async (value) => void (snapshot = structuredClone(value)),
		scanRecoverable: async () => (snapshot ? [structuredClone(snapshot)] : []),
	}
	return { persistence, get: () => snapshot! }
}

const input = (nodes: StartOrchestrationInput["nodes"]): StartOrchestrationInput => ({
	runId: "integration-run",
	rootTaskId: "user-task",
	goal: "Implement the user task",
	settings,
	nodes,
})

const node = (nodeId: string, dependsOn: string[] = []) => ({
	nodeId,
	role: "worker",
	mode: "code",
	title: nodeId,
	objective: nodeId,
	dependsOn,
	inputContract: contract(nodeId),
})

describe("OrchestrationService integration", () => {
	it.each(["major", "blocker"] as const)(
		"returns %s findings to the coordinator and honors patch approval",
		async (severity) => {
			const store = memory()
			const finding = { id: "f1", severity, message: "Wrong column selection", file: "src/api/columns.go" }
			const review = {
				review: vi.fn(async () => ({
					findings: [
						{
							...finding,
							provenance: {
								source: "worker" as const,
								artifactRefs: [],
								conflictRefs: [],
								detectedAt: 1,
							},
						},
					],
					artifactRefs: [],
				})),
			}
			const integration = {
				check: vi.fn(async () => ({ safe: true, conflicts: [] })),
				integrate: vi.fn(async () => ({ artifactRefs: ["change.patch"] })),
			}
			const service = new OrchestrationService(
				store.persistence,
				{
					maxParallel: 2,
					start: async ({ node }) => {
						node.workspaceMode = "isolated"
						return { taskId: node.nodeId, cancel: async () => undefined }
					},
				},
				undefined,
				{ review, integration },
			)
			const plan = input([node("api"), node("ui")])
			await service.start({
				...plan,
				toolCallId: "parallel",
				settings: { ...settings, reviewPolicy: "completion", requireIntegrationApproval: true },
			})
			await service.dispatch(plan.runId)
			const joined = service.joinBatch(plan.runId, plan.rootTaskId)
			await service.handleChildEvent({
				runId: plan.runId,
				nodeId: "ui",
				idempotencyKey: "ui",
				status: "integrated",
				result: { ...result("diagnosis"), findings: [finding] },
			})
			expect(store.get().nodes[1].status).toBe("integrated")
			expect(store.get().pendingApproval).toBeUndefined()
			await service.handleChildEvent({
				runId: plan.runId,
				nodeId: "api",
				idempotencyKey: "api",
				status: "integrated",
				result: { ...result("implementation"), filesChanged: [finding.file], findings: [finding] },
				artifacts: [
					{
						ref: "change.patch",
						runId: plan.runId,
						nodeId: "api",
						attempt: 1,
						path: finding.file,
						changedFiles: [finding.file],
						preserved: true,
					},
				],
			})
			expect(store.get().pendingApproval).toBe("integration")
			expect(integration.integrate).not.toHaveBeenCalled()
			await service.approveIntegration(plan.runId, plan.rootTaskId)
			const snapshot = await joined
			expect(snapshot.run.status).toBe("completed")
			expect(integration.integrate).toHaveBeenCalledOnce()
			expect(snapshot.nodes.map((n) => n.attempt)).toEqual([1, 1])
			expect(batchReport(snapshot)).toContain(JSON.stringify(finding))
			expect(batchReport(snapshot)).not.toContain("Review findings require a coordinator decision")
		},
	)

	it("keeps an independent blocker effective even when the worker reported the same issue", async () => {
		const store = memory()
		const finding = { id: "f", severity: "blocker" as const, message: "Test failed" }
		const service = new OrchestrationService(
			store.persistence,
			{ start: async () => ({ taskId: "a", cancel: async () => undefined }) },
			undefined,
			{
				review: {
					review: async () => ({
						findings: [{ ...finding, provenance: { artifactRefs: [], conflictRefs: [], detectedAt: 1 } }],
						artifactRefs: [],
					}),
				},
			},
		)
		const plan = input([node("api")])
		await service.start({ ...plan, toolCallId: "one", settings: { ...settings, reviewPolicy: "completion" } })
		await service.dispatch(plan.runId)
		await service.handleChildEvent({
			runId: plan.runId,
			nodeId: "api",
			idempotencyKey: "done",
			status: "integrated",
			result: { ...result(), findings: [finding] },
		})
		const snapshot = await service.joinBatch(plan.runId, plan.rootTaskId)
		expect(snapshot.nodes[0].error?.code).toBe("review_blocked")
	})

	it.each([true, false])(
		"integrates a predecessor before starting its successor (approval %s)",
		async (requireIntegrationApproval) => {
			const store = memory()
			const review = { review: vi.fn(async () => ({ findings: [], artifactRefs: [] })) }
			const integration = new GitIntegrationAdapter(process.cwd())
			const apply = vi.spyOn(integration, "integrate")
			const service = new OrchestrationService(
				store.persistence,
				{
					start: async ({ node }) => ({ taskId: node.nodeId, cancel: async () => undefined }),
				},
				undefined,
				{ review, integration },
			)
			const plan = input([node("api"), node("ui", ["api"])])
			await service.start({
				...plan,
				settings: { ...settings, reviewPolicy: "completion", requireIntegrationApproval },
			})
			await service.dispatch(plan.runId)
			for (const [index, nodeId] of ["api", "ui"].entries()) {
				expect(store.get().run.activeNodeIds).toEqual([nodeId])
				await service.handleChildEvent({
					runId: plan.runId,
					nodeId,
					idempotencyKey: nodeId,
					status: requireIntegrationApproval ? "ready_to_integrate" : "integrated",
					result: result(),
				})
				expect(review.review).toHaveBeenCalledTimes(index + 1)
				if (requireIntegrationApproval) {
					expect(store.get().pendingApproval).toBe("integration")
					expect(store.get().conflicts ?? []).toHaveLength(0)
					expect(apply).toHaveBeenCalledTimes(index)
					await service.approveIntegration(plan.runId, plan.rootTaskId)
				}
				expect(apply).toHaveBeenCalledTimes(index + 1)
			}
			expect(store.get().run.status).toBe("completed")
		},
	)

	it.each(["failed", "partial"] as const)("blocks dependants after %s and unblocks them on retry", async (status) => {
		const store = memory()
		const plan = input([node("api"), node("ui", ["api"])])
		const service = new OrchestrationService(store.persistence, {
			start: async ({ node }) => ({ taskId: node.nodeId, cancel: async () => undefined }),
		})
		await service.start(plan)
		await service.dispatch(plan.runId)
		await service.handleChildEvent({
			runId: plan.runId,
			nodeId: "api",
			idempotencyKey: "first",
			status: "ready_to_integrate",
			result: { ...result(), status },
			usage: { inputTokens: 3 },
		})
		expect(store.get().nodes.map((n) => n.status)).toEqual(["failed", "blocked"])
		expect(store.get().run.budget.used.inputTokens).toBe(3)
		expect(store.get().pendingApproval).toBeUndefined()
		await service.retryNode(plan.runId, "api", plan.rootTaskId)
		await service.handleChildEvent({
			runId: plan.runId,
			nodeId: "api",
			idempotencyKey: "second",
			status: "integrated",
			result: result(),
		})
		expect(store.get().run.activeNodeIds).toEqual(["ui"])
		await service.cancel(plan.runId, plan.rootTaskId)
	})

	it("integrates concurrent completions once each and stops siblings on budget overflow", async () => {
		for (const exceed of [false, true]) {
			const store = memory()
			const plan = input([node("api"), node("ui")])
			const cancel = vi.fn(async () => undefined)
			const integration = {
				check: vi.fn(async () => ({ safe: true, conflicts: [] })),
				integrate: vi.fn(async () => ({ artifactRefs: [] })),
			}
			const service = new OrchestrationService(
				store.persistence,
				{ maxParallel: 2, start: async ({ node }) => ({ taskId: node.nodeId, cancel }) },
				undefined,
				{ integration },
			)
			await service.start(plan)
			await service.dispatch(plan.runId)
			await Promise.all(
				["api", "ui"].map((nodeId) =>
					service.handleChildEvent({
						runId: plan.runId,
						nodeId,
						idempotencyKey: nodeId,
						status: "integrated",
						result: result(),
						usage: { inputTokens: exceed ? 101 : 1 },
					}),
				),
			)
			expect(store.get().run.status).toBe(exceed ? "failed" : "completed")
			expect(integration.integrate).toHaveBeenCalledTimes(exceed ? 0 : 2)
			expect(cancel).toHaveBeenCalledTimes(exceed ? 1 : 0)
			expect(store.get().run.activeNodeIds).toEqual([])
		}
	})

	it("creates a persisted, approval-gated plan from a user task", async () => {
		const userTask = JSON.stringify({
			version: 1,
			nodes: [
				{
					id: "implementation",
					role: "worker",
					mode: "code",
					objective: "Implement request",
					acceptanceCriteria: ["tests pass"],
					constraints: [],
					fileScopes: { include: ["src/implementation"], exclude: [] },
					dependencies: [],
					tokenBudget: 10,
				},
			],
		})
		const nodes = parseAndValidatePlan(userTask, { modes: ["code"], allowedScopes: ["src"], maxChildTokens: 20 })
		const store = memory()
		const start = vi.fn(async () => ({ taskId: "child", cancel: async () => undefined }))
		const service = new OrchestrationService(store.persistence, { start })
		await service.start({ ...input(nodes), settings: { ...settings, requirePlanApproval: true } })
		await service.dispatch("integration-run")
		expect(store.get()).toMatchObject({
			run: { rootTaskId: "user-task", status: "planned" },
			pendingApproval: "plan",
		})
		expect(store.get().nodes[0]).toMatchObject({ nodeId: "implementation", status: "planned" })
		expect(start).not.toHaveBeenCalled()
	})

	it("executes independent tasks concurrently while preserving isolated contracts", async () => {
		const store = memory()
		const start = vi.fn(async ({ node: current }) => ({
			taskId: current.nodeId,
			workspacePath: `/workers/${current.nodeId}`,
			cancel: async () => undefined,
		}))
		const service = new OrchestrationService(store.persistence, { maxParallel: 2, start })
		await service.start(input([node("api"), node("ui")]))
		await service.dispatch("integration-run")
		expect(start).toHaveBeenCalledTimes(2)
		expect(store.get().run.activeNodeIds).toEqual(["api", "ui"])
		expect(start.mock.calls.map(([call]) => call.node.inputContract.nodeId)).toEqual(["api", "ui"])
		expect(service.getWorkerHandle("integration-run", "api")?.workspacePath).not.toBe(
			service.getWorkerHandle("integration-run", "ui")?.workspacePath,
		)
	})

	it("completes a review-rework-review-integration cycle", async () => {
		const store = memory()
		const review = {
			review: vi
				.fn()
				.mockResolvedValueOnce({
					findings: [
						{
							id: "major-1",
							severity: "major",
							message: "Fix it",
							provenance: { artifactRefs: [], conflictRefs: [], detectedAt: 1 },
						},
					],
					artifactRefs: [],
				})
				.mockResolvedValueOnce({ findings: [], artifactRefs: [] }),
		}
		const integration = {
			check: vi.fn(async () => ({ safe: true, conflicts: [] })),
			integrate: vi.fn(async () => ({ artifactRefs: ["merged.patch"] })),
		}
		const service = new OrchestrationService(
			store.persistence,
			{
				start: async ({ node: current }) => ({
					taskId: `${current.nodeId}-${current.attempt}`,
					cancel: async () => undefined,
				}),
			},
			undefined,
			{ review, integration },
		)
		await service.start({ ...input([node("api")]), settings: { ...settings, reviewPolicy: "completion" } })
		await service.dispatch("integration-run")
		await service.handleChildEvent({
			runId: "integration-run",
			nodeId: "api",
			idempotencyKey: "attempt-1",
			status: "integrated",
			result: result("first"),
		})
		expect(store.get().nodes[0].status).toBe("running")
		await service.handleChildEvent({
			runId: "integration-run",
			nodeId: "api",
			idempotencyKey: "attempt-2",
			status: "integrated",
			result: result("fixed"),
		})
		expect(store.get().run.status).toBe("completed")
		expect(review.review).toHaveBeenCalledTimes(2)
		expect(integration.integrate).toHaveBeenCalledTimes(1)
	})

	it("records executor errors and fails dependent work", async () => {
		const store = memory()
		const service = new OrchestrationService(store.persistence, {
			start: vi.fn(async () => {
				throw new Error("worker unavailable")
			}),
		})
		await service.start(input([node("api"), node("ui", ["api"])]))
		await service.dispatch("integration-run")
		expect(store.get().nodes[0]).toMatchObject({
			status: "failed",
			error: { code: "dispatch_failed", recoverable: true },
		})
		expect(store.get().nodes[1].status).toBe("blocked")
		expect(store.get().run.status).toBe("dispatching")
	})

	it("recovers durable running workers after service restart", async () => {
		const store = memory()
		const first = new OrchestrationService(store.persistence, {
			start: async () => ({ taskId: "child-api", workspacePath: "/workers/api", cancel: async () => undefined }),
		})
		await first.start(input([node("api")]))
		await first.dispatch("integration-run")
		const recover = vi.fn(async (_run, current) => ({
			taskId: `recovered-${current.nodeId}`,
			workspacePath: `/workers/${current.nodeId}`,
			cancel: async () => undefined,
		}))
		const restarted = new OrchestrationService(store.persistence, { start: vi.fn(), recover })
		await restarted.recover()
		expect(recover).toHaveBeenCalledTimes(1)
		expect(restarted.getWorkerHandle("integration-run", "api")?.taskId).toBe("recovered-api")
		expect((await restarted.getSnapshot("integration-run")).nodes[0].status).toBe("running")
	})
})

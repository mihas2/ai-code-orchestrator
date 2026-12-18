import { describe, expect, it, vi } from "vitest"
import { ClineProvider } from "../../webview/ClineProvider"
import type { StartOrchestrationInput } from "../types"
import { AiCodeOrchestratorEventName } from "@ai-code-orchestrator/types"
import EventEmitter from "events"
import { Task, type TaskOptions } from "../../task/Task"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { attemptCompletionTool } from "../../tools/AttemptCompletionTool"
vi.mock("../../task/Task", () => ({ Task: vi.fn() }))

const settings = {
	schemaVersion: 1 as const,
	enabled: true,
	orchestratorModeSlug: "orchestrator",
	maxParallelWorkers: 2,
	maxDepth: 1,
	timeoutMs: 15_000,
	maxReworkAttempts: 0,
	contextPolicy: "minimal" as const,
	conflictPolicy: "stop" as const,
	reviewPolicy: "off" as const,
	requirePlanApproval: false,
	requireIntegrationApproval: false,
	allowWorkerCommands: false,
	allowWorkerMcp: false,
	persistTranscripts: false,
}

function createMockProvider(autoApprovalSettings: {
	alwaysAllowReadOnly?: boolean
	alwaysAllowReadOnlyOutsideWorkspace?: boolean
	alwaysAllowWrite?: boolean
	alwaysAllowWriteOutsideWorkspace?: boolean
	alwaysAllowWriteProtected?: boolean
	alwaysAllowExecute?: boolean
}) {
	const values = new Map<string, unknown>()
	const provider = Object.create(ClineProvider.prototype) as ClineProvider
	Object.defineProperty(provider, "cwd", { value: process.cwd(), configurable: true })
	Object.assign(provider, {
		outputChannel: { appendLine: vi.fn() },
		context: {
			globalState: {
				get: (key: string) => values.get(key),
				update: async (key: string, value: unknown) => void values.set(key, value),
			},
		},
		contextProxy: {
			getValue: (key: string) => (key === "orchestrationSettings" ? settings : undefined),
			getValues: () => ({
				currentApiConfigName: "default",
				...autoApprovalSettings,
			}),
		},
		providerSettingsManager: {
			getProfile: vi.fn(async () => ({
				id: "default-id",
				name: "default",
				apiProvider: "openrouter",
				openRouterModelId: "default-model",
			})),
		},
		getMode: vi.fn(async () => "orchestrator"),
		getCustomModes: vi.fn(async () => []),
		customModesManager: { getCustomModes: vi.fn(async () => []) },
		resolveOrchestrationRoute: vi.fn(async () => ({
			profileId: "default-id",
			provider: "openrouter",
			modelId: "default-model",
			role: "worker",
			source: "primary",
			resolvedAt: Date.now(),
		})),
		postMessageToWebview: vi.fn(async () => undefined),
		getState: vi.fn(async () => ({
			organizationAllowList: { allowAll: true },
			currentApiConfigName: "default",
			...autoApprovalSettings,
		})),
	})
	return provider
}

const createInput = (nodeIds: string[]): StartOrchestrationInput => ({
	runId: "run",
	rootTaskId: "root",
	goal: "test auto-approval inheritance",
	settings,
	nodes: nodeIds.map((nodeId) => ({
		nodeId,
		role: "worker",
		mode: "code",
		title: `Worker ${nodeId}`,
		objective: `Do work ${nodeId}`,
		inputContract: {
			contractVersion: 1,
			runId: "run",
			nodeId,
			goal: "test auto-approval inheritance",
			objective: `Do work ${nodeId}`,
			acceptanceCriteria: [],
			constraints: [],
			mode: "code",
			fileScopes: { include: [nodeId], exclude: [] },
			dependencySummaries: [],
			relevantFacts: [],
			allowedTools: [],
			outputRequirements: [],
			tokenBudget: 10,
			parentContextDigest: "x",
		},
	})),
})

function setup(instant = false) {
	const provider = createMockProvider({
		alwaysAllowReadOnly: true,
		alwaysAllowReadOnlyOutsideWorkspace: false,
		alwaysAllowWrite: false,
		alwaysAllowExecute: true,
	})
	const root = Object.assign(new EventEmitter(), {
		taskId: "root",
		isPaused: false,
		say: vi.fn(),
		finishOrchestration: vi.fn(),
		getTokenUsage: vi.fn(),
	})
	let nextId = 0
	const workers: ReturnType<typeof makeWorker>[] = []
	function makeWorker(options: TaskOptions) {
		return Object.assign(new EventEmitter(), {
			taskId: "worker-" + nextId++,
			options,
			runWorker: vi.fn(() => new Promise<void>(() => {})),
			abortTask: vi.fn(async () => undefined),
			dispose: vi.fn(),
			clineMessages: [],
			apiConversationHistory: [],
		})
	}
	Object.assign(provider, {
		clineStack: [root],
		postStateToWebview: vi.fn(async () => undefined),
		setValues: vi.fn(),
		delegateParentAndOpenChild: vi.fn(),
	})
	vi.mocked(Task).mockImplementation((options) => {
		const worker = makeWorker(options)
		workers.push(worker)
		if (instant && workers.length === 1)
			worker.runWorker.mockImplementation(async () => {
				worker.emit(AiCodeOrchestratorEventName.TaskCompleted, worker.taskId, { totalTokensIn: 3 })
			})
		return worker as unknown as Task
	})
	return { provider, root, workers }
}

describe("Independent orchestration workers", () => {
	it("returns a code worker's major finding through new_task with completion review enabled", async () => {
		const { provider, root, workers } = setup()
		Object.assign(root, { orchestrationRoot: true })
		Object.assign(provider, { cancelRunOnAbort: new WeakMap() })
		vi.spyOn(provider.contextProxy, "getValue").mockImplementation((key) =>
			key === "orchestrationSettings" ? { ...settings, reviewPolicy: "completion" as const } : undefined,
		)
		const batch = provider.delegateWorkerBatch(
			root as unknown as Task,
			[{ mode: "code", message: "Diagnose the missing column" }],
			"diagnose",
		)
		await vi.waitFor(() => expect(workers).toHaveLength(1))
		const runId = provider.getWorkerOverview()!.runId
		const service = await provider.getOrchestrationService()
		await service.handleChildEvent({
			runId,
			nodeId: "n1",
			status: "integrated",
			attempt: 1,
			idempotencyKey: "diagnosed",
			result: {
				contractVersion: 1,
				status: "completed",
				summary: "Found it",
				filesRead: [],
				filesChanged: [],
				artifactRefs: [],
				tests: [],
				assumptions: [],
				risks: [],
				openQuestions: [],
				nextActions: [],
				findings: [{ id: "f", severity: "major", message: "Missing column" }],
			},
		})
		const report = await batch
		expect(report).toContain("Missing column")
		expect(provider.getWorkerOverview()?.status).toBe("completed")
		expect(await provider.recoverDelegation(root as unknown as Task, "diagnose")).toBe(report)
		expect(workers).toHaveLength(1)
	})

	it("joins independent workers once and returns partial evidence to the parent without auto-finishing it", async () => {
		const { provider, root, workers } = setup()
		Object.assign(root, { orchestrationRoot: true })
		Object.assign(provider, { cancelRunOnAbort: new WeakMap() })
		const service = await provider.getOrchestrationService()
		const done = vi.fn()
		const batch = provider
			.delegateWorkerBatch(
				root as unknown as Task,
				[
					{ mode: "code", message: "First", write: ["api"] },
					{ mode: "code", message: "Second", write: ["ui"] },
				],
				"pair",
			)
			.then(done)
		await vi.waitFor(() => expect(workers).toHaveLength(2))
		const runId = provider.getWorkerOverview()!.runId
		const finish = async (nodeId: string, status: "partial" | "completed") =>
			service.handleChildEvent({
				runId,
				nodeId,
				status: "integrated",
				attempt: 1,
				idempotencyKey: "done:" + nodeId,
				result: {
					contractVersion: 1,
					status,
					summary: "Report " + nodeId,
					filesRead: ["private.ts"],
					filesChanged: [],
					artifactRefs: [],
					tests: [],
					assumptions: [],
					risks: [],
					openQuestions: status === "partial" ? ["Which environment?"] : [],
					nextActions: [],
				},
			})
		await finish("n2", "partial")
		expect(done).not.toHaveBeenCalled()
		await finish("n1", "completed")
		await batch
		expect(done).toHaveBeenCalledOnce()
		expect(done.mock.calls[0][0]).toContain("Which environment?")
		expect(done.mock.calls[0][0]).not.toContain("private.ts")
		expect(root.finishOrchestration).not.toHaveBeenCalled()
		expect(provider.getCurrentTask()).toBe(root)
		expect(await provider.recoverDelegation(root as unknown as Task, "pair")).toBe(done.mock.calls[0][0])
		expect(await provider.recoverDelegation(root as unknown as Task, "stale")).toBeUndefined()
		expect(workers).toHaveLength(2)
		const review = provider.delegateWorkerBatch(
			root as unknown as Task,
			[{ mode: "reviewer", message: "Check only the API" }],
			"review",
		)
		await vi.waitFor(() => expect(workers).toHaveLength(3))
		expect(workers[2].options.task).not.toContain("Which environment?")
		expect(provider.getWorkerOverview()?.nodes.filter((n) => n.previous)).toHaveLength(2)
		const nextId = provider.getWorkerOverview()!.runId
		await service.cancelNode(nextId, "n1", "root")
		expect(await review).toContain("canceled")
	})

	it("returns failed startup to the caller without leaving serialized siblings waiting forever", async () => {
		const { provider, root, workers } = setup()
		Object.assign(root, { orchestrationRoot: true })
		Object.assign(provider, {
			cancelRunOnAbort: new WeakMap(),
			resolveOrchestrationRoute: vi.fn(async () => {
				throw new Error("Missing role")
			}),
		})
		const report = await provider.delegateWorkerBatch(
			root as unknown as Task,
			[
				{ mode: "debug", message: "A" },
				{ mode: "code", message: "B" },
			],
			"failed",
		)
		expect(report.match(/Missing role/g)).toHaveLength(2)
		expect(workers).toHaveLength(0)
		expect(root.finishOrchestration).not.toHaveBeenCalled()
	})
	it("replaces only the paused conversation and rejects stale restart clicks", async () => {
		const { provider, root, workers } = setup()
		const service = await provider.getOrchestrationService()
		await service.start(createInput(["a", "b"]))
		await service.dispatch("run")
		const [a, b] = workers
		Object.assign(a, {
			instanceId: "original",
			lastMessageTs: 15,
			getTokenUsage: () => ({ totalTokensIn: 30 }),
			clineMessages: [{ ts: 15, type: "ask", ask: "mistake_limit_reached", text: "Repeated call" }],
		})
		const restart = {
			type: "orchestrationWorkerResponse" as const,
			orchestrationRunId: "run",
			orchestrationNodeId: "a",
			taskId: a.taskId,
			instanceId: "original",
			messageTs: 15,
			workerAction: "restart" as const,
			text: "Try another file",
		}
		expect(provider.respondToWorker(restart)).toBe(false)
		a.options.onWorkerAsk!()
		expect(provider.getWorkerOverview()?.nodes[0]).toMatchObject({
			status: "waiting",
			model: "default-model",
			profileName: "default",
		})
		expect(provider.respondToWorker({ ...restart, messageTs: 14 })).toBe(false)
		expect(provider.respondToWorker(restart)).toBe(true)
		expect(provider.respondToWorker(restart)).toBe(false)
		await vi.waitFor(() => expect(workers).toHaveLength(3))
		expect(workers[2].options.workspacePath).toBe(a.options.workspacePath)
		expect(workers[2].options.task).toContain("Try another file")
		expect(workers[2].options.task).not.toContain("Repeated call")
		expect(a.abortTask).toHaveBeenCalledOnce()
		expect(b.abortTask).not.toHaveBeenCalled()
		expect(provider.getChatTask()).toBe(root)
		expect(provider.getWorkerOverview()?.nodes[0].taskId).toBe(workers[2].taskId)
		await service.cancel("run", "root")
		expect(workers[2].abortTask).toHaveBeenCalledOnce()
	})

	it("retains structured todo lists and bounded diff previews in worker activity", async () => {
		const { provider, workers } = setup()
		const service = await provider.getOrchestrationService()
		await service.start(createInput(["a"]))
		await service.dispatch("run")
		const todos = Array.from({ length: 120 }, (_, i) => ({
			id: String(i),
			content: "Review report column " + i,
			status: "pending",
		}))
		Object.assign(workers[0], {
			clineMessages: [
				{ ts: 1, type: "say", say: "text", text: "objective" },
				...[
					{ tool: "updateTodoList", todos },
					{ tool: "appliedDiff", path: "a.ts", diff: "@@ -1 +1 @@\n" + "+line\n".repeat(2000) },
				].map((tool, i) => ({ ts: i + 2, type: "ask", ask: "tool", text: JSON.stringify(tool) })),
			],
		})
		const rows = provider
			.getWorkerOverview()!
			.nodes[0].activity.map((row) => JSON.parse(typeof row === "string" ? row : row.text))
		expect(rows[0].todos).toEqual(todos)
		expect(rows[1].diff).toMatch(/^@@.*[\s\S]*…$/)
		expect(JSON.stringify(rows[1]).length).toBeLessThanOrEqual(6000)
		await service.cancel("run", "root")
	})
	it("renews only the active worker deadline and times out after a full silent interval", async () => {
		vi.useFakeTimers()
		try {
			const { provider, workers } = setup()
			const service = await provider.getOrchestrationService()
			await service.start(createInput(["a", "b"]))
			await service.dispatch("run")
			const [a, b] = workers
			await vi.advanceTimersByTimeAsync(14000)
			a.emit(AiCodeOrchestratorEventName.Message, {
				action: "updated",
				message: { type: "say", say: "text", partial: true },
			})
			await vi.advanceTimersByTimeAsync(1000)
			expect(b.abortTask).toHaveBeenCalledOnce()
			expect(a.abortTask).not.toHaveBeenCalled()
			await vi.advanceTimersByTimeAsync(13000)
			a.emit(AiCodeOrchestratorEventName.TaskTokenUsageUpdated, a.taskId)
			await vi.advanceTimersByTimeAsync(14999)
			expect(a.abortTask).not.toHaveBeenCalled()
			await vi.advanceTimersByTimeAsync(1)
			expect(a.abortTask).toHaveBeenCalledOnce()
			expect(a.listenerCount(AiCodeOrchestratorEventName.Message)).toBe(0)
			expect(a.listenerCount(AiCodeOrchestratorEventName.TaskTokenUsageUpdated)).toBe(0)
		} finally {
			vi.useRealTimers()
		}
	})
	it("waits for user guidance but still times out a silent command", async () => {
		vi.useFakeTimers()
		try {
			const { provider, workers } = setup()
			const service = await provider.getOrchestrationService()
			await service.start(createInput(["a", "b"]))
			await service.dispatch("run")
			const [a, b] = workers
			for (const worker of workers) {
				Object.assign(worker, {
					lastMessageTs: 10,
					clineMessages: [
						{ ts: 10, type: "ask", ask: worker === a ? "mistake_limit_reached" : "command_output" },
					],
				})
				worker.options.onWorkerAsk!()
			}
			await vi.advanceTimersByTimeAsync(35000)
			expect(a.abortTask).not.toHaveBeenCalled()
			expect(b.abortTask).toHaveBeenCalledOnce()
			Object.assign(a, { instanceId: "active", respondToWorkerAsk: () => true })
			expect(
				provider.respondToWorker({
					type: "orchestrationWorkerResponse",
					orchestrationRunId: "run",
					orchestrationNodeId: "a",
					taskId: a.taskId,
					instanceId: "active",
					messageTs: 10,
					askResponse: "yesButtonClicked",
				}),
			).toBe(true)
			await vi.advanceTimersByTimeAsync(14999)
			expect(a.abortTask).not.toHaveBeenCalled()
			await vi.advanceTimersByTimeAsync(1)
			expect(a.abortTask).toHaveBeenCalledOnce()
		} finally {
			vi.useRealTimers()
		}
	})
	it("starts sibling loops without touching the root, enforces capacity and keeps chat on the root", async () => {
		const { provider, root, workers } = setup()
		const service = await provider.getOrchestrationService()
		await service.start(createInput(["a", "b", "c"]))
		await Promise.all([service.dispatch("run"), service.dispatch("run")])
		expect(workers).toHaveLength(2)
		const [a, b] = workers
		for (const worker of workers) {
			expect(worker.runWorker).toHaveBeenCalledOnce()
			expect(worker.options.parentTask).toBe(root)
			expect(worker.options.rootTask).toBe(root)
			expect(await worker.options.provider.getState()).toMatchObject({
				mode: "code",
				alwaysAllowReadOnly: true,
				alwaysAllowReadOnlyOutsideWorkspace: false,
				alwaysAllowWrite: false,
				alwaysAllowExecute: true,
			})
		}
		expect(provider.getCurrentTaskStack()).toEqual(["root"])
		expect(root.isPaused).toBe(false)
		expect(provider.delegateParentAndOpenChild).not.toHaveBeenCalled()
		expect(provider.setValues).not.toHaveBeenCalled()
		expect(provider.getChatTask()).toBe(root)
		expect(provider.getWorkerOverview()?.nodes.map((n) => n.status)).toEqual(["running", "running", "planned"])
		b.options.onWorkerAsk!()
		a.options.onWorkerAsk!()
		expect(provider.getChatTask()).toBe(root)
		b.emit(AiCodeOrchestratorEventName.TaskAskResponded)
		expect(provider.getChatTask()).toBe(root)
		await service.cancelNode("run", "a", "root")
		expect(a.abortTask).toHaveBeenCalledOnce()
		expect(b.abortTask).not.toHaveBeenCalled()
		expect(workers).toHaveLength(3)
		expect((await service.getSnapshot("run")).run.activeNodeIds).toEqual(["b", "c"])
		await service.cancel("run", "root")
		expect(b.abortTask).toHaveBeenCalledOnce()
		expect(workers[2].abortTask).toHaveBeenCalledOnce()
		expect(provider.getChatTask()).toBe(root)
		expect(provider.getWorkerOverview()?.nodes.map((n) => n.status)).toEqual(["canceled", "canceled", "canceled"])
		expect(root.finishOrchestration).toHaveBeenCalledWith("text", expect.stringContaining("Worker c"))
	})

	it("keeps queued work stopped and closes a partial run when its last sibling finishes", async () => {
		const { provider, workers, root } = setup()
		const service = await provider.getOrchestrationService()
		await service.start(createInput(["a", "b", "c"]))
		await service.dispatch("run")
		await service.cancelNode("run", "c", "root")
		await service.cancelNode("run", "a", "root")
		expect(workers).toHaveLength(2)
		expect(workers[1].abortTask).not.toHaveBeenCalled()
		expect(provider.getWorkerOverview()?.nodes.map((n) => n.status)).toEqual(["canceled", "running", "canceled"])
		await service.handleChildEvent({
			runId: "run",
			nodeId: "b",
			attempt: 1,
			status: "integrated",
			idempotencyKey: "b:done",
			result: {
				contractVersion: 1,
				status: "completed",
				summary: "done",
				filesRead: [],
				filesChanged: [],
				artifactRefs: [],
				tests: [],
				assumptions: [],
				risks: [],
				openQuestions: [],
				nextActions: [],
			},
		})
		expect(provider.getWorkerOverview()?.status).toBe("canceled")
		expect(root.finishOrchestration).toHaveBeenCalledWith("text", expect.stringContaining("✓ code · Worker b"))
	})

	it("handles an immediate completion during dispatch and ignores stale attempts", async () => {
		const { provider, workers } = setup(true)
		const service = await provider.getOrchestrationService()
		await service.start(createInput(["a", "b", "c"]))
		await service.dispatch("run")
		await vi.waitFor(() => expect(workers).toHaveLength(3))
		expect(workers[0].dispose).toHaveBeenCalledOnce()
		expect(workers[0].listenerCount(AiCodeOrchestratorEventName.TaskCompleted)).toBe(0)
		await service.handleChildEvent({
			runId: "run",
			nodeId: "b",
			attempt: 0,
			status: "failed",
			idempotencyKey: "old",
		})
		const snapshot = await service.getSnapshot("run")
		expect(snapshot.run.activeNodeIds).toEqual(["b", "c"])
		expect(snapshot.run.budget.used.inputTokens).toBe(3)
		expect(snapshot.nodes[0].error?.code).toBe("result_contract_unavailable")
		await service.cancel("run", "root")
	})

	it.each([{ scopes: [] }, { scopes: ["src/**/*.ts"] }])(
		"reserves overlapping workspace paths for one writer at a time (%j)",
		async ({ scopes }) => {
			const { provider, workers } = setup()
			const input = createInput(["a", "b"])
			input.nodes[0].inputContract.fileScopes.include = scopes
			input.nodes[1].inputContract.fileScopes.include = ["./src/lib/file.ts"]
			const service = await provider.getOrchestrationService()
			await service.start(input)
			await service.dispatch("run")
			expect(workers).toHaveLength(1)
			await service.cancel("run", "root")
		},
	)

	it("hands only declared predecessor summaries to the next worker", async () => {
		const { provider, workers } = setup()
		const input = createInput(["a", "b", "c"])
		input.nodes[2].dependsOn = ["a"]
		const service = await provider.getOrchestrationService()
		await service.start(input)
		await service.dispatch("run")
		expect(workers).toHaveLength(2)
		const result = {
			contractVersion: 1,
			status: "completed",
			summary: "upstream result",
			filesRead: [],
			filesChanged: [],
			artifactRefs: [],
			tests: [],
			assumptions: [],
			risks: [],
			openQuestions: [],
			nextActions: [],
		}
		Object.assign(workers[0], {
			clineMessages: [{ type: "say", say: "completion_result", text: JSON.stringify(result) }],
		})
		workers[0].emit(AiCodeOrchestratorEventName.TaskCompleted, workers[0].taskId, { totalTokensIn: 2 })
		await vi.waitFor(() => expect(workers).toHaveLength(3))
		expect(workers[1].options.task).not.toContain("upstream result")
		expect(workers[2].options.task).toContain("upstream result")
		await service.cancel("run", "root")
	})

	it("pins the worker mode and model while reading the latest approval policy", async () => {
		const { provider, workers } = setup()
		const input = createInput(["a", "b"])
		input.nodes[1].mode = "reviewer"
		vi.mocked(provider["resolveOrchestrationRoute"]).mockImplementation(async ({ mode }) => ({
			profileId: "default-id",
			provider: "openrouter",
			modelId: "model-" + mode,
			role: "worker",
			source: "primary",
			resolvedAt: Date.now(),
		}))
		const service = await provider.getOrchestrationService()
		await service.start(input)
		await service.dispatch("run")
		vi.mocked(provider.getState).mockResolvedValue({ ...(await provider.getState()), alwaysAllowReadOnly: false })
		for (const [i, mode] of ["code", "reviewer"].entries()) {
			const view = workers[i].options.provider
			expect(await view.getState()).toMatchObject({
				mode,
				apiConfiguration: { openRouterModelId: "model-" + mode },
				alwaysAllowReadOnly: false,
			})
			expect(view.getCurrentTask()).toBe(workers[i])
			await expect(view.setProviderProfile("other")).rejects.toThrow("fixed")
		}
		await service.cancel("run", "root")
	})
})

it("runs two real Task loops with concurrent manual requests and distinct responses", async () => {
	const { Task: RealTask } = await vi.importActual<typeof import("../../task/Task")>("../../task/Task")
	vi.mocked(Task).mockImplementation((options) => new RealTask(options))
	const storage = await fs.mkdtemp(path.join(os.tmpdir(), "agent-real-"))
	const host = createMockProvider({ alwaysAllowReadOnly: false })
	const root = Object.assign(new EventEmitter(), {
		taskId: "root",
		say: vi.fn(),
		finishOrchestration: vi.fn(),
		getTokenUsage: vi.fn(),
	})
	Object.assign(host.context, { globalStorageUri: { fsPath: storage } })
	Object.assign(host, {
		clineStack: [root],
		updateTaskHistory: vi.fn(async () => []),
		postStateToWebview: vi.fn(async () => {}),
		postStateToWebviewWithoutTaskHistory: vi.fn(async () => {}),
	})
	vi.mocked(host.getState).mockResolvedValue({
		...(await host.getState()),
		mcpEnabled: false,
		autoApprovalEnabled: true,
		alwaysAllowFollowupQuestions: true,
		followupAutoApproveTimeoutMs: 30000,
	})
	const entered: Task[] = [],
		answers: string[] = []
	const loop = vi.spyOn(RealTask.prototype, "recursivelyMakeClineRequests").mockImplementation(async function (
		this: Task,
	) {
		entered.push(this)
		const { response } = await this.ask("tool", JSON.stringify({ tool: "readFile", path: this.taskId }), false)
		answers.push(this.taskId + response)
		if (response === "yesButtonClicked") {
			await this.say("text", "**Inspecting** the selected file")
			const question = JSON.stringify({ question: "Which test?", suggest: [{ answer: "Unit" }] })
			const reply = await this.ask("followup", question, false)
			answers.push(this.taskId + reply.text)
			const decision = await this.ask("mistake_limit_reached", "Repeated call")
			expect(decision.response).toBe("yesButtonClicked")
		}
		await attemptCompletionTool.execute(
			{
				result: JSON.stringify({
					contractVersion: 1,
					status: "completed",
					summary: this.taskId,
					filesRead: [],
					filesChanged: [],
					artifactRefs: [],
					tests: [],
					assumptions: [],
					risks: [],
					openQuestions: [],
					nextActions: [],
				}),
			},
			this,
			{
				askApproval: vi.fn(),
				pushToolResult: vi.fn(),
				handleError: vi.fn(),
				askFinishSubTaskApproval: vi.fn(),
				toolDescription: vi.fn(),
			},
		)
		return true
	})
	const svc = await host.getOrchestrationService()
	try {
		await svc.start(createInput(["a", "b"]))
		await svc.dispatch("run")
		await vi.waitFor(() => expect(entered).toHaveLength(2), { timeout: 4000 })
		expect(host.getCurrentTask()).toBe(root)
		await vi.waitFor(() => expect(entered.every((t) => t.clineMessages.at(-1)?.ask === "tool")).toBe(true))
		await vi.waitFor(() =>
			expect(host.getWorkerOverview()?.nodes.map((n) => n.status)).toEqual(["waiting", "waiting"]),
		)
		const [second, first] = host.getWorkerOverview()!.nodes
		const answer = (n: typeof first, askResponse: "yesButtonClicked" | "noButtonClicked") => ({
			type: "orchestrationWorkerResponse" as const,
			orchestrationRunId: "run",
			orchestrationNodeId: n.id,
			taskId: n.taskId,
			instanceId: n.instanceId,
			messageTs: n.request!.ts,
			askResponse,
		})
		const yes = answer(first, "yesButtonClicked")
		for (const worker of entered) {
			expect(worker.clineMessages[0].text).toContain("Do work")
			expect(worker.clineMessages[0].text).not.toContain("test auto-approval inheritance")
		}
		const compress = { ...yes, askResponse: undefined, messageTs: undefined, workerAction: "condense" as const }
		expect(host.respondToWorker({ ...compress, orchestrationNodeId: second.id })).toBe(false)
		expect(host.respondToWorker({ ...compress, askResponse: "yesButtonClicked" })).toBe(false)
		expect(host.respondToWorker(compress)).toBe(true)
		expect(host.getWorkerOverview()?.nodes.map((n) => n.context?.condense)).toEqual([undefined, "queued"])
		expect(host.getWorkerOverview()?.nodes.map((n) => n.request?.ask)).toEqual(["tool", "tool"])
		expect(host.getChatTask()).toBe(root)
		expect(host.respondToWorker({ ...yes, messageTs: yes.messageTs - 1 })).toBe(false)
		expect(host.respondToWorker({ ...yes, orchestrationNodeId: second.id })).toBe(false)
		expect(host.respondToWorker(yes)).toBe(true)
		expect(host.respondToWorker(yes)).toBe(false)
		await vi.waitFor(() => expect(answers).toEqual([first.taskId! + "yesButtonClicked"]), { timeout: 3000 })
		expect(host.getChatTask()).toBe(root)
		await vi.waitFor(() => expect(host.getWorkerOverview()?.nodes[1].request?.ask).toBe("followup"))
		const followup = host.getWorkerOverview()!.nodes[1]
		expect(followup.activity).toContainEqual(
			expect.objectContaining({ kind: "text", text: "**Inspecting** the selected file" }),
		)
		expect(JSON.stringify(followup.activity)).not.toContain("Which test?")
		const pause = { ...answer(followup, "yesButtonClicked"), askResponse: undefined, pauseWorkerAutoApproval: true }
		expect(host.respondToWorker({ ...pause, orchestrationNodeId: second.id })).toBe(false)
		expect(host.respondToWorker(pause)).toBe(true)
		expect(
			host.respondToWorker({
				...pause,
				pauseWorkerAutoApproval: false,
				askResponse: "messageResponse",
				text: "Integration",
			}),
		).toBe(true)
		await vi.waitFor(() => expect(answers[1]).toBe(first.taskId! + "Integration"))
		await vi.waitFor(() => expect(host.getWorkerOverview()?.nodes[1].request?.ask).toBe("mistake_limit_reached"))
		const paused = host.getWorkerOverview()!.nodes[1]
		expect(host.respondToWorker(answer(paused, "yesButtonClicked"))).toBe(true)
		expect(host.respondToWorker(answer(second, "noButtonClicked"))).toBe(true)
		await vi.waitFor(() => expect(answers[2]).toBe(second.taskId! + "noButtonClicked"), { timeout: 3000 })
		await vi.waitFor(() => expect(host.getChatTask()).toBe(root))
		await vi.waitFor(async () => expect((await svc.getSnapshot("run")).run.status).toBe("completed"))
		expect(root.finishOrchestration).toHaveBeenCalledWith(
			"completion_result",
			expect.stringContaining(first.taskId!),
		)
	} finally {
		await svc.cancel("run", "root")
		loop.mockRestore()
		await fs.rm(storage, { recursive: true, force: true })
	}
}, 20000)

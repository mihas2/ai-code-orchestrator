import { t } from "../../i18n"
import { coordinateIntegration, reviewBlocks, synthesizeSnapshot } from "./reviewIntegration"
import { LogAggregator } from "./logAggregator"
import type {
	ChildEvent,
	ExecutionHandle,
	OrchestrationExecutor,
	OrchestrationNode,
	OrchestrationRun,
	OrchestrationSnapshot,
	StartOrchestrationInput,
	OrchestrationEvent,
	NodeStatus,
	NodeLog,
} from "./types"
import type { OrchestrationPersistence } from "./persistence"
import { validateDag } from "./dag"
import { assertNodeTransition, assertRunTransition } from "./transitions"
import { createBudget, reconcileBudget, reserveBudget, validateUsage } from "./budget"
import { validateReviewOnlyPlan } from "./planner"

export interface OrchestratorAdapters {
	review?: import("./types").ReviewAdapter
	integration?: import("./types").IntegrationAdapter
	synthesis?: import("./types").SynthesisAdapter
	route?: import("./types").RouteCapabilityValidator
	logger?: (
		level: "error",
		entry: {
			event: string
			cycle?: string[]
			runId?: string
			expectedRootTaskId?: string
			actualRootTaskId?: string
		},
	) => void
}

export class OrchestrationOwnershipError extends Error {
	readonly code = "orchestration_run_ownership_denied"
	constructor(readonly runId: string) {
		super("Orchestration run does not belong to the requesting task tree")
		this.name = "OrchestrationOwnershipError"
	}
}

export class DagValidationError extends Error {
	readonly error = "Cyclic dependency detected"
	constructor(readonly cycle: string[]) {
		super("Cyclic dependency detected")
		this.name = "DagValidationError"
	}
}

export interface OrchestratorService {
	start(input: StartOrchestrationInput): Promise<OrchestrationRun>
	dispatch(runId: string): Promise<void>
	handleChildEvent(event: ChildEvent): Promise<void>
	approvePlan(runId: string): Promise<void>
	approveIntegration(runId: string, expectedRootTaskId: string): Promise<void>
	retryNode(runId: string, nodeId: string, expectedRootTaskId: string): Promise<void>
	cancelNode(runId: string, nodeId: string, expectedRootTaskId: string, reason?: string): Promise<void>
	cancel(runId: string, expectedRootTaskId: string, reason?: string): Promise<void>
	pause(runId: string): Promise<void>
	resume(runId: string): Promise<void>
	getSnapshot(runId: string): Promise<OrchestrationSnapshot>
	recover(): Promise<void>
}

const terminalRun = new Set(["completed", "failed", "canceled"])
const terminalNode = new Set<NodeStatus>(["integrated", "failed", "canceled"])

const workerKey = (runId: string, nodeId: string) => JSON.stringify([runId, nodeId])

export class OrchestrationService implements OrchestratorService {
	// The parent stays in its ordinary tool loop. Resolve once the entire batch has
	// settled (including any pending integration approval), never on a single child event.
	private readonly joins = new Map<string, (snapshot: OrchestrationSnapshot) => void>()

	async joinBatch(id: string, rootTaskId: string): Promise<OrchestrationSnapshot> {
		const snapshot = await this.require(id, rootTaskId, true)
		if (!snapshot.run.toolCallId) throw new Error("Not a worker batch")
		if (terminalRun.has(snapshot.run.status)) return snapshot
		if (this.joins.has(id)) throw new Error("Worker batch already has a waiting parent")
		return new Promise((resolve) => this.joins.set(id, resolve))
	}

	private settleBatch(s: OrchestrationSnapshot) {
		if (!s.run.toolCallId || !terminalRun.has(s.run.status)) return
		this.joins.get(s.run.runId)?.(s)
		this.joins.delete(s.run.runId)
	}

	private trimHistory() {
		const completed = [...this.snapshots.values()].filter(
			(s) => terminalRun.has(s.run.status) && !this.joins.has(s.run.runId),
		)
		for (const s of completed.slice(0, -16)) {
			const id = s.run.runId
			this.snapshots.delete(id)
			this.logAggregators.delete(id)
			this.adapters.integration?.forget?.(id)
		}
	}
	private snapshots = new Map<string, OrchestrationSnapshot>()
	private logAggregators = new Map<string, LogAggregator>()
	private handles = new Map<string, ExecutionHandle>()
	private watchdogs = new Map<string, ReturnType<typeof setTimeout>>()
	private readonly completions = new Map<string, Promise<void>>()
	/** Exposed read-only worker registry for lifecycle/recovery diagnostics. */
	getWorkerHandle(runId: string, nodeId: string): ExecutionHandle | undefined {
		return this.handles.get(workerKey(runId, nodeId))
	}

	constructor(
		private readonly persistence: OrchestrationPersistence,
		private readonly executor: OrchestrationExecutor,
		private readonly publish?: (event: OrchestrationEvent) => void | Promise<void>,
		private readonly adapters: OrchestratorAdapters = {},
	) {}

	getLogAggregator(runId: string): LogAggregator {
		let aggregator = this.logAggregators.get(runId)
		if (!aggregator) {
			aggregator = new LogAggregator(runId)
			this.logAggregators.set(runId, aggregator)
		}
		return aggregator
	}

	private recordNodeLog(runId: string, nodeId: string, log: Omit<NodeLog, "nodeId">) {
		this.getLogAggregator(runId).addNodeLog(nodeId, { nodeId, ...log })
	}

	async start(input: StartOrchestrationInput): Promise<OrchestrationRun> {
		this.trimHistory()
		const existing = await this.persistence.load(input.runId)
		if (existing) {
			this.snapshots.set(input.runId, existing)
			this.getLogAggregator(input.runId)
			return existing.run
		}
		validateReviewOnlyPlan(input.goal, input.nodes)
		const issues = validateDag(input.nodes)
		const cycle = issues.find((issue) => issue.code === "cycle")
		if (cycle) {
			this.adapters.logger?.("error", { event: "dag_cycle_detected", cycle: cycle.nodeIds })
			throw new DagValidationError(cycle.nodeIds)
		}
		if (issues.length) throw new Error(`Invalid orchestration plan: ${issues.map((i) => i.code).join(", ")}`)
		const now = input.now ?? Date.now()
		const run: OrchestrationRun = {
			schemaVersion: 1,
			toolCallId: input.toolCallId,
			runId: input.runId,
			rootTaskId: input.rootTaskId,
			status: "planning",
			goal: input.goal,
			planVersion: 1,
			nodeIds: input.nodes.map((n) => n.nodeId),
			settingsSnapshot: input.settings,
			createdAt: now,
			updatedAt: now,
			budget: createBudget(input.settings.maxRunTokens, input.settings.maxRunCost),
			activeNodeIds: [],
			eventSequence: 0,
		}
		// Validate the plan estimate against the run limits, but do not keep that
		// reservation: dispatch reserves each node independently. Retaining both
		// reservations would count the same work twice and reject valid plans.
		if (input.estimatedTokens || input.estimatedCost) {
			reserveBudget(run.budget, input.estimatedTokens, input.estimatedCost)
			reconcileBudget(run.budget, input.estimatedTokens ?? 0, input.estimatedCost ?? 0, {})
		}
		const nodes = input.nodes.map((n) => ({
			...n,
			runId: run.runId,
			dependsOn: n.dependsOn ?? [],
			status: "planned" as const,
			attempt: 0,
			maxAttempts: n.maxAttempts ?? input.settings.maxReworkAttempts + 1,
			artifactRefs: [],
			reviewRefs: [],
			conflictRefs: [],
			timestamps: { planned: now },
		}))
		const snapshot: OrchestrationSnapshot = { run, nodes, events: [], capturedAt: now }
		this.snapshots.set(run.runId, snapshot)
		this.getLogAggregator(run.runId)
		await this.saveEvent(snapshot, "orchestrationStarted", { status: run.status }, `run:${run.runId}:started`)
		if (input.settings.requirePlanApproval) snapshot.pendingApproval = "plan"
		await this.transitionRun(snapshot, "planned", "planReady")

		await this.persist(snapshot)
		return run
	}

	dispatch(id: string) {
		return this.enqueueCompletion(id, () => this.dispatchReady(id))
	}

	private async dispatchReady(id: string) {
		const s = await this.require(id)
		// Dispatch is only valid while planning or executing. In particular, do not
		// redispatch ready-to-integrate nodes after an integration conflict.
		if (
			s.run.cancellationRequested ||
			s.run.status === "paused" ||
			s.run.status === "synthesizing" ||
			terminalRun.has(s.run.status) ||
			s.pendingApproval
		)
			return
		if (s.run.status === "planning") await this.transitionRun(s, "planned", "planReady")
		if (s.run.status === "planned" || s.run.status === "integrating") {
			assertRunTransition(s.run.status, "dispatching")
			s.run.status = "dispatching"
		}
		// Commands and MCP are not restricted to the declared write paths.
		const unbounded = s.run.settingsSnapshot.allowWorkerCommands || s.run.settingsSnapshot.allowWorkerMcp
		const capacity = Math.max(
			0,
			Math.min(s.run.settingsSnapshot.maxParallelWorkers, unbounded ? 1 : (this.executor.maxParallel ?? 1)) -
				s.run.activeNodeIds.length,
		)
		const byId = new Map(s.nodes.map((node) => [node.nodeId, node]))
		const ready = s.nodes.filter(
			(n) =>
				(n.status === "planned" || n.status === "needs_rework") &&
				n.dependsOn.every((d) => byId.get(d)?.status === "integrated"),
		)
		const selected: OrchestrationNode[] = []
		const writeScopes = (node: OrchestrationNode) => {
			const { write, include } = node.inputContract.fileScopes
			if (this.executor.writeScopes) return this.executor.writeScopes(node)
			return write ?? include
		}
		const active = s.nodes.filter((node) => s.run.activeNodeIds.includes(node.nodeId))
		for (const candidate of ready) {
			if (selected.length >= capacity) break
			// Check if candidate's fileScopes overlap with active or already selected nodes
			// Workers in the main repository must not have conflicting write scopes
			const writes = writeScopes(candidate)
			const overlaps = [...active, ...selected].some((other) => {
				const otherWrites = writeScopes(other)
				return this.hasScopeOverlap(writes, otherWrites)
			})
			if (!overlaps) selected.push(candidate)
		}
		for (const n of selected) {
			if (terminalRun.has(s.run.status) || s.run.statusBeforePause) break
			const childLimit = s.run.settingsSnapshot.maxChildTokens
			if (childLimit !== undefined && n.inputContract.tokenBudget > childLimit) {
				await this.failNode(s, n, {
					code: "child_budget_exceeded",
					message: "Child token budget exceeds maxChildTokens",
					recoverable: true,
				})
				continue
			}
			try {
				// Cost data is optional; enforce it only when a provider reports it.
				reserveBudget(s.run.budget, n.inputContract.tokenBudget, 0)
			} catch (error) {
				await this.failNode(
					s,
					n,
					{
						code: "run_budget_exceeded",
						message: error instanceof Error ? error.message : String(error),
						recoverable: false,
					},
					false,
				)
				continue
			}
			assertNodeTransition(n.status, "running")
			n.status = "running"
			delete n.error
			n.attempt++
			n.timestamps.running = Date.now()
			try {
				if (this.adapters.route)
					n.route = await this.adapters.route.resolve({ run: s.run, node: n, attempt: n.attempt })
			} catch (error) {
				if (s.run.cancellationRequested) break
				await this.failNode(s, n, {
					code: "route_rejected",
					message: error instanceof Error ? error.message : String(error),
					recoverable: true,
				})
				continue
			}
			if (s.run.cancellationRequested || terminalRun.has(s.run.status)) break
			s.run.activeNodeIds.push(n.nodeId)
			await this.saveEvent(
				s,
				"nodeStatusChanged",
				{ status: n.status, attempt: n.attempt, route: n.route },
				`node:${id}:${n.nodeId}:${n.attempt}:running`,
			)
			try {
				if (s.run.cancellationRequested) break
				// Pass only integrated, direct predecessors. Never copy a sibling's transcript.
				n.inputContract.dependencySummaries = n.dependsOn.flatMap((nodeId) => {
					const upstream = byId.get(nodeId)
					if (upstream?.status !== "integrated" || !upstream.outputContract) return []
					return [
						{
							nodeId,
							summary: upstream.outputContract.summary.slice(0, 4000),
							artifactRefs: [...upstream.artifactRefs],
						},
					]
				})
				const handle = await this.executor.start({
					run: s.run,
					node: n,
					idempotencyKey: `${id}:${n.nodeId}:${n.attempt}`,
				})
				if (terminalRun.has(s.run.status) || n.status !== "running") {
					if (terminalRun.has(s.run.status)) await handle.cancel("Run stopped during startup")
					await handle.dispose?.()
					continue
				}
				this.handles.set(workerKey(id, n.nodeId), handle)
				this.startWatchdog(s, n, handle)
			} catch (error) {
				if (terminalRun.has(s.run.status)) break
				await this.failNode(s, n, {
					code: "dispatch_failed",
					message: error instanceof Error ? error.message : String(error),
					recoverable: true,
				})
			}
		}
		if (
			s.run.activeNodeIds.length &&
			s.run.status !== "running" &&
			!terminalRun.has(s.run.status) &&
			!s.run.statusBeforePause
		) {
			assertRunTransition(s.run.status, "running")
			s.run.status = "running"
		}
		this.blockFailedDependencies(s)
		// If every selected worker failed to start, no completion will wake the remaining queue.
		if (
			s.run.toolCallId &&
			!s.run.activeNodeIds.length &&
			selected.length &&
			selected.every((n) => n.status === "failed") &&
			ready.some((n) => n.status === "planned")
		) {
			await this.dispatchReady(id)
			return
		}
		// If another sibling finishes after a cancellation, full synthesis is
		// impossible. Close the run once all independent work has drained.
		if (
			!terminalRun.has(s.run.status) &&
			s.nodes.some((n) => n.status === "canceled") &&
			s.nodes.every((n) => terminalNode.has(n.status) || n.status === "blocked")
		) {
			if (s.run.toolCallId) {
				s.run.status = "canceled"
				await this.saveEvent(s, "nodeReport", { status: "canceled" }, "batch:" + id + ":drained")
				await this.persist(s)
			} else await this.cancel(id, s.run.rootTaskId)
			return
		}
		// A failed node can leave an otherwise live DAG with no worker to prompt the parent.
		const failures = s.nodes.filter((node) => node.status === "failed")
		if (
			failures.length &&
			!s.run.activeNodeIds.length &&
			!terminalRun.has(s.run.status) &&
			!s.pendingApproval &&
			s.nodes.every((node) => terminalNode.has(node.status) || node.status === "blocked")
		) {
			// A native tool returns the failure to its caller, which decides whether to retry.
			if (s.run.toolCallId) s.run.status = "failed"
			await this.saveEvent(
				s,
				"orchestrationError",
				{ status: "workers_failed", nodeIds: failures.map((node) => node.nodeId) },
				"workers-failed:" + JSON.stringify(failures.map((node) => [node.nodeId, node.attempt])),
			)
		}
		await this.persist(s)
	}

	// Serialize completion and approval per run so simultaneous workers cannot apply the same patch twice.
	private async enqueueCompletion(id: string, operation: () => Promise<void>) {
		const previous = this.completions.get(id) ?? Promise.resolve()
		const current = previous.then(operation, operation)
		this.completions.set(id, current)
		try {
			await current
		} finally {
			if (this.completions.get(id) === current) this.completions.delete(id)
		}
	}

	handleChildEvent(e: ChildEvent) {
		return this.enqueueCompletion(e.runId, () => this.processChildEvent(e))
	}

	/** Resume the selected native call only. A recorded result must not start another worker. */
	async resumeBatch(id: string, rootTaskId: string) {
		await this.enqueueCompletion(id, async () => {
			const s = await this.require(id, rootTaskId, true)
			if (!s.run.toolCallId || terminalRun.has(s.run.status)) return
			if (s.run.status === "paused") {
				s.run.status = s.run.statusBeforePause ?? "running"
				delete s.run.statusBeforePause
			}
			if (s.run.status === "planning" && s.run.settingsSnapshot.requirePlanApproval) {
				s.pendingApproval = "plan"
				await this.transitionRun(s, "planned", "planReady")
			}
			if (s.pendingApproval === "plan") return
			if (s.pendingApproval === "integration" && this.adapters.integration) {
				for (const node of s.nodes) {
					if (node.status !== "ready_to_integrate") continue
					const artifacts = this.nodeArtifacts(s, node)
					const checked = await this.adapters.integration
						.check({ run: s.run, node, artifacts })
						.catch(() => undefined)
					if (!checked?.safe || !checked.alreadyApplied) continue
					s.integrationResults = [
						...(s.integrationResults ?? []),
						{
							nodeId: node.nodeId,
							status: "integrated",
							artifactRefs: [...node.artifactRefs],
							conflictRefs: [],
						},
					]
					await this.markIntegrated(s, node)
				}
				if (!s.nodes.some((n) => n.status === "ready_to_integrate")) delete s.pendingApproval
			}
			for (const n of s.nodes) {
				if (n.status === "running" && !this.getWorkerHandle(id, n.nodeId)) {
					const handle = await this.executor.recover?.(s.run, n)
					if (handle) {
						this.handles.set(workerKey(id, n.nodeId), handle)
						this.startWatchdog(s, n, handle)
						continue
					}
					await this.failNode(s, n, {
						code: "recovery_unavailable",
						message: t("common:workerSafety.interrupted"),
						recoverable: true,
					})
				} else if (n.status === "awaiting_review") {
					if (n.outputContract && this.adapters.review && s.run.settingsSnapshot.reviewPolicy !== "off") {
						try {
							await this.reviewNode(s, n)
						} catch (cause) {
							await this.failNode(
								s,
								n,
								{ code: "review_failed", message: String(cause), recoverable: true },
								false,
							)
						}
					} else if (n.outputContract) n.status = "ready_to_integrate"
					else
						await this.failNode(
							s,
							n,
							{
								code: "missing_review_input",
								message: t("common:workerSafety.interrupted"),
								recoverable: true,
							},
							false,
						)
				}
			}
			s.run.activeNodeIds = s.nodes.filter((n) => n.status === "running").map((n) => n.nodeId)
			if (s.run.status === "synthesizing") s.run.status = "integrating"
			this.blockFailedDependencies(s)
			if (!s.pendingApproval) await this.finishIfReady(s)
			await this.persist(s)
			if (!terminalRun.has(s.run.status)) await this.dispatchReady(id)
		})
	}
	private async processChildEvent(e: ChildEvent) {
		const s = await this.require(e.runId),
			n = s.nodes.find((x) => x.nodeId === e.nodeId)
		if (!n) throw new Error("Unknown orchestration node")
		if (e.attempt !== undefined && n.attempt !== e.attempt) return
		if (s.events.some((x) => x.idempotencyKey === e.idempotencyKey)) return
		if (terminalRun.has(s.run.status) || n.status !== "running") return
		const completion = e.status === "integrated" || e.status === "ready_to_integrate"
		// Reviewer findings are the answer to the coordinator, not orders to run the reviewer again.
		const requiresReview =
			!!this.adapters.review &&
			s.run.settingsSnapshot.reviewPolicy !== "off" &&
			!(s.run.toolCallId && n.mode === "reviewer")
		const requiresIntegration = !!this.adapters.integration || s.run.settingsSnapshot.requireIntegrationApproval
		let reportedStatus = e.status
		let error = e.error
		if (completion) {
			if (
				s.run.toolCallId &&
				e.result?.status === "partial" &&
				!e.result.filesChanged.length &&
				!e.artifacts?.length
			) {
				// A diagnostic with open questions is useful evidence. Never integrate unfinished patches.
				reportedStatus = "integrated"
			} else if (e.result && e.result.status !== "completed") {
				reportedStatus = "failed"
				error = { code: `worker_${e.result.status}`, message: e.result.summary, recoverable: true }
			} else if (requiresReview && !e.result) {
				reportedStatus = "failed"
				error = { code: "missing_review_input", message: "Review requires a worker result", recoverable: true }
			} else if (requiresReview) reportedStatus = "awaiting_review"
			else if (requiresIntegration) reportedStatus = "ready_to_integrate"
		}
		const limits = s.run.settingsSnapshot
		const used = e.usage
		if (
			used &&
			completion &&
			((limits.maxChildTokens !== undefined &&
				(used.inputTokens ?? 0) +
					(used.outputTokens ?? 0) +
					(used.cachedInputTokens ?? 0) +
					(used.reasoningTokens ?? 0) >
					limits.maxChildTokens) ||
				(limits.maxChildCost !== undefined && used.cost !== undefined && used.cost > limits.maxChildCost))
		) {
			reportedStatus = "failed"
			error = { code: "child_budget_exceeded", message: t("common:workerSafety.budget"), recoverable: false }
		}
		this.clearWatchdog(workerKey(s.run.runId, n.nodeId))
		assertNodeTransition(n.status, reportedStatus)
		const reserved = n.inputContract.tokenBudget
		n.status = reportedStatus
		n.timestamps[reportedStatus] = Date.now()
		if (e.result) {
			// Only the executor can register patches. Never resolve a path supplied in model output.
			const artifacts = e.artifacts ?? []
			n.artifactRefs = artifacts.map((a) => a.ref)
			n.outputContract = { ...e.result, artifactRefs: n.artifactRefs }
			if (artifacts.length) s.artifacts = [...(s.artifacts ?? []), ...artifacts]
		}
		if (error) n.error = error
		if (completion && reportedStatus !== "failed")
			this.recordNodeLog(e.runId, e.nodeId, {
				status: "completed",
				timestamp: Date.now(),
				stdout: e.stdout,
				stderr: e.stderr,
			})
		else if (reportedStatus === "failed")
			this.recordNodeLog(e.runId, e.nodeId, {
				status: "failed",
				timestamp: Date.now(),
				error: error?.message,
				stdout: e.stdout,
				stderr: e.stderr,
			})
		if (e.usage) {
			n.usage = Object.fromEntries(
				Object.entries(e.usage).map(([key, value]) => [
					key,
					typeof value === "number" ? validateUsage(value) : value,
				]),
			) as typeof e.usage
		}
		if (e.usage) reconcileBudget(s.run.budget, reserved, 0, n.usage ?? {})
		else reconcileBudget(s.run.budget, reserved, 0, {})
		s.run.activeNodeIds = s.run.activeNodeIds.filter((x) => x !== n.nodeId)
		const finished = this.getWorkerHandle(e.runId, e.nodeId)
		this.handles.delete(workerKey(e.runId, e.nodeId))
		// Do not release the checkout until its patch reference is durable.
		if (finished?.dispose) {
			let recorded = false
			try {
				if (n.artifactRefs.length) {
					await this.persist(s)
					recorded = true
				}
			} finally {
				await finished.dispose(recorded).catch(() => console.warn("Worker cleanup failed"))
			}
		}
		const usedTokens =
			s.run.budget.used.inputTokens +
			s.run.budget.used.cachedInputTokens +
			s.run.budget.used.outputTokens +
			s.run.budget.used.reasoningTokens
		if (
			(s.run.budget.tokenLimit !== undefined && usedTokens > s.run.budget.tokenLimit) ||
			(s.run.budget.costLimit !== undefined &&
				n.usage?.cost !== undefined &&
				(s.run.budget.used.cost ?? 0) > s.run.budget.costLimit)
		) {
			s.run.status = "failed"
			s.run.error = {
				code: "budget_exceeded",
				message: "Reported usage exceeded the hard run budget",
				recoverable: false,
			}
			await this.stopWorkers(s, "Budget exceeded")
			await this.saveEvent(
				s,
				"orchestrationError",
				{ status: "failed", error: s.run.error },
				`run:${s.run.runId}:budget-exceeded`,
			)
			await this.persist(s)
			return
		}
		await this.saveEvent(
			s,
			"nodeStatusChanged",
			{ nodeId: n.nodeId, status: reportedStatus, result: n.outputContract, error },
			e.idempotencyKey,
		)
		if (reportedStatus === "awaiting_review" && this.adapters.review && n.outputContract) {
			try {
				await this.reviewNode(s, n)
			} catch (cause) {
				if (!terminalRun.has(s.run.status))
					await this.failNode(
						s,
						n,
						{
							code: "review_failed",
							message: cause instanceof Error ? cause.message : String(cause),
							recoverable: true,
						},
						false,
					)
			}
		}
		this.blockFailedDependencies(s)
		await this.finishIfReady(s)
		await this.persist(s)
		if (!terminalRun.has(s.run.status) && s.run.status !== "paused") await this.dispatchReady(e.runId)
	}

	async approvePlan(id: string) {
		const s = await this.require(id)
		if (s.pendingApproval !== "plan" || s.run.status !== "planned") throw new Error("Plan is not awaiting approval")
		delete s.pendingApproval
		await this.persist(s)
		await this.dispatch(id)
	}
	approveIntegration(id: string, expectedRootTaskId: string, expectedSequence?: number) {
		return this.enqueueCompletion(id, async () => {
			const s = await this.require(id, expectedRootTaskId, true)
			if (expectedSequence !== undefined && s.run.eventSequence !== expectedSequence)
				throw new Error("Stale integration approval")
			if (!this.adapters.integration && s.nodes.some((node) => node.status === "ready_to_integrate"))
				throw new Error("No integration adapter is configured")
			if (s.pendingApproval !== "integration" || terminalRun.has(s.run.status) || s.run.status === "paused")
				throw new Error("Integration is not awaiting approval")
			delete s.pendingApproval
			await this.finishIfReady(s, true)
			await this.persist(s)
			await this.dispatchReady(id)
		})
	}
	async reviewNodeById(id: string, nid: string) {
		const s = await this.require(id)
		const n = s.nodes.find((x) => x.nodeId === nid)
		if (!n || n.status !== "awaiting_review") throw new Error("Node is not awaiting review")
		await this.reviewNode(s, n)
		await this.finishIfReady(s)
		await this.persist(s)
		await this.dispatch(id)
	}

	async retryNode(id: string, nid: string, expectedRootTaskId: string) {
		const s = await this.require(id, expectedRootTaskId, true),
			n = s.nodes.find((x) => x.nodeId === nid)
		if (
			!n ||
			(n.status !== "failed" && n.status !== "needs_rework") ||
			n.attempt >= n.maxAttempts ||
			terminalRun.has(s.run.status)
		)
			throw new Error("Node cannot be retried or reworked")
		this.requeue(s, [n])
		await this.persist(s)
		await this.dispatch(id)
	}

	// Explicit Resume retries the failed batch once, preserving integrated results and usage.
	async retryFailedWorkers(id: string, expectedRootTaskId: string) {
		await this.enqueueCompletion(id, async () => {
			const s = await this.require(id, expectedRootTaskId, true)
			if (terminalRun.has(s.run.status) || s.run.activeNodeIds.length || s.pendingApproval) return
			const failed = s.nodes.filter((node) => node.status === "failed")
			if (!failed.length) return
			if (failed.some((node) => !node.error?.recoverable || node.attempt >= node.maxAttempts))
				throw new Error("Worker retry unavailable or limit reached. Send a new instruction to replan.")
			this.requeue(s, failed)
			await this.persist(s)
			await this.dispatchReady(id)
		})
	}

	private requeue(s: OrchestrationSnapshot, nodes: OrchestrationNode[]) {
		for (const node of nodes) {
			node.status = "planned"
			delete node.error
			delete node.timestamps.failed
		}
		// A retry can unblock a whole chain, including nodes listed before their dependencies.
		for (const dependent of s.nodes)
			if (dependent.status === "blocked") {
				dependent.status = "planned"
				delete dependent.timestamps.blocked
			}
		this.blockFailedDependencies(s)
	}

	cancelNode(id: string, nodeId: string, expectedRootTaskId: string, reason?: string) {
		return this.enqueueCompletion(id, () => this.stopNode(id, nodeId, expectedRootTaskId, reason))
	}

	private async stopNode(id: string, nodeId: string, expectedRootTaskId: string, reason?: string) {
		const s = await this.require(id, expectedRootTaskId, true)
		const n = s.nodes.find((node) => node.nodeId === nodeId)
		if (!n) throw new Error("Unknown orchestration node")
		if (terminalRun.has(s.run.status) || terminalNode.has(n.status)) return
		if (n.status === "running") {
			const key = workerKey(id, nodeId)
			const handle = this.handles.get(key)
			if (!handle) throw new Error("Node execution is not available for cancellation")
			try {
				await handle.cancel(reason ?? "Canceled")
			} catch (error) {
				console.warn("Worker stop failed", error)
			}
			if (n.status !== "running") return
			this.clearWatchdog(key)
			this.handles.delete(key)
			await handle.dispose?.().catch((error) => console.warn("Worker cleanup failed", error))
			if (terminalRun.has(s.run.status)) return
			reconcileBudget(s.run.budget, n.inputContract.tokenBudget, 0, {})
		} else if (n.status !== "planned" && n.status !== "needs_rework") {
			throw new Error("Node cannot be canceled in its current state")
		}
		n.status = "canceled"
		n.timestamps.canceled = Date.now()
		n.error = { code: "canceled", message: reason ?? "Canceled", recoverable: false }
		s.run.activeNodeIds = s.run.activeNodeIds.filter((id) => id !== nodeId)
		this.blockFailedDependencies(s)
		const hasWork = s.nodes.some((node) => !terminalNode.has(node.status) && node.status !== "blocked")
		if (!s.run.activeNodeIds.length && !hasWork) {
			assertRunTransition(s.run.status, "canceled")
			s.run.status = "canceled"
			s.run.cancellationRequested = true
		}
		// Publish only after the run summary and dependent nodes agree with the canceled node.
		await this.saveEvent(
			s,
			"nodeStatusChanged",
			{ nodeId, status: "canceled" },
			`node:${id}:${nodeId}:${n.attempt}:canceled`,
		)
		await this.persist(s)
		if (!terminalRun.has(s.run.status)) await this.dispatchReady(id)
	}
	async cancel(id: string, expectedRootTaskId: string, reason?: string) {
		const s = await this.require(id, expectedRootTaskId, true)
		if (terminalRun.has(s.run.status)) return
		s.run.cancellationRequested = true
		s.run.status = "canceled"
		s.run.error = { code: "canceled", message: reason ?? "Canceled", recoverable: false }
		await this.stopWorkers(s, reason)
		await this.saveEvent(s, "orchestrationError", { status: "canceled", reason }, `run:${id}:canceled`)
		await this.persist(s)
	}
	private async stopWorkers(s: OrchestrationSnapshot, reason?: string) {
		const handles: ExecutionHandle[] = []
		for (const nodeId of s.run.activeNodeIds) {
			const key = workerKey(s.run.runId, nodeId)
			this.clearWatchdog(key)
			const handle = this.handles.get(key)
			if (handle) handles.push(handle)
			this.handles.delete(key)
		}
		s.run.activeNodeIds = []
		s.run.budget.reservedTokens = 0
		s.run.budget.reservedCost = 0
		for (const n of s.nodes) if (!terminalNode.has(n.status)) n.status = "canceled"
		const stopped = await Promise.allSettled(
			handles.map(async (handle) => {
				try {
					await handle.cancel(reason)
				} finally {
					await handle.dispose?.()
				}
			}),
		)
		if (stopped.some((item) => item.status === "rejected") && s.run.error)
			s.run.error.message += " (worker cleanup failed)"
	}
	async pause(id: string) {
		const s = await this.require(id)
		if (terminalRun.has(s.run.status) || s.run.status === "paused") return
		s.run.statusBeforePause = s.run.status
		s.run.status = "paused"
		await this.saveEvent(s, "orchestrationPaused", {}, `run:${id}:paused`)
		await this.persist(s)
	}
	async resume(id: string) {
		const s = await this.require(id)
		if (s.run.status !== "paused") throw new Error("Run is not paused")
		s.run.status = s.run.statusBeforePause ?? "planned"
		delete s.run.statusBeforePause
		await this.finishIfReady(s)
		await this.persist(s)
		await this.dispatch(id)
	}
	async getSnapshot(id: string) {
		return this.require(id)
	}
	async recover() {
		for (const s of await this.persistence.scanRecoverable()) {
			try {
				if (!s?.run?.runId || !Array.isArray(s.nodes))
					throw new Error("Invalid persisted orchestration snapshot")
				this.snapshots.set(s.run.runId, s)
				for (const n of s.nodes)
					if (n.status === "running" && !this.handles.has(workerKey(s.run.runId, n.nodeId))) {
						const h = await this.executor.recover?.(s.run, n)
						if (h) {
							this.handles.set(workerKey(s.run.runId, n.nodeId), h)
							this.startWatchdog(s, n, h)
						} else
							await this.failNode(s, n, {
								code: "recovery_unavailable",
								message: "Child execution cannot be recovered",
								recoverable: true,
							})
					}
				await this.dispatch(s.run.runId)
			} catch {
				// A malformed run must not prevent other persisted runs from recovering.
				continue
			}
		}
	}

	private startWatchdog(s: OrchestrationSnapshot, n: OrchestrationNode, handle: ExecutionHandle) {
		this.clearWatchdog(workerKey(s.run.runId, n.nodeId))
		const timeoutMs = s.run.settingsSnapshot.timeoutMs
		if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return
		const started = Date.now()
		const check = async () => {
			this.watchdogs.delete(workerKey(s.run.runId, n.nodeId))
			if (n.status !== "running" || !s.run.activeNodeIds.includes(n.nodeId)) return
			if (this.getWorkerHandle(s.run.runId, n.nodeId) !== handle) return
			const idleMs = handle.idleMs ?? Date.now() - started - (handle.pausedMs ?? 0)
			const remaining = timeoutMs - idleMs
			if (remaining > 0) {
				this.watchdogs.set(workerKey(s.run.runId, n.nodeId), setTimeout(check, Math.max(remaining, 100)))
				return
			}
			try {
				console.warn("[Orchestration] Worker inactivity timeout", {
					runId: s.run.runId,
					nodeId: n.nodeId,
					taskId: handle.taskId,
					idleMs,
					timeoutMs,
				})
				await handle.cancel("orchestration timeout")
				if (this.getWorkerHandle(s.run.runId, n.nodeId) !== handle) return
				await handle.dispose?.()
				this.handles.delete(workerKey(s.run.runId, n.nodeId))
				await this.failNode(s, n, {
					code: "timeout",
					message: `Worker stopped after ${timeoutMs} ms without activity`,
					recoverable: true,
				})
				this.blockFailedDependencies(s)
				await this.persist(s)
				await this.dispatch(s.run.runId)
			} catch (error) {
				s.run.status = "failed"
				s.run.error = {
					code: "watchdog_failed",
					message: error instanceof Error ? error.message : String(error),
					recoverable: false,
				}
				await this.stopWorkers(s, "watchdog_failed")
				await this.persist(s)
			}
		}
		const timer = setTimeout(check, timeoutMs)
		this.watchdogs.set(workerKey(s.run.runId, n.nodeId), timer)
	}
	private clearWatchdog(nodeId: string) {
		const timer = this.watchdogs.get(nodeId)
		if (timer) clearTimeout(timer)
		this.watchdogs.delete(nodeId)
	}
	private async failNode(
		s: OrchestrationSnapshot,
		n: OrchestrationNode,
		error: OrchestrationNode["error"],
		releaseReservation = true,
	) {
		this.clearWatchdog(workerKey(s.run.runId, n.nodeId))
		n.status = "failed"
		n.error = error
		n.timestamps.failed = Date.now()
		this.recordNodeLog(s.run.runId, n.nodeId, {
			status: "failed",
			timestamp: n.timestamps.failed,
			error: error?.message,
		})
		s.run.activeNodeIds = s.run.activeNodeIds.filter((x) => x !== n.nodeId)
		if (releaseReservation) reconcileBudget(s.run.budget, n.inputContract.tokenBudget, 0, {})
		await this.saveEvent(
			s,
			"nodeStatusChanged",
			{ nodeId: n.nodeId, status: n.status, error },
			`node:${n.runId}:${n.nodeId}:${n.attempt}:failed`,
		)
	}
	private blockFailedDependencies(s: OrchestrationSnapshot) {
		const unavailable = new Set(
			s.nodes.filter((n) => ["failed", "blocked", "canceled"].includes(n.status)).map((n) => n.nodeId),
		)
		let changed = true
		while (changed && unavailable.size) {
			changed = false
			for (const n of s.nodes) {
				if (n.status !== "planned" || !n.dependsOn.some((id) => unavailable.has(id))) continue
				n.status = "blocked"
				n.timestamps.blocked = Date.now()
				unavailable.add(n.nodeId)
				changed = true
				this.recordNodeLog(s.run.runId, n.nodeId, {
					status: "rejected",
					timestamp: n.timestamps.blocked,
					reason: "Blocked by failed dependency",
				})
			}
		}
	}
	private nodeArtifacts(s: OrchestrationSnapshot, n: OrchestrationNode) {
		return n.artifactRefs.map((ref) => {
			const descriptor = s.artifacts?.find(
				(a) => a.ref === ref && a.runId === s.run.runId && a.nodeId === n.nodeId && a.attempt === n.attempt,
			)
			return descriptor ?? { ref, path: ref, preserved: false }
		})
	}

	private async reviewNode(s: OrchestrationSnapshot, n: OrchestrationNode) {
		if (!this.adapters.review || !n.outputContract || s.run.settingsSnapshot.reviewPolicy === "off") return

		if (s.run.status === "running" && !s.run.activeNodeIds.length) {
			assertRunTransition(s.run.status, "reviewing")
			s.run.status = "reviewing"
		}
		const artifacts = this.nodeArtifacts(s, n)
		const result = await this.adapters.review.review({
			run: s.run,
			node: n,
			result: n.outputContract,
			artifacts,
			idempotencyKey: `review:${s.run.runId}:${n.nodeId}:${n.attempt}`,
		})
		if (terminalRun.has(s.run.status)) return
		s.findings = [...(s.findings ?? []), ...result.findings]
		n.reviewRefs.push(...result.findings.map((f) => f.id))
		for (const finding of result.findings)
			await this.saveEvent(
				s,
				"reviewFinding",
				{ nodeId: n.nodeId, finding },
				`finding:${s.run.runId}:${n.nodeId}:${finding.id}`,
			)
		// A worker's own findings are evidence for the coordinator, not an independent review.
		const findings = s.run.toolCallId
			? result.findings.filter((f) => f.provenance.source !== "worker")
			: result.findings
		if (reviewBlocks({ policy: s.run.settingsSnapshot.reviewPolicy, findings })) {
			if (s.run.toolCallId || n.attempt >= n.maxAttempts)
				return this.failNode(
					s,
					n,
					{
						code: s.run.toolCallId ? "review_blocked" : "review_rework_exhausted",
						message: s.run.toolCallId
							? "Review findings require a coordinator decision"
							: "Review findings exceed the bounded rework limit",
						recoverable: false,
					},
					false,
				)
			assertNodeTransition(n.status, "needs_rework")
			n.status = "needs_rework"
			n.timestamps.needs_rework = Date.now()
			n.error = {
				code: "review_findings",
				message: result.findings.map((f) => f.message).join("; "),
				recoverable: true,
			}
			if (s.run.status === "reviewing") {
				assertRunTransition(s.run.status, "reworking")
				s.run.status = "reworking"
			}
		} else {
			assertNodeTransition(n.status, "ready_to_integrate")
			n.status = "ready_to_integrate"
			n.timestamps.ready_to_integrate = Date.now()

			if (s.run.status === "reviewing") {
				assertRunTransition(s.run.status, "integrating")
				s.run.status = "integrating"
			}
		}
	}
	private async markIntegrated(s: OrchestrationSnapshot, node: OrchestrationNode) {
		assertNodeTransition(node.status, "integrated")
		node.status = "integrated"
		node.timestamps.integrated = Date.now()
		await this.saveEvent(
			s,
			"nodeStatusChanged",
			{ nodeId: node.nodeId, status: node.status },
			`node:${s.run.runId}:${node.nodeId}:${node.attempt}:integrated`,
		)
	}
	private async finishIfReady(s: OrchestrationSnapshot, approved = false) {
		if (
			!s.nodes.length ||
			terminalRun.has(s.run.status) ||
			s.run.status === "paused" ||
			s.pendingApproval === "plan"
		)
			return
		// Shared workers write directly. An isolated worker can also return just a report.
		// In both cases there is no patch to approve or Git operation to run.
		for (const node of s.nodes) {
			if (node.status !== "ready_to_integrate") continue
			const reportOnly =
				node.workspaceMode === "isolated" &&
				node.outputContract?.status === "completed" &&
				node.outputContract.filesChanged.length === 0 &&
				node.artifactRefs.length === 0
			if (node.workspaceMode !== "shared" && !reportOnly) continue
			await this.markIntegrated(s, node)
		}
		const ready = s.nodes.filter((n) => n.status === "ready_to_integrate")
		if (!ready.length && !s.nodes.every((n) => n.status === "integrated")) return
		// Approval covers only the nodes ready at this point. Later completions need another approval.
		if (
			ready.length &&
			(s.pendingApproval === "integration" || s.run.settingsSnapshot.requireIntegrationApproval) &&
			!approved
		) {
			s.pendingApproval = "integration"
			await this.saveEvent(
				s,
				"nodeReport",
				{ pendingApproval: "integration", nodeIds: ready.map((n) => n.nodeId) },
				`approval:${s.run.runId}:${s.run.eventSequence}`,
			)
			return
		}
		// A review-only service exposes ready nodes to its caller without applying artifacts.
		if (ready.length && !this.adapters.integration) return
		if (s.run.status !== "integrating") {
			assertRunTransition(s.run.status, "integrating")
			s.run.status = "integrating"
		}
		if (this.adapters.integration) {
			for (const n of ready) {
				if (terminalRun.has(s.run.status)) return
				// Claim the current revision before Git side effects. Keep approval pending
				// on disk until the corresponding result has been persisted.
				if (n.artifactRefs.length) {
					if (approved) s.pendingApproval = "integration"
					await this.writeSnapshot(s)
					if (approved) delete s.pendingApproval
					if (terminalRun.has(s.run.status)) return
				}
				const result = await coordinateIntegration({
					run: s.run,
					node: n,
					artifacts: this.nodeArtifacts(s, n),
					adapter: this.adapters.integration,
					approved: true,
				})
				if (terminalRun.has(s.run.status)) return
				s.integrationResults = [...(s.integrationResults ?? []), result]
				if (result.status !== "integrated") {
					s.pendingApproval = "integration"
					n.conflictRefs.push(...result.conflictRefs)
					s.conflicts = [
						...(s.conflicts ?? []),
						{
							id: `conflict:${s.run.runId}:${n.nodeId}:${n.attempt}`,
							kind: result.conflictRefs.includes("base_revision") ? "base_revision" : "adapter",
							paths: result.conflictRefs
								.filter((ref) => ref.startsWith("path:"))
								.map((ref) => ref.slice(5)),
							nodeIds: [n.nodeId],
							artifactRefs: [...n.artifactRefs],
							message: result.message ?? "Integration conflict",
							detectedAt: Date.now(),
						},
					]
					await this.saveEvent(
						s,
						"conflictDetected",
						{ nodeId: n.nodeId, result },
						`integration:${s.run.runId}:${n.nodeId}:conflict:${s.run.eventSequence}`,
					)
					return
				}
				n.artifactRefs = result.artifactRefs
				await this.markIntegrated(s, n)
			}
		}
		// Integration unlocks successors immediately. Only synthesis needs the entire DAG.
		if (!s.nodes.every((n) => n.status === "integrated")) return
		assertRunTransition(s.run.status, "synthesizing")
		s.run.status = "synthesizing"
		const synthesis = await synthesizeSnapshot(s, this.adapters.synthesis)
		if (s.run.cancellationRequested) return
		s.synthesis = synthesis
		if (s.synthesis.status !== "completed") {
			s.run.status = "failed"
			s.run.error = { code: "synthesis_failed", message: s.synthesis.summary, recoverable: true }
			return
		}
		assertRunTransition(s.run.status, "completed")
		s.run.status = "completed"
		await this.saveEvent(s, "orchestrationCompleted", { synthesis: s.synthesis }, `run:${s.run.runId}:completed`)
	}
	private async transitionRun(
		s: OrchestrationSnapshot,
		to: OrchestrationRun["status"],
		type: OrchestrationEvent["type"],
	) {
		assertRunTransition(s.run.status, to)
		s.run.status = to
		await this.saveEvent(s, type, { status: to }, `run:${s.run.runId}:${type}`)
	}
	private async saveEvent(
		s: OrchestrationSnapshot,
		type: OrchestrationEvent["type"],
		payload: Record<string, unknown>,
		key: string,
	) {
		if (s.events.some((e) => e.idempotencyKey === key)) return
		const event: OrchestrationEvent = {
			eventId: key,
			idempotencyKey: key,
			runId: s.run.runId,
			sequence: ++s.run.eventSequence,
			timestamp: Date.now(),
			type,
			payload,
		}
		s.events.push(event)
		if (s.events.length > 1000) s.events.splice(0, s.events.length - 1000)
		await this.writeSnapshot(s, event)
		try {
			await this.publish?.(event)
		} finally {
			this.settleBatch(s)
		}
	}
	private readonly writes = new WeakMap<OrchestrationSnapshot, Promise<void>>()
	private async writeSnapshot(s: OrchestrationSnapshot, event?: OrchestrationEvent) {
		// Freeze event contents now. Only inherit the revision from our own preceding write.
		const copy = structuredClone(s)
		const previous = this.writes.get(s) ?? Promise.resolve()
		const write = previous.then(async () => {
			if (s.storageRevision) copy.storageRevision = s.storageRevision
			await this.saveWithRetry(s, copy, event)
			if (copy.storageRevision) s.storageRevision = copy.storageRevision
		})
		this.writes.set(s, write)
		try {
			await write
		} finally {
			if (this.writes.get(s) === write) this.writes.delete(s)
		}
	}
	private async saveWithRetry(s: OrchestrationSnapshot, copy: OrchestrationSnapshot, event?: OrchestrationEvent) {
		// Reuse the same event key on retry. Never repeat an executor or Git operation.
		try {
			await this.persistence.save(copy, event)
			return
		} catch {
			this.adapters.logger?.("error", { event: "snapshot_retry", runId: s.run.runId })
		}
		try {
			await this.persistence.save(copy, event)
		} catch (error) {
			if (!s.run.toolCallId) throw error
			s.run.status = "failed"
			s.run.error = { code: "persistence_failed", message: t("common:workerSafety.storage"), recoverable: true }
			await this.stopWorkers(s, s.run.error.message)
			this.settleBatch(s)
			throw error
		}
	}
	private async persist(s: OrchestrationSnapshot) {
		s.run.updatedAt = Date.now()
		s.capturedAt = Date.now()
		await this.writeSnapshot(s)
		this.settleBatch(s)
	}
	private async require(id: string, expectedRootTaskId?: string, enforceOwnership = false) {
		let s = this.snapshots.get(id)
		if (!s) {
			s = await this.persistence.load(id)
			if (s) this.snapshots.set(id, s)
		}
		if (!s) throw new Error("Unknown orchestration run")
		if (enforceOwnership && (!expectedRootTaskId || s.run.rootTaskId !== expectedRootTaskId)) {
			this.adapters.logger?.("error", {
				event: "orchestration_run_ownership_denied",
				runId: id,
				expectedRootTaskId,
				actualRootTaskId: s.run.rootTaskId,
			})
			throw new OrchestrationOwnershipError(id)
		}
		return s
	}

	/**
	 * Check if two sets of file scopes overlap.
	 * Scopes overlap if any path in one set is a prefix of or equal to any path in the other set.
	 */
	private hasScopeOverlap(scopes1: string[], scopes2: string[]): boolean {
		for (const scope1 of scopes1) {
			for (const scope2 of scopes2) {
				if (this.pathsOverlap(scope1, scope2)) {
					return true
				}
			}
		}
		return false
	}

	/**
	 * Check if two file paths overlap (one is a prefix of the other or they are equal).
	 * Special case: "." overlaps with everything.
	 */
	private pathsOverlap(path1: string, path2: string): boolean {
		// Treat each glob as a claim on its static directory prefix.
		const prefix = (scope: string) => {
			const parts = scope
				.replaceAll("\\", "/")
				.split("/")
				.filter((p) => p && p !== ".")
			const wildcard = parts.findIndex((p) => /[!*?\[\]{}()]/.test(p))
			return (wildcard < 0 ? parts : parts.slice(0, wildcard)).join("/") || "."
		}
		const norm1 = prefix(path1)
		const norm2 = prefix(path2)

		// "." overlaps with everything
		if (norm1 === "." || norm2 === ".") return true

		// Exact match
		if (norm1 === norm2) return true

		// One path is a prefix of the other
		return norm1.startsWith(norm2 + "/") || norm2.startsWith(norm1 + "/")
	}
}

import { z } from "zod"
import type { OrchestrationEvent, OrchestrationSnapshot } from "./types"
export interface GlobalStateLike {
	get<T>(key: string, defaultValue?: T): T | undefined
	update(key: string, value: unknown): Thenable<void> | Promise<void>
}
export interface OrchestrationPersistence {
	load(runId: string): Promise<OrchestrationSnapshot | undefined>
	save(snapshot: OrchestrationSnapshot, event?: OrchestrationEvent): Promise<void>
	scanRecoverable(): Promise<OrchestrationSnapshot[]>
}
interface Store {
	schemaVersion: 1
	snapshots: Record<string, OrchestrationSnapshot>
}

const MAX_EVENTS = 1000
export const snapshotSchema = z
	.object({
		run: z
			.object({
				schemaVersion: z.literal(1).optional(),
				runId: z.string(),
				status: z.string(),
				eventSequence: z.number().finite(),
			})
			.passthrough(),
		nodes: z.array(z.unknown()),
		events: z.array(z.unknown()),
		capturedAt: z.number().finite(),
	})
	.passthrough()
export const storeSchema = z.object({ schemaVersion: z.literal(1), snapshots: z.record(z.unknown()) })
export class GlobalStateOrchestrationPersistence implements OrchestrationPersistence {
	static readonly KEY = "orchestration.runtime.v1"
	private queue: Promise<void> = Promise.resolve()
	constructor(private readonly state: GlobalStateLike) {}
	async load(id: string) {
		return this.read().snapshots[id]
	}
	batchesForRoot(rootTaskId: string) {
		return Object.values(this.read().snapshots)
			.filter((s) => s.run.rootTaskId === rootTaskId && s.run.toolCallId)
			.sort((a, b) => a.run.createdAt - b.run.createdAt)
	}
	async headers(rootTaskId: string) {
		return this.batchesForRoot(rootTaskId).map((s) => ({ ...s.run, count: s.nodes.length }))
	}
	latestForRoot(rootTaskId: string) {
		let latest: OrchestrationSnapshot | undefined
		for (const snapshot of Object.values(this.read().snapshots)) {
			if (snapshot.run.rootTaskId === rootTaskId && (!latest || snapshot.run.createdAt >= latest.run.createdAt))
				latest = snapshot
		}
		return latest
	}
	async save(snapshot: OrchestrationSnapshot, event?: OrchestrationEvent): Promise<void> {
		const operation = this.queue.then(async () => {
			const raw = this.state.get<unknown>(GlobalStateOrchestrationPersistence.KEY)
			if (raw !== undefined && !storeSchema.safeParse(raw).success)
				throw new Error("Unsupported orchestration store")
			const store = this.read(),
				current = store.snapshots[snapshot.run.runId]
			const original = raw as Store | undefined
			if (original && Object.hasOwn(original.snapshots, snapshot.run.runId) && !current)
				throw new Error("Invalid orchestration snapshot")
			if (current && snapshot.run.eventSequence < current.run.eventSequence)
				throw new Error("Stale orchestration snapshot")
			const events = [...(current?.events ?? [])]
			if (event && !events.some((e) => e.idempotencyKey === event.idempotencyKey)) events.push(event)
			store.snapshots[snapshot.run.runId] = { ...snapshot, events: events.slice(-MAX_EVENTS) }
			await this.state.update(GlobalStateOrchestrationPersistence.KEY, {
				...original,
				schemaVersion: 1,
				snapshots: { ...original?.snapshots, [snapshot.run.runId]: store.snapshots[snapshot.run.runId] },
			})
		})
		this.queue = operation.catch(() => undefined)
		return operation
	}
	async scanRecoverable() {
		return Object.values(this.read().snapshots).filter(
			(s) => !["completed", "failed", "canceled"].includes(s.run.status),
		)
	}
	private read(): Store {
		const raw = this.state.get<unknown>(GlobalStateOrchestrationPersistence.KEY)
		const parsed = storeSchema.safeParse(raw)
		if (!parsed.success) return { schemaVersion: 1, snapshots: {} }

		const snapshots: Record<string, OrchestrationSnapshot> = Object.create(null)
		for (const [id, value] of Object.entries(parsed.data.snapshots)) {
			const snapshot = snapshotSchema.safeParse(value)
			if (snapshot.success && id === snapshot.data.run.runId) {
				snapshots[id] = {
					...(snapshot.data as unknown as OrchestrationSnapshot),
					events: (snapshot.data.events as OrchestrationEvent[]).slice(-MAX_EVENTS),
				}
			}
		}
		return { schemaVersion: 1, snapshots }
	}
}

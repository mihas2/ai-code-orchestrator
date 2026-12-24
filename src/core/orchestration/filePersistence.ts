import * as fs from "node:fs/promises"
import * as path from "node:path"
import { createHash, randomUUID } from "node:crypto"
import * as lockfile from "proper-lockfile"
import {
	GlobalStateOrchestrationPersistence,
	snapshotSchema,
	storeSchema,
	type GlobalStateLike,
	type OrchestrationPersistence,
} from "./persistence"
import type { OrchestrationSnapshot, OrchestrationEvent } from "./types"

const digest = (id: string) => createHash("sha256").update(id).digest("hex")
const key = GlobalStateOrchestrationPersistence.KEY

export async function writeVerifiedBackup(dir: string, name: string, value: unknown) {
	const data = JSON.stringify(value)
	const file = path.join(dir, name + "-" + digest(data) + ".json")
	await fs.mkdir(dir, { recursive: true })
	try {
		await replaceFile(file, data)
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error
	}
	if ((await fs.readFile(file, "utf8")) !== data) throw new Error("Backup verification failed")
}

async function replaceFile(file: string, data: string) {
	const tmp = file + "." + randomUUID() + ".tmp"
	try {
		const handle = await fs.open(tmp, "wx", 0o600)
		try {
			await handle.writeFile(data)
			await handle.sync()
		} finally {
			await handle.close()
		}
		await fs.rename(tmp, file)
	} finally {
		await fs.rm(tmp, { force: true })
	}
}

export class FileOrchestrationPersistence implements OrchestrationPersistence {
	private readonly dir: string
	private ready?: Promise<void>
	private readonly completed = new Map<
		string,
		Pick<OrchestrationSnapshot["run"], "runId" | "createdAt" | "toolCallId" | "status" | "budget"> & {
			count: number
		}
	>()
	constructor(
		base: string,
		private readonly state: GlobalStateLike,
	) {
		this.dir = path.join(base, "orchestration-v2")
	}
	private file(s: OrchestrationSnapshot) {
		return path.join(this.dir, digest(s.run.rootTaskId) + "-" + digest(s.run.runId) + ".json")
	}
	private async locked<T>(file: string, work: () => Promise<T>) {
		const unlock = await lockfile.lock(file, {
			realpath: false,
			retries: { retries: 10, minTimeout: 25, maxTimeout: 500 },
		})
		try {
			return await work()
		} finally {
			await unlock()
		}
	}
	private async init() {
		this.ready ??= this.migrate().catch((error) => {
			this.ready = undefined
			throw error
		})
		await this.ready
	}
	private async migrate() {
		await fs.mkdir(this.dir, { recursive: true })
		if (this.state.get(key) === undefined) return
		await this.locked(this.dir, async () => {
			const raw = this.state.get(key)
			const parsed = storeSchema.safeParse(raw)
			if (!parsed.success) return
			let complete = true
			for (const [id, value] of Object.entries(parsed.data.snapshots)) {
				const s = value as OrchestrationSnapshot
				if (
					!snapshotSchema.safeParse(value).success ||
					s.run.runId !== id ||
					typeof s.run.rootTaskId !== "string"
				) {
					complete = false
					continue
				}
				const file = this.file(s)
				await this.locked(file, async () => {
					if (!(await this.read(file))) await replaceFile(file, JSON.stringify(s))
					if ((await fs.readFile(file, "utf8")) !== JSON.stringify(s)) complete = false
				})
			}
			if (complete) {
				await writeVerifiedBackup(this.dir, "legacy", raw)
				if (JSON.stringify(this.state.get(key)) === JSON.stringify(raw)) await this.state.update(key, undefined)
			}
		})
	}
	private async read(file: string): Promise<OrchestrationSnapshot | undefined> {
		try {
			const s = JSON.parse(await fs.readFile(file, "utf8")) as OrchestrationSnapshot
			if (!snapshotSchema.safeParse(s).success || this.file(s) !== file)
				throw new Error("Invalid snapshot: " + file)
			return s
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined
			throw error
		}
	}
	private async files() {
		await this.init()
		return (await fs.readdir(this.dir)).filter((name) => /^[a-f0-9]{64}-[a-f0-9]{64}\.json$/.test(name))
	}
	async load(id: string) {
		const suffix = "-" + digest(id) + ".json"
		const file = (await this.files()).find((name) => name.endsWith(suffix))
		return file ? this.read(path.join(this.dir, file)) : undefined
	}
	async save(s: OrchestrationSnapshot, event?: OrchestrationEvent) {
		await this.init()
		if (!snapshotSchema.safeParse(s).success) throw new Error("Invalid orchestration snapshot")
		const file = this.file(s)
		await this.locked(file, async () => {
			const previous = await this.read(file)
			if (
				previous?.storageRevision !== s.storageRevision ||
				(previous && previous.run.eventSequence > s.run.eventSequence)
			)
				throw new Error("Stale orchestration snapshot")
			const events = [...(s.events.length ? s.events : (previous?.events ?? []))]
			if (event && !events.some((e) => e.idempotencyKey === event.idempotencyKey)) events.push(event)
			const storageRevision = randomUUID()
			await replaceFile(file, JSON.stringify({ ...s, storageRevision, events: events.slice(-1000) }))
			s.storageRevision = storageRevision
			this.completed.delete(file)
		})
	}
	async scanRecoverable() {
		const result: OrchestrationSnapshot[] = []

		for (const name of await this.files()) {
			try {
				const s = await this.read(path.join(this.dir, name))
				if (s && !["completed", "failed", "canceled"].includes(s.run.status)) result.push(s)
			} catch (error) {
				console.warn("[orchestration] skipped unreadable snapshot", error)
			}
		}
		return result.sort((a, b) => a.run.createdAt - b.run.createdAt)
	}
	// Keep only budget and ordering information for completed batches.
	async headers(root: string) {
		const prefix = digest(root) + "-"
		const headers = []
		for (const name of await this.files()) {
			if (!name.startsWith(prefix)) continue
			const file = path.join(this.dir, name)
			let header = this.completed.get(file)
			if (!header) {
				const s = await this.read(file)
				if (!s) continue
				const { runId, createdAt, toolCallId, status, budget } = s.run
				header = { runId, createdAt, toolCallId, status, budget, count: s.nodes.length }
				if (["completed", "failed", "canceled"].includes(status)) {
					this.completed.set(file, header)
					if (this.completed.size > 2048) this.completed.delete(this.completed.keys().next().value!)
				}
			}
			headers.push(header)
		}
		return headers.sort((a, b) => a.createdAt - b.createdAt)
	}
	async latestForRoot(root: string) {
		const last = (await this.headers(root)).at(-1)
		return last ? this.load(last.runId) : undefined
	}
	async removeFinished(root: string) {
		for (const entry of await this.headers(root)) {
			if (!["completed", "failed", "canceled"].includes(entry.status)) continue
			const file = path.join(this.dir, digest(root) + "-" + digest(entry.runId) + ".json")
			await this.locked(file, async () => {
				const s = await this.read(file)
				if (!s || !["completed", "failed", "canceled"].includes(s.run.status) || s.pendingApproval) return
				if (s.nodes.some((n) => n.artifactRefs?.length && n.status !== "integrated")) return
				await fs.unlink(file)
				this.completed.delete(file)
			})
		}
	}
}

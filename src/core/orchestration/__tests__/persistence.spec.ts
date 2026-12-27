import * as fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { FileOrchestrationPersistence } from "../filePersistence"
import { describe, expect, it } from "vitest"
import { GlobalStateOrchestrationPersistence } from "../persistence"

function stateWith(value: unknown) {
	const data: Record<string, unknown> = { [GlobalStateOrchestrationPersistence.KEY]: value }
	return {
		get: <T>(key: string) => data[key] as T | undefined,
		update: async (key: string, next: unknown) => {
			data[key] = next
		},
		data,
	}
}

const snapshot = (runId = "run-1"): any => ({
	run: { runId, status: "running", eventSequence: 0 },
	nodes: [],
	events: [],
	capturedAt: 1,
})

const event = (sequence: number): any => ({
	eventId: `event-${sequence}`,
	idempotencyKey: `key-${sequence}`,
	runId: "run-1",
	sequence,
	timestamp: sequence,
	type: "nodeReport",
	payload: {},
})

describe("GlobalStateOrchestrationPersistence", () => {
	it("propagates a failed write without poisoning queued saves", async () => {
		const state = stateWith(undefined)
		const update = state.update
		let first = true
		state.update = async (key, value) => {
			if (first) {
				first = false
				throw new Error("storage unavailable")
			}
			await update(key, value)
		}
		const persistence = new GlobalStateOrchestrationPersistence(state)
		const failed = persistence.save(snapshot("a"))
		const queued = persistence.save(snapshot("b"))
		await expect(failed).rejects.toThrow("storage unavailable")
		await queued
		expect(await persistence.load("b")).toEqual(snapshot("b"))
	})

	it("safely ignores malformed state during load and recovery scan", async () => {
		const state = stateWith({ schemaVersion: 1, snapshots: { broken: { nope: true } } })
		const persistence = new GlobalStateOrchestrationPersistence(state)

		expect(await persistence.load("broken")).toBeUndefined()
		expect(await persistence.scanRecoverable()).toEqual([])
	})

	it("safely falls back for an unsupported schema version", async () => {
		const state = stateWith({ schemaVersion: 99, snapshots: { run: snapshot() } })
		const persistence = new GlobalStateOrchestrationPersistence(state)

		expect(await persistence.load("run")).toBeUndefined()
		expect(await persistence.scanRecoverable()).toEqual([])
	})

	it("keeps only the newest events when compacting history", async () => {
		const state = stateWith(undefined)
		const persistence = new GlobalStateOrchestrationPersistence(state)
		for (let sequence = 0; sequence < 1100; sequence++) {
			await persistence.save({ ...snapshot(), events: [] }, event(sequence))
		}

		const stored = (state.data[GlobalStateOrchestrationPersistence.KEY] as any).snapshots["run-1"]
		expect(stored.events.length).toBeLessThanOrEqual(1000)
		expect(stored.events[0].sequence).toBe(100)
		expect(stored.events.at(-1).sequence).toBe(1099)
	})
})

describe("store migration", () => {
	const key = GlobalStateOrchestrationPersistence.KEY
	it("preserves unsupported versions and unknown records", async () => {
		const raw = { schemaVersion: 2, snapshots: { unknown: { extra: true } } }
		const state = stateWith(raw)
		const store = new GlobalStateOrchestrationPersistence(state)
		await expect(store.save(snapshot())).rejects.toThrow()
		expect(state.data[key]).toEqual(raw)
		state.data[key] = { ...raw, schemaVersion: 1 }
		await store.save(snapshot())
		expect(state.data[key]).toMatchObject({ snapshots: raw.snapshots })
		await expect(store.save(snapshot("unknown"))).rejects.toThrow()
	})
	it.each([true, false])("migrates valid runs without losing malformed data, mixed=%s", async (mixed) => {
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), "aico-runs-"))
		try {
			const old = snapshot("old")
			old.run.rootTaskId = "root"
			const raw = { schemaVersion: 1, snapshots: { old, ...(mixed ? { bad: { extra: true } } : {}) } }
			const state = stateWith(raw)
			const store = new FileOrchestrationPersistence(dir, state)
			expect(await store.load("old")).toEqual(old)
			expect(state.data[key]).toEqual(mixed ? raw : undefined)
			const next = snapshot("next")
			next.run.rootTaskId = "root-two"
			await store.save(next)
			const reopened = new FileOrchestrationPersistence(dir, state)
			expect(await reopened.latestForRoot("root-two")).toEqual(next)
			expect(await reopened.load("old")).toEqual(old)
			expect((await reopened.scanRecoverable()).length).toBe(2)
		} finally {
			await fs.rm(dir, { recursive: true, force: true })
		}
	})
})

it("removes finished runs but preserves unapplied patches and unrelated roots", async () => {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "aico-delete-"))
	try {
		const store = new FileOrchestrationPersistence(dir, stateWith(undefined))
		for (const id of ["ok", "orphan", "other"]) {
			const s = snapshot(id)
			Object.assign(s.run, {
				rootTaskId: id === "other" ? "other" : "root",
				status: "completed",
				createdAt: 1,
				toolCallId: id,
			})
			if (id === "orphan") s.nodes = [{ status: "failed", artifactRefs: ["change.patch"] }]
			await store.save(s)
		}
		await store.removeFinished("root")
		expect(await store.load("ok")).toBeUndefined()
		expect(await store.load("orphan")).toBeDefined()
		expect(await store.load("other")).toBeDefined()
	} finally {
		await fs.rm(dir, { recursive: true, force: true })
	}
})

it("ships the same worker safety placeholders in every locale", async () => {
	const base = path.resolve(__dirname, "../../../i18n/locales")
	const languages = (await fs.readdir(base, { withFileTypes: true })).filter((entry) => entry.isDirectory())
	const read = async (lang: string) =>
		JSON.parse(await fs.readFile(path.join(base, lang, "common.json"), "utf8")).workerSafety
	const english = await read("en")
	for (const { name } of languages) {
		const data = await read(name)
		for (const key of Object.keys(english)) {
			expect(data[key].length).toBeGreaterThan(0)
			expect(data[key].match(/{{\w+}}/g)?.sort()).toEqual(english[key].match(/{{\w+}}/g)?.sort())
		}
		const ui = JSON.parse(
			await fs.readFile(
				path.resolve(base, "../../../webview-ui/src/i18n/locales", name, "settings.json"),
				"utf8",
			),
		)
		expect(ui.roles.fields.useWorkerWorktrees.length).toBeGreaterThan(0)
	}
})

it("rejects stale windows even at equal or higher event sequences and after deletion", async () => {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "aico-revisions-"))
	try {
		const state = stateWith(undefined)
		const a = new FileOrchestrationPersistence(dir, state)
		const b = new FileOrchestrationPersistence(dir, state)
		const run = snapshot("race")
		run.run.rootTaskId = "root"
		await a.save(run)
		const stale = (await b.load("race"))!
		run.run.status = "completed"
		await a.save(run)
		await a.save(run)
		stale.run.status = "canceled"
		await expect(b.save(stale)).rejects.toThrow("Stale")
		stale.run.eventSequence++
		await expect(b.save(stale)).rejects.toThrow("Stale")
		expect((await b.load("race"))!.run.status).toBe("completed")
		await a.removeFinished("root")
		await expect(b.save(stale)).rejects.toThrow("Stale")
		expect(await a.load("race")).toBeUndefined()
	} finally {
		await fs.rm(dir, { recursive: true, force: true })
	}
})

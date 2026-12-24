import { execFile } from "node:child_process"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { promisify } from "node:util"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { GitWorkerWorkspaceRegistry } from "../workerIsolation"
import { GitIntegrationAdapter } from "../integrationAdapter"
import { FileOrchestrationPersistence } from "../filePersistence"
import { OrchestrationService } from "../service"
import { coordinateIntegration } from "../reviewIntegration"
import type { OrchestrationNode, OrchestrationRun } from "../types"

const exec = promisify(execFile)
const scopes = { include: ["src"], exclude: ["src/private"] }
let cwd: string
let registry: GitWorkerWorkspaceRegistry
let adapter: GitIntegrationAdapter
const workers = new Set<string>()
const git = async (...args: string[]) => (await exec("git", args, { cwd })).stdout.trim()
const write = (root: string, file: string, value: string | Buffer) => fs.writeFile(path.join(root, file), value)
const read = (root: string, file = "src/file.txt") => fs.readFile(path.join(root, file), "utf8")

beforeEach(async () => {
	cwd = await fs.mkdtemp(path.join(os.tmpdir(), "aico-test-"))
	registry = new GitWorkerWorkspaceRegistry(cwd)
	adapter = new GitIntegrationAdapter(cwd)
})
afterEach(async () => {
	vi.unstubAllEnvs()
	for (const id of workers) await registry.release(id, true)
	workers.clear()
	await fs.rm(cwd, { recursive: true, force: true })
})

async function init() {
	await git("init")
	await git("config", "core.autocrlf", "false")
	await fs.mkdir(path.join(cwd, "src"))
	await write(cwd, "src/file.txt", "initial\n")
	await git("add", ".")
	await git("-c", "user.name=Test", "-c", "user.email=test@example.org", "commit", "-m", "init")
}
async function allocate(nodeId = "worker") {
	const worker = await registry.allocate("run", nodeId, 1, true)
	workers.add(worker.workerId)
	if (!worker.isolated) throw new Error(worker.reason)
	return worker
}
const input = (nodeId = "worker") => ({
	run: { runId: "run", settingsSnapshot: { conflictPolicy: "isolated" } } as OrchestrationRun,
	node: { nodeId, attempt: 1, inputContract: { fileScopes: scopes } } as OrchestrationNode,
	adapter,
	approved: true,
})

describe("worker workspace selection", () => {
	it.each(["no Git", "ordinary folder", "unborn HEAD", "subfolder", "opt out"])(
		"stays in the original folder for %s",
		async (mode) => {
			if (mode === "unborn HEAD") await git("init")
			if (mode === "opt out" || mode === "subfolder") await init()
			if (mode === "no Git") vi.stubEnv("PATH", cwd)
			const folder = mode === "subfolder" ? path.join(cwd, "src") : cwd
			const local = new GitWorkerWorkspaceRegistry(folder)
			const worker = await local.allocate("run", "worker", 1, mode !== "opt out")
			expect(worker).toMatchObject({ isolated: false, path: folder })
			await write(folder, "keep.txt", "mine")
			await local.release(worker.workerId, true)
			expect(await read(folder, "keep.txt")).toBe("mine")
		},
	)
	it("allocates only once per attempt and keeps workers with similar IDs separate", async () => {
		await init()
		const [a, b, c] = await Promise.all([allocate("a:b"), allocate("a:b"), allocate("a/b")])
		expect(a).toBe(b)
		expect(a.path).not.toBe(c.path)
		expect(a.path).not.toBe(cwd)
		expect(await registry.capture(a.workerId, scopes)).toEqual([])
		await registry.release(a.workerId, true)
		await expect(fs.stat(a.path)).rejects.toMatchObject({ code: "ENOENT" })
		expect(await read(c.path)).toBe("initial\n")
	})
})

describe("isolated patches", () => {
	it("preserves binary and Unicode changes and deletions across cleanup and approval", async () => {
		await init()
		const worker = await allocate()
		const data = Buffer.from([0, 8, 255, 1])
		await write(worker.path, "src/тест 1.bin", data)
		await fs.unlink(path.join(worker.path, "src/file.txt"))
		const artifacts = await registry.capture(worker.workerId, scopes)
		await registry.release(worker.workerId, true)
		expect(await git("status", "--porcelain")).toBe("")
		expect(artifacts[0].resultHash).toMatch(/^[a-f0-9]{64}$/)
		expect(await adapter.preview(artifacts[0])).toContain("GIT binary patch")
		const pending = await coordinateIntegration({ ...input(), artifacts, approved: false })
		expect(pending.status).toBe("blocked")
		expect(await read(cwd)).toBe("initial\n")
		const result = await coordinateIntegration({ ...input(), artifacts })
		expect(result.status, result.message).toBe("integrated")
		expect(await fs.readFile(path.join(cwd, "src/тест 1.bin"))).toEqual(data)
		await expect(read(cwd)).rejects.toMatchObject({ code: "ENOENT" })
		const replay = () => coordinateIntegration({ ...input(), adapter: new GitIntegrationAdapter(cwd), artifacts })
		expect((await replay()).status).toBe("integrated")
		await write(cwd, "src/file.txt", "recreated")
		expect((await replay()).status).toBe("blocked")
		expect(await read(cwd)).toBe("recreated")
	})
	it("lets a successor extend an integrated file without restaging unrelated edits", async () => {
		await init()
		await write(cwd, "mine", "staged\n")
		await git("add", "mine")
		await write(cwd, "mine", "unstaged\n")
		for (const [id, before, after] of [
			["a", "initial", "first"],
			["b", "first", "second"],
		]) {
			const worker = await allocate(id)
			expect(await read(worker.path)).toBe(before + "\n")
			expect(await read(worker.path, "mine")).toBe("staged\n")
			await write(worker.path, "src/file.txt", after + "\n")
			const artifacts = await registry.capture(worker.workerId, scopes)
			expect(artifacts[0].changedFiles).toEqual(["src/file.txt"])
			const result = await coordinateIntegration({ ...input(id), artifacts })
			expect(result.status, result.message).toBe("integrated")
		}
		expect(await git("show", ":mine")).toBe("staged")
		expect(await read(cwd, "mine")).toBe("unstaged\n")
		expect(await read(cwd)).toBe("second\n")
	})
	it.each(["other", "src/private"])("rejects undeclared changes to %s", async (file) => {
		await init()
		const worker = await allocate()
		await write(worker.path, file, "hidden\n")
		await expect(registry.capture(worker.workerId, scopes)).rejects.toThrow("scope_violation")
		expect(await git("status", "--porcelain")).toBe("")
	})
	it.each(["tampered", "local edit", "staged edit", "wrong node", "new HEAD"])(
		"preserves the main checkout on %s",
		async (mode) => {
			await init()
			const worker = await allocate()
			await write(worker.path, "src/file.txt", "agent\n")
			const artifacts = await registry.capture(worker.workerId, scopes)
			if (mode === "tampered") await write(cwd, path.join(".git", artifacts[0].ref), "changed")
			if (mode === "local edit" || mode === "staged edit") await write(cwd, "src/file.txt", "local\n")
			if (mode === "staged edit") await git("add", ".")
			if (mode === "new HEAD")
				await git(
					"-c",
					"user.name=Test",
					"-c",
					"user.email=test@example.org",
					"commit",
					"--allow-empty",
					"-m",
					"new",
				)
			const original = await read(cwd)
			const result = await coordinateIntegration({
				...input(mode === "wrong node" ? "other" : "worker"),
				artifacts,
			})
			expect(result.status).not.toBe("integrated")
			expect(await read(cwd)).toBe(original)
		},
	)
})

describe("verified worktree cleanup", () => {
	it.each(["partial", "invalid", "unrecorded", "changed", "ignored", "missing patch", "success"])(
		"protects the last copy on %s",
		async (mode) => {
			await init()
			const worker = await allocate()
			try {
				await write(worker.path, "src/file.txt", "new")
				if (mode !== "partial" && mode !== "invalid") {
					const [artifact] = await registry.capture(worker.workerId, scopes)
					if (mode === "changed") await write(worker.path, "src/file.txt", "later")
					if (mode === "ignored") {
						await write(worker.path, ".gitignore", "cache")
						await write(worker.path, "cache", "mine")
					}
					if (mode === "missing patch") await fs.unlink(path.join(cwd, ".git", artifact.ref))
				}
				const removed = await registry.releaseIfSafe(worker.workerId, mode !== "unrecorded")
				expect(removed).toBe(mode === "success")
				if (!removed) expect(await read(worker.path)).toBe(mode === "changed" ? "later" : "new")
				expect(await read(cwd)).toBe("initial\n")
			} finally {
				if ((await git("worktree", "list", "--porcelain")).includes(worker.path))
					await git("worktree", "remove", "--force", worker.path)
			}
		},
	)
})

describe("restart recovery", () => {
	it("finishes a real persisted approval on restart without running a worker or applying twice", async () => {
		await init()
		const worker = await allocate()
		await write(worker.path, "src/file.txt", "expected\n")
		const artifacts = await registry.capture(worker.workerId, scopes)
		await registry.release(worker.workerId, true)
		const disk = () =>
			new FileOrchestrationPersistence(path.join(cwd, ".git"), {
				get: () => undefined,
				update: async () => undefined,
			})
		const { run, node } = input()
		Object.assign(run, {
			rootTaskId: "root",
			toolCallId: "tool",
			eventSequence: 6,
			status: "integrating",
			activeNodeIds: [],
			goal: "edit",
		})
		Object.assign(node, {
			status: "ready_to_integrate",
			timestamps: {},
			workspaceMode: "isolated",
			artifactRefs: artifacts.map((a) => a.ref),
		})
		await disk().save({ run, nodes: [node], artifacts, pendingApproval: "integration", events: [], capturedAt: 1 })
		// Simulate process loss after Git has returned, before the next snapshot save.
		expect((await coordinateIntegration({ ...input(), artifacts })).status).toBe("integrated")
		const integration = new GitIntegrationAdapter(cwd)
		const apply = vi.spyOn(integration, "integrate")
		const start = vi.fn(async () => {
			throw new Error("worker must not restart")
		})
		const reopened = new OrchestrationService(disk(), { start }, undefined, { integration })
		await reopened.resumeBatch("run", "root")
		const final = await disk().load("run")
		expect(final?.run.status).toBe("completed")
		expect(final?.nodes[0].status).toBe("integrated")
		expect(final?.pendingApproval).toBeUndefined()
		expect(final?.integrationResults).toHaveLength(1)
		expect(apply).not.toHaveBeenCalled()
		expect(start).not.toHaveBeenCalled()
		expect(await git("show", ":src/file.txt")).toBe("expected")
	})
	it("finds only this interrupted attempt and leaves dirty files alone", async () => {
		await init()
		const worker = await allocate()
		await write(worker.path, "src/file.txt", "unfinished")
		const reopened = new GitWorkerWorkspaceRegistry(cwd)
		expect(await reopened.findRetained("run", "worker", 2)).toBeUndefined()
		expect(await reopened.findRetained("other", "worker", 1)).toBeUndefined()
		expect(await reopened.findRetained("run", "worker", 1)).toBe(await fs.realpath(worker.path))
		expect(await read(worker.path)).toBe("unfinished")
		await registry.release(worker.workerId, true)
		expect(await reopened.findRetained("run", "worker", 1)).toBeUndefined()
	})

	it.each(["applied", "unstaged", "staged", "unapproved", "recreated", "wrong attempt"])(
		"recognizes only the approved result after restart: %s",
		async (mode) => {
			await init()
			const worker = await allocate()
			await write(worker.path, "src/file.txt", "agent\n")
			await write(worker.path, "src/new.bin", Buffer.from([0, 255]))
			const artifacts = await registry.capture(worker.workerId, scopes)
			await registry.release(worker.workerId, true)
			if (mode === "unapproved") {
				await git("apply", "--index", path.join(cwd, ".git", artifacts[0].ref))
			} else {
				expect((await coordinateIntegration({ ...input(), artifacts })).status).toBe("integrated")
			}
			await write(cwd, "unrelated", "mine")
			await git("add", "unrelated")
			if (mode === "unstaged" || mode === "staged") await write(cwd, "src/file.txt", "manual\n")
			if (mode === "staged") await git("add", "src/file.txt")
			if (mode === "recreated") await write(cwd, "src/new.bin", "manual")
			const retry = { ...input(), adapter: new GitIntegrationAdapter(cwd), artifacts }
			if (mode === "wrong attempt") retry.node.attempt++
			const before = await git("write-tree")
			const outcome = await coordinateIntegration(retry)
			expect(outcome.status).toBe(mode === "applied" ? "integrated" : "blocked")
			expect(await git("write-tree")).toBe(before)
			expect(await read(cwd)).toBe(mode === "staged" || mode === "unstaged" ? "manual\n" : "agent\n")
		},
	)
})

import { execFile } from "node:child_process"
import { createHash, randomUUID } from "node:crypto"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { promisify } from "node:util"

import type { ArtifactDescriptor, FileScopes } from "./types"
import { matchesScope } from "./resultContract"

const exec = promisify(execFile)

interface SharedWorkspace {
	isolated: false
	workerId: string
	path: string
	reason?: string
}

export interface WorkerWorkspace {
	isolated: true
	workerId: string
	path: string
	baseHash: string
	baseTree: string
	runId: string
	nodeId: string
	attempt: number
}

async function git(cwd: string, ...args: string[]) {
	const { stdout } = await exec("git", args, {
		cwd,
		maxBuffer: 32 * 1024 * 1024,
		encoding: "buffer",
		env: { ...process.env, LC_ALL: "C" },
	})
	return stdout
}

async function revision(cwd: string, ...args: string[]) {
	return (await git(cwd, ...args)).toString().trimEnd()
}

/** Workers see the staged snapshot, including previously integrated DAG nodes.
 * Unstaged edits, ignored files and untracked files in the parent stay private. */
export class GitWorkerWorkspaceRegistry {
	private readonly workers = new Map<string, WorkerWorkspace>()
	private readonly allocating = new Map<string, Promise<WorkerWorkspace | SharedWorkspace>>()

	constructor(private readonly repository: string) {}

	async allocate(
		runId: string,
		nodeId: string,
		attempt: number,
		isolated = false,
	): Promise<WorkerWorkspace | SharedWorkspace> {
		const workerId = createHash("sha256")
			.update(JSON.stringify([runId, nodeId, attempt]))
			.digest("hex")
		if (!isolated) return { workerId, path: this.repository, isolated: false }
		const existing = this.workers.get(workerId) ?? this.allocating.get(workerId)
		if (existing) return existing
		const allocation = this.create(workerId, runId, nodeId, attempt)
		this.allocating.set(workerId, allocation)
		try {
			return await allocation
		} finally {
			this.allocating.delete(workerId)
		}
	}

	private async create(
		workerId: string,
		runId: string,
		nodeId: string,
		attempt: number,
	): Promise<WorkerWorkspace | SharedWorkspace> {
		const shared = (reason: string): SharedWorkspace => ({
			workerId,
			path: this.repository,
			isolated: false,
			reason,
		})
		let baseHash: string
		try {
			if (await revision(this.repository, "rev-parse", "--show-prefix"))
				return shared("Workspace is a subdirectory of a Git repository")
			baseHash = await revision(this.repository, "rev-parse", "--verify", "--quiet", "HEAD^{commit}")
		} catch (error) {
			// Do not silently downgrade an actual worktree failure (e.g. permissions, disk full).
			const failure = error as { code?: number | string; stderr?: Buffer }
			if (failure.code === "ENOENT") return shared("Git is unavailable")
			if (failure.stderr?.toString().includes("not a git repository")) return shared("No Git repository")
			if (failure.code === 1) return shared("No initial Git commit")
			throw error
		}
		const baseTree = await revision(this.repository, "write-tree")
		const directory = await fs.mkdtemp(path.join(os.tmpdir(), "aico-worker-"))
		let registered = false
		try {
			await git(this.repository, "worktree", "add", "--detach", "--no-checkout", directory, baseHash)
			registered = true
			await git(directory, "read-tree", "--reset", "-u", baseTree)
			const workspace: WorkerWorkspace = {
				isolated: true,
				workerId,
				path: directory,
				baseHash,
				baseTree,
				runId,
				nodeId,
				attempt,
			}
			this.workers.set(workerId, workspace)
			return workspace
		} catch (error) {
			if (registered) await git(this.repository, "worktree", "remove", "--force", directory)
			else await fs.rmdir(directory).catch(() => undefined)
			throw error
		}
	}

	/** Freeze the actual changes before releasing the checkout. Never use model-supplied patch paths. */
	async capture(workerId: string, scopes: FileScopes): Promise<ArtifactDescriptor[]> {
		const worker = this.workers.get(workerId)
		if (!worker) throw new Error("Unknown worker workspace")
		const { path: cwd, baseHash, baseTree, runId, nodeId, attempt } = worker
		await git(cwd, "add", "-A", "--", ".")
		const tree = await revision(cwd, "write-tree")
		const diff = ["diff", "--no-renames", "--no-ext-diff", "--no-textconv", baseTree, tree, "--"]
		const names = await git(cwd, diff[0], "--name-only", "-z", ...diff.slice(1))
		const changedFiles = names.toString().split("\0").filter(Boolean)
		if (!changedFiles.length) return []
		const allowed = scopes.write ?? scopes.include
		for (const file of changedFiles) {
			if (
				!allowed.some((scope) => matchesScope(file, scope)) ||
				scopes.exclude.some((scope) => matchesScope(file, scope))
			)
				throw new Error(`scope_violation: worktree diff (outside write or excluded): ${file}`)
		}
		const patch = await git(
			cwd,
			diff[0],
			"--binary",
			"--full-index",
			"--src-prefix=a/",
			"--dst-prefix=b/",
			...diff.slice(1),
		)
		if (!patch.length) throw new Error("Git returned an empty patch for a changed tree")
		const gitDir = await revision(this.repository, "rev-parse", "--absolute-git-dir")
		const ref = `aico-artifacts/${randomUUID()}.patch`
		const directory = path.join(gitDir, "aico-artifacts")
		await fs.mkdir(directory, { recursive: true, mode: 0o700 })
		if ((await fs.lstat(directory)).isSymbolicLink()) throw new Error("Invalid artifact directory")
		await fs.writeFile(path.join(gitDir, ref), patch, { flag: "wx", mode: 0o600 })
		return [
			{
				ref,
				path: changedFiles[0],
				changedFiles,
				baseHash,
				baseTree,
				runId,
				nodeId,
				attempt,
				preserved: true,
				resultHash: createHash("sha256").update(patch).digest("hex"),
			},
		]
	}

	async release(workerId: string, force = false) {
		const worker = this.workers.get(workerId)
		if (!worker) return
		await git(this.repository, "worktree", "remove", ...(force ? ["--force"] : []), worker.path)
		this.workers.delete(workerId)
	}

	get(workerId: string) {
		return this.workers.get(workerId)
	}
}

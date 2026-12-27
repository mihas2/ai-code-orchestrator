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
	captured?: { tree: string; patch: string; hash: string }
	runId: string
	nodeId: string
	attempt: number
}

function workerKey(runId: string, nodeId: string, attempt: number) {
	return createHash("sha256")
		.update(JSON.stringify([runId, nodeId, attempt]))
		.digest("hex")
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
		const workerId = workerKey(runId, nodeId, attempt)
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
			// Git removes this private admin directory together with the linked worktree.
			// Write before handing the checkout to the task. Never put metadata in its diff.
			const admin = await revision(directory, "rev-parse", "--absolute-git-dir")
			await fs.writeFile(path.join(admin, "aico-owner"), workerId, { flag: "wx", mode: 0o600 })
			this.workers.set(workerId, workspace)
			return workspace
		} catch (error) {
			if (registered) await git(this.repository, "worktree", "remove", "--force", directory)
			else await fs.rmdir(directory).catch(() => undefined)
			throw error
		}
	}

	/** Discover interrupted checkouts without adopting, resetting or removing them. */
	async findRetained(runId: string, nodeId: string, attempt: number) {
		const workerId = workerKey(runId, nodeId, attempt)
		const common = await revision(this.repository, "rev-parse", "--git-common-dir")
		const dir = path.resolve(this.repository, common, "worktrees")
		const entries = await fs.readdir(dir, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
			if (error.code === "ENOENT") return []
			throw error
		})
		for (const entry of entries) {
			if (!entry.isDirectory()) continue
			const admin = path.join(dir, entry.name)
			const owner = await fs.readFile(path.join(admin, "aico-owner"), "utf8").catch(() => undefined)
			if (owner !== workerId) continue
			// Verify both sides of Git's link. A stale record must not identify a reused directory.
			const link = (await fs.readFile(path.join(admin, "gitdir"), "utf8")).trimEnd()
			if (!path.isAbsolute(link) || path.basename(link) !== ".git" || !(await fs.lstat(link)).isFile()) continue
			const target = (await fs.readFile(link, "utf8")).trimEnd()
			if (target.startsWith("gitdir: ") && path.resolve(path.dirname(link), target.slice(8)) === admin)
				return path.dirname(link)
		}
		return undefined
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
		const allowed = scopes.write?.length ? scopes.write : scopes.include.length ? scopes.include : ["."]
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
		const patchPath = path.join(gitDir, ref)
		const file = await fs.open(patchPath, "wx", 0o600)
		try {
			await file.writeFile(patch)
			await file.sync()
		} finally {
			await file.close()
		}
		const hash = createHash("sha256").update(patch).digest("hex")
		worker.captured = { tree, patch: patchPath, hash }
		return [
			{
				ref,
				path: changedFiles[0],
				changedFiles,
				resultTree: tree,
				baseHash,
				baseTree,
				runId,
				nodeId,
				attempt,
				preserved: true,
				resultHash: hash,
			},
		]
	}

	/** A failed or interrupted capture must never discard the only copy of a change. */
	async releaseIfSafe(workerId: string, recorded: boolean): Promise<boolean> {
		const worker = this.workers.get(workerId)
		if (!worker) return true
		const { path: cwd, baseHash, baseTree, captured } = worker
		try {
			if ((await revision(cwd, "rev-parse", "HEAD")) !== baseHash) return false
			if (captured) {
				if (!recorded) return false
				const bytes = await fs.readFile(captured.patch)
				if (createHash("sha256").update(bytes).digest("hex") !== captured.hash) return false
			}
			if ((await git(cwd, "ls-files", "--others", "-z")).length) return false
			if ((await revision(cwd, "write-tree")) !== (captured?.tree ?? baseTree)) return false
			await git(cwd, "diff", "--quiet", "--ignore-submodules=none", "--")
			await this.release(workerId, true)
			return true
		} catch {
			return false
		} finally {
			// Retained checkouts remain registered with Git and can be found with git worktree list.
			this.workers.delete(workerId)
		}
	}

	async release(workerId: string, force = false) {
		const worker = this.workers.get(workerId)
		if (!worker) return
		await git(this.repository, "worktree", "remove", ...(force ? ["--force"] : []), worker.path)
		this.workers.delete(workerId)
	}

	retain(workerId: string) {
		this.workers.delete(workerId)
	}
	get(workerId: string) {
		return this.workers.get(workerId)
	}
}

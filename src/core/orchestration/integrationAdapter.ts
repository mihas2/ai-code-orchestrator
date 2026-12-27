import { createHash } from "crypto"
import { execFile } from "child_process"
import fs from "fs/promises"
import path from "path"
import { promisify } from "util"

import { matchesScope } from "./resultContract"
import type { ArtifactDescriptor, IntegrationAdapter, OrchestrationRun } from "./types"

const execFileAsync = promisify(execFile)

// Validate and apply the exact bytes that were hashed, even if the file is replaced during approval.
function apply(cwd: string, contents: Buffer, ...args: string[]): Promise<string> {
	return new Promise((resolve, reject) => {
		const child = execFile(
			"git",
			["apply", ...args, "-"],
			{ cwd, maxBuffer: 10 * 1024 * 1024 },
			(error, stdout) => {
				if (error) reject(error)
				else resolve(stdout)
			},
		)
		child.stdin?.on("error", reject)
		child.stdin?.end(contents)
	})
}
const unsafePath = /(^|[\\/])\.\.(?:[\\/]|$)|^(?:[a-zA-Z]:|[\\/]{2})|\0|(^|[\\/])\.git(?:[\\/]|$)/

interface PreparedArtifact {
	artifact: ArtifactDescriptor
	contents: Buffer
	paths: string[]
	intent?: { file: string; identity: string }
}

/** Applies immutable patch artifacts after checking their recorded git base and touched paths. */
export class GitIntegrationAdapter implements IntegrationAdapter {
	private readonly bases = new Map<string, string>()
	private readonly integratedPaths = new Map<string, Set<string>>()
	private readonly completed = new Map<string, string[]>()
	private serialized: Promise<void> = Promise.resolve()

	constructor(private readonly cwd: string) {}

	forget(runId: string) {
		this.bases.delete(runId)
		this.integratedPaths.delete(runId)
		for (const key of this.completed.keys())
			if (key.startsWith("integration:" + runId + ":")) this.completed.delete(key)
	}
	async captureBase(run: Readonly<OrchestrationRun>): Promise<string> {
		const existing = this.bases.get(run.runId)
		if (existing) return existing
		const base = await this.git(["rev-parse", "HEAD"])
		this.bases.set(run.runId, base)
		return base
	}

	async check(input: {
		run: Readonly<OrchestrationRun>
		node?: Readonly<import("./types").OrchestrationNode>
		artifacts: readonly ArtifactDescriptor[]
		parentArtifacts?: readonly ArtifactDescriptor[]
		parentNodeId?: string
		childNodeId?: string
	}): Promise<{ safe: boolean; conflicts: string[]; currentBaseHash?: string; alreadyApplied?: boolean }> {
		const base = await this.captureBase(input.run)
		const current = await this.git(["rev-parse", "HEAD"])
		const conflicts = new Set<string>()
		if (current !== base) conflicts.add("base_revision")

		const prepared = await Promise.all(input.artifacts.map((artifact) => this.prepare(artifact)))
		const parentPrepared = await Promise.all(
			(input.parentArtifacts ?? []).map((artifact) => this.prepare(artifact)),
		)
		// One managed patch per worker attempt. Never infer success from a failed apply.
		const alreadyApplied = prepared.length === 1 && (await this.matchesAppliedIntent(prepared[0]))
		const scopes = input.node?.inputContract.fileScopes
		const writeScopes = scopes?.write ?? scopes?.include
		const seen = new Set<string>()
		const integrated = this.integratedPaths.get(input.run.runId) ?? new Set<string>()
		for (const item of prepared) {
			if (item.artifact.baseHash && item.artifact.baseHash !== base) conflicts.add(`base:${item.artifact.ref}`)
			const { artifact } = item
			if (artifact.baseTree) {
				if (
					artifact.runId !== input.run.runId ||
					artifact.nodeId !== input.node?.nodeId ||
					artifact.attempt !== input.node?.attempt
				)
					conflicts.add("worker_identity")
				// Earlier nodes may edit the same file. Permit that only if its staged version
				// still matches the exact tree checked out for this attempt.
				try {
					await this.git([
						"--literal-pathspecs",
						"diff",
						"--quiet",
						"--cached",
						alreadyApplied ? artifact.resultTree! : artifact.baseTree,
						"--",
						...item.paths,
					])
				} catch {
					conflicts.add(`index:${artifact.ref}`)
				}
			}
			for (const changedPath of item.paths) {
				if (
					(writeScopes && !writeScopes.some((scope) => matchesScope(changedPath, scope))) ||
					scopes?.exclude?.some((scope) => matchesScope(changedPath, scope))
				)
					conflicts.add(`scope:${changedPath}`)
				if (seen.has(changedPath) || (!artifact.baseTree && integrated.has(changedPath)))
					conflicts.add(`path:${changedPath}`)
				seen.add(changedPath)
			}
			if (item.paths.length) {
				try {
					// Reverse check also catches unstaged edits and recreated deleted files.
					if (alreadyApplied) await apply(this.cwd, item.contents, "--reverse", "--check", "--index")
					else await apply(this.cwd, item.contents, "--check", "--index", "--whitespace=error-all")
				} catch {
					conflicts.add(`patch:${item.artifact.ref}`)
				}
			}
		}
		const parentPaths = new Set(parentPrepared.flatMap((item) => item.paths))
		const conflictingPaths = [
			...new Set(prepared.flatMap((item) => item.paths.filter((changedPath) => parentPaths.has(changedPath)))),
		]
		if (conflictingPaths.length) {
			console.warn("Conflicting artifacts detected", {
				parentNodeId: input.parentNodeId,
				childNodeId: input.childNodeId ?? input.node?.nodeId,
				conflictingPaths,
			})
			for (const changedPath of conflictingPaths) conflicts.add(`parent_child:${changedPath}`)
		}
		return {
			safe: conflicts.size === 0,
			conflicts: [...conflicts],
			currentBaseHash: current,
			alreadyApplied: alreadyApplied && conflicts.size === 0,
		}
	}

	async integrate(input: {
		run: Readonly<OrchestrationRun>
		node: Readonly<import("./types").OrchestrationNode>
		artifacts: readonly ArtifactDescriptor[]
		parentArtifacts?: readonly ArtifactDescriptor[]
		parentNodeId?: string
		childNodeId?: string
		idempotencyKey: string
	}): Promise<{ artifactRefs: string[] }> {
		const managed = input.artifacts.some((a) => a.ref.startsWith("aico-artifacts/"))
		const previous = !managed && this.completed.get(input.idempotencyKey)
		if (previous) return { artifactRefs: [...previous] }
		const operation = async () => {
			const cached = !managed && this.completed.get(input.idempotencyKey)
			if (cached) return { artifactRefs: [...cached] }
			const checked = await this.check(input)
			if (!checked.safe) throw new Error(`Unsafe integration: ${checked.conflicts.join(", ")}`)
			const prepared = await Promise.all(input.artifacts.map((artifact) => this.prepare(artifact)))
			const nonEmpty = prepared.filter((item) => item.paths.length > 0)
			if (nonEmpty.length && !checked.alreadyApplied) {
				if (prepared.length === 1 && prepared[0].intent) await this.recordIntent(prepared[0].intent)
				await apply(
					this.cwd,
					Buffer.concat(nonEmpty.map((item) => item.contents)),
					"--index",
					"--whitespace=error-all",
				)
			}
			const paths = this.integratedPaths.get(input.run.runId) ?? new Set<string>()
			for (const item of prepared) for (const changedPath of item.paths) paths.add(changedPath)
			this.integratedPaths.set(input.run.runId, paths)
			const refs = prepared.filter((item) => item.paths.length > 0).map((item) => item.artifact.ref)
			this.completed.set(input.idempotencyKey, refs)
			return { artifactRefs: refs }
		}

		const result = this.serialized.then(operation, operation)
		this.serialized = result.then(
			() => undefined,
			() => undefined,
		)
		return result
	}

	async preview(artifact: ArtifactDescriptor) {
		return (await this.prepare(artifact)).contents.toString("utf8")
	}

	private async prepare(artifact: ArtifactDescriptor): Promise<PreparedArtifact> {
		if (!artifact.preserved) throw new Error(`Artifact is not preserved: ${artifact.ref}`)
		const managed = artifact.ref.startsWith("aico-artifacts/")
		if (
			managed &&
			(!/^aico-artifacts\/[0-9a-f-]{36}\.patch$/.test(artifact.ref) ||
				!artifact.baseHash ||
				!artifact.resultHash ||
				!artifact.changedFiles?.length ||
				!artifact.baseTree ||
				!/^[0-9a-f]{40,64}$/.test(artifact.baseTree))
		)
			throw new Error("Missing or invalid worker artifact metadata")
		const root = await fs.realpath(managed ? await this.git(["rev-parse", "--absolute-git-dir"]) : this.cwd)
		const patchPath = await fs.realpath(path.resolve(root, artifact.ref))
		const relative = path.relative(root, patchPath)
		if (
			!relative ||
			relative === ".." ||
			relative.startsWith(`..${path.sep}`) ||
			path.isAbsolute(relative) ||
			(managed && patchPath !== path.resolve(root, artifact.ref))
		)
			throw new Error(`Unsafe artifact reference: ${artifact.ref}`)
		if (!(await fs.stat(patchPath)).isFile()) throw new Error("Artifact is not a file")
		const contents = await fs.readFile(patchPath)
		const hash = createHash("sha256").update(contents).digest("hex")
		if (artifact.resultHash && artifact.resultHash !== hash)
			throw new Error(`Artifact hash mismatch: ${artifact.ref}`)
		const output = contents.length ? await apply(this.cwd, contents, "--numstat", "-z") : ""
		const paths = output
			.split("\0")
			.filter(Boolean)
			.map((line) => line.replace(/^[0-9-]+\t[0-9-]+\t/, ""))
		if (managed && JSON.stringify(paths) !== JSON.stringify(artifact.changedFiles))
			throw new Error("Artifact paths do not match the recorded changes")
		for (const changedPath of paths)
			if (unsafePath.test(changedPath) || path.isAbsolute(changedPath))
				throw new Error(`Unsafe artifact path: ${changedPath}`)
		const intent =
			managed && artifact.resultTree && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(artifact.resultTree)
				? {
						file: patchPath + ".applying",
						identity: JSON.stringify([
							artifact.runId,
							artifact.nodeId,
							artifact.attempt,
							artifact.ref,
							hash,
							artifact.baseHash,
							artifact.baseTree,
							artifact.resultTree,
						]),
					}
				: undefined
		return { artifact, contents, paths: [...new Set(paths)], intent }
	}

	// Persist approval before mutating Git. The marker alone never proves that apply succeeded.
	private async recordIntent({ file, identity }: NonNullable<PreparedArtifact["intent"]>) {
		const handle = await fs.open(file, "wx", 0o600).catch(async (error: NodeJS.ErrnoException) => {
			if (error.code !== "EEXIST" || (await fs.readFile(file, "utf8")) !== identity) throw error
			return undefined
		})
		if (!handle) return
		try {
			await handle.writeFile(identity)
			await handle.sync()
		} finally {
			await handle.close()
		}
	}

	private async matchesAppliedIntent({ intent, artifact, paths }: PreparedArtifact) {
		if (!intent || !artifact.resultTree || !paths.length) return false
		try {
			if ((await fs.readFile(intent.file, "utf8")) !== intent.identity) return false
			// Check only affected paths. Other workers may have staged unrelated files.
			await this.git(["--literal-pathspecs", "diff", "--quiet", "--cached", artifact.resultTree, "--", ...paths])
			return true
		} catch {
			return false
		}
	}

	private async git(args: string[]): Promise<string> {
		const { stdout } = await execFileAsync("git", args, { cwd: this.cwd, maxBuffer: 10 * 1024 * 1024 })
		return stdout.trim()
	}
}

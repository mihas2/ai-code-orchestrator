import { z } from "zod"
import type { PlanNodeInput, ContextContract } from "./types"
import { validateDag } from "./dag"

const scope = z
	.object({
		include: z.array(z.string()),
		exclude: z.preprocess(
			(value) => (value == null || value === "" ? [] : typeof value === "string" ? [value] : value),
			z.array(z.string()),
		),
		write: z.array(z.string()).optional(),
		allowOverlapWith: z.array(z.string()).optional(),
	})
	.strict()
const node = z
	.object({
		id: z.string().min(1).max(100),
		role: z.string().min(1).max(100),
		mode: z.string().min(1).max(100),
		objective: z.string().min(1),
		acceptanceCriteria: z.array(z.string().min(1)),
		constraints: z.array(z.string()),
		fileScopes: scope,
		dependencies: z.array(z.string()),
		tokenBudget: z.number().int().positive(),
	})
	.strict()
const planSchema = z.object({ version: z.literal(1), nodes: z.array(node).min(1).max(64) }).strict()
export type PlannerPlan = z.infer<typeof planSchema>
export interface PlannerLimits {
	modes: readonly string[]
	allowedScopes: readonly string[]
	roles?: readonly string[]
	/** Reject plans that cannot execute a review-only goal with a reviewer child. */
	reviewOnly?: boolean
	logger?: (level: "info" | "debug", message: string) => void
	maxChildTokens?: number
	maxRunTokens?: number
}

const unsafe = /(^|[\\/])\.\.(?:[\\/]|$)|^(?:[a-zA-Z]:|[\\/]{2})|\0/
const gitMetadata = /(^|[\\/])\.git(?:[\\/]|$)/i
function within(path: string, allowed: readonly string[]) {
	return allowed.some(
		(root) => root === "." || path === root || path.startsWith(root.endsWith("/") ? root : `${root}/`),
	)
}
function extractBalancedJson(raw: string, start: number): string | undefined {
	const stack: string[] = []
	let inString = false
	let escaped = false
	for (let i = start; i < raw.length; i++) {
		const char = raw[i]
		if (inString) {
			if (escaped) escaped = false
			else if (char === "\\") escaped = true
			else if (char === '"') inString = false
			continue
		}
		if (char === '"') {
			inString = true
			continue
		}
		if (char === "{" || char === "[") stack.push(char === "{" ? "}" : "]")
		else if (char === "}" || char === "]") {
			if (stack.at(-1) !== char) return undefined
			stack.pop()
			if (stack.length === 0) return raw.slice(start, i + 1)
		}
	}
	return undefined
}

function plannerJsonCandidates(raw: string): string[] {
	const candidates: string[] = []
	for (let i = 0; i < raw.length; i++) {
		if (raw[i] !== "{" && raw[i] !== "[") continue
		const candidate = extractBalancedJson(raw, i)
		if (candidate) {
			candidates.push(candidate)
			i += candidate.length - 1
		}
	}
	return candidates
}

export function extractPlannerJson(raw: string): string {
	const start = raw.search(/[\[{]/)
	if (start === -1) throw new Error("Planner returned malformed JSON: no JSON object or array found")
	const candidate = extractBalancedJson(raw, start)
	if (!candidate) throw new Error("Planner returned malformed JSON: incomplete JSON value")
	return candidate
}

// Keep linear phases of one coding assignment in one conversation. Never collapse
// forks, joins, role boundaries or nodes with incompatible access constraints.
function combineCodingPhases(input: PlannerPlan["nodes"], limit = Infinity) {
	const nodes = [...input]
	for (const first of nodes.slice()) {
		if (!nodes.includes(first) || first.mode !== "code") continue
		const phases = [first]
		while (true) {
			const previous = phases[phases.length - 1]
			const children = nodes.filter((n) => n.dependencies.includes(previous.id))
			const next = children[0]
			if (
				children.length !== 1 ||
				next.dependencies.length !== 1 ||
				phases.includes(next) ||
				next.mode !== first.mode ||
				next.role !== first.role ||
				JSON.stringify(next.fileScopes) !== JSON.stringify(first.fileScopes) ||
				JSON.stringify(next.constraints) !== JSON.stringify(first.constraints) ||
				phases.reduce((total, n) => total + n.tokenBudget, next.tokenBudget) > limit ||
				first.fileScopes.allowOverlapWith?.length
			)
				break
			phases.push(next)
		}
		if (phases.length < 2) continue
		const removed = new Set(phases.slice(1).map((n) => n.id))
		if (nodes.some((n) => n.fileScopes.allowOverlapWith?.some((id) => removed.has(id)))) continue
		first.objective = phases.map((n, i) => i + 1 + ". " + n.objective).join("\n")
		first.acceptanceCriteria = [...new Set(phases.flatMap((n) => n.acceptanceCriteria))]
		first.tokenBudget = phases.reduce((total, n) => total + n.tokenBudget, 0)
		for (const n of phases.slice(1)) nodes.splice(nodes.indexOf(n), 1)
		for (const n of nodes) n.dependencies = n.dependencies.map((id) => (removed.has(id) ? first.id : id))
	}
	return nodes
}

export function parseAndValidatePlan(raw: string, limits: PlannerLimits): PlanNodeInput[] {
	const candidates = plannerJsonCandidates(raw)
	if (candidates.length === 0) {
		throw new Error(
			raw.search(/[\[{]/) === -1
				? "Planner returned malformed JSON: no JSON object or array found"
				: "Planner returned malformed JSON: incomplete JSON value",
		)
	}
	let lastError: Error | undefined
	for (const candidate of candidates) {
		let value: unknown
		try {
			value = JSON.parse(candidate)
		} catch {
			lastError = new Error("Planner returned malformed JSON: invalid JSON value")
			continue
		}
		const parsed = planSchema.safeParse(value)
		if (!parsed.success) {
			lastError = new Error(
				`Planner returned invalid plan: ${parsed.error.issues.map((i) => i.path.join(".")).join(", ")}`,
			)
			continue
		}
		const issues: string[] = []
		const unknownRoles = new Set<string>()
		if (limits.reviewOnly && !parsed.data.nodes.some((n) => n.role === "reviewer" && n.mode === "reviewer"))
			issues.push("review_only_requires_reviewer_node")
		for (const n of parsed.data.nodes) {
			if (limits.roles && !limits.roles.includes(n.role) && !unknownRoles.has(n.role)) {
				unknownRoles.add(n.role)
				limits.logger?.(
					"info",
					`Plan includes unknown role '${n.role}', may fallback to default during resolution`,
				)
			}
			if (!limits.modes.includes(n.mode)) issues.push(`unsupported_mode:${n.mode}`)
			if (limits.maxChildTokens !== undefined && n.tokenBudget > limits.maxChildTokens)
				issues.push(`child_budget:${n.id}`)
			for (const field of ["include", "write", "exclude"] as const) {
				for (const path of n.fileScopes[field] ?? []) {
					// Excluding Git metadata only narrows access. Path validation still applies to every field.
					if (
						unsafe.test(path) ||
						!within(path, limits.allowedScopes) ||
						(field !== "exclude" && gitMetadata.test(path))
					)
						issues.push(`unsafe_scope:${n.id}:${field}:${path}`)
				}
			}
		}
		if (
			limits.maxRunTokens !== undefined &&
			parsed.data.nodes.reduce((s, n) => s + n.tokenBudget, 0) > limits.maxRunTokens
		)
			issues.push("run_budget")
		const checkGraph = (nodes: PlannerPlan["nodes"]) =>
			validateDag(
				nodes.map((n) => ({
					nodeId: n.id,
					role: n.role,
					mode: n.mode,
					title: n.objective.slice(0, 120),
					objective: n.objective,
					dependsOn: n.dependencies,
					inputContract: { fileScopes: n.fileScopes } as ContextContract,
				})),
			)
		const graphErrors = checkGraph(parsed.data.nodes).filter((issue) => issue.code !== "duplicate_write_scope")
		const nodes =
			issues.length || graphErrors.length
				? parsed.data.nodes
				: combineCodingPhases(parsed.data.nodes, limits.maxChildTokens)
		issues.push(...checkGraph(nodes).map((i) => i.code))
		if (issues.length) {
			lastError = new Error(`Planner plan rejected: ${issues.join(", ")}`)
			continue
		}
		return nodes.map((n) => ({
			nodeId: n.id,
			role: n.role,
			mode: n.mode,
			title: n.objective.slice(0, 120),
			objective: n.objective,
			dependsOn: n.dependencies,
			inputContract: {
				contractVersion: 1,
				runId: "",
				nodeId: n.id,
				goal: "",
				objective: n.objective,
				acceptanceCriteria: n.acceptanceCriteria,
				constraints: n.constraints,
				mode: n.mode,
				fileScopes: n.fileScopes,
				dependencySummaries: [],
				relevantFacts: [],
				allowedTools: [],
				outputRequirements: ["Return a verified ResultContract"],
				tokenBudget: n.tokenBudget,
				parentContextDigest: "",
			},
		}))
	}
	throw lastError ?? new Error("Planner returned malformed JSON: invalid JSON value")
}

export function isReviewOnlyGoal(goal: string): boolean {
	const reviewIntent =
		/\b(review|audit|inspect|assess|find regressions?)\b|(?:^|\s)(ревью|аудит|провер(?:ь|ить|ка)|проанализир(?:уй|овать))(?=\s|$)/iu
	const changeIntent =
		/\b(implement|fix|change|modify|write|refactor)\b|(?:^|\s)(реализ(?:уй|овать)|исправ(?:ь|ить)|измен(?:и|ить)|напиш(?:и|ите)|рефактор(?:инг|ить))(?=\s|$)/iu
	return reviewIntent.test(goal) && !changeIntent.test(goal)
}

export function validateReviewOnlyPlan(goal: string, nodes: readonly PlanNodeInput[]): void {
	if (isReviewOnlyGoal(goal) && !nodes.some((node) => node.role === "reviewer" && node.mode === "reviewer"))
		throw new Error("Review-only plan rejected: reviewer node is required")
}

export function redactPlannerContext(text: string, maxChars = 12000) {
	return text.replace(/(?:api[_-]?key|token|secret|password)\s*[:=]\s*\S+/gi, "[REDACTED]").slice(0, maxChars)
}

import fs from "fs"
import path from "path"
import { minimatch } from "minimatch"
import { z } from "zod"

import type { BudgetUsage, FileScopes, ResultContract } from "./types"

const testResultSchema = z
	.object({
		command: z.string().min(1),
		passed: z.boolean(),
		exitCode: z.number().int().optional(),
		outputRef: z.string().min(1).optional(),
	})
	.strict()

export const resultContractSchema = z
	.object({
		contractVersion: z.literal(1),
		status: z.enum(["completed", "partial", "failed"]),
		summary: z.string().min(1),
		filesRead: z.array(z.string()),
		filesChanged: z.array(z.string()),
		artifactRefs: z.array(z.string()),
		tests: z.array(testResultSchema),
		assumptions: z.array(z.string()),
		risks: z.array(z.string()),
		openQuestions: z.array(z.string()),
		nextActions: z.array(z.string()),
		findings: z
			.array(
				z
					.object({
						id: z.string().min(1),
						severity: z.enum(["blocker", "major", "minor", "note"]),
						message: z.string().min(1),
						title: z.string().min(1).optional(),
						file: z.string().min(1).optional(),
						line: z.number().int().positive().optional(),
						evidence: z.string().optional(),
						recommendation: z.string().optional(),
						acceptanceCriterionRef: z.string().optional(),
					})
					// Reviewer metadata must neither invalidate findings nor override runtime-owned fields.
					.strip(),
			)
			.optional(),
	})
	.strict()

export interface ResultContractExtraction {
	result: ResultContract
	rawTranscript?: string
	usage: Partial<BudgetUsage>
	route?: { provider?: string; modelId?: string; profileId?: string; role: string }
	artifactRefs: string[]
}

const pemPrivateKeyPattern = /-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?-----END [^-]*PRIVATE KEY-----/gi
const envSecretPattern =
	/\b([A-Z][A-Z0-9_]*(?:API[_-]?KEY|ACCESS[_-]?TOKEN|AUTH[_-]?TOKEN|SECRET|PASSWORD|PRIVATE[_-]?KEY)[A-Z0-9_]*)([ \t]*=[ \t]*)[^\r\n",}]*/g
const namedSecretPattern = /\b(?:api[_-]?key|access[_-]?token|auth[_-]?token|secret|password)\b\s*[:=]\s*([^\s,;"']+)/gi
const bearerPattern = /\bBearer\s+([^\s,;"']+)/gi
const querySecretPattern = /([?&](?:x-api-key|api_key)=)([^&#\s]+)/gi
const jwtPattern = /\b(?:eyJ[A-Za-z0-9_-]{8,}|[A-Za-z0-9_-]{16,})\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g

export function redactResultSecrets(value: string): string {
	return value
		.replace(pemPrivateKeyPattern, "[REDACTED]")
		.replace(envSecretPattern, (_match, key: string, separator: string) => `${key}${separator}[REDACTED]`)
		.replace(namedSecretPattern, "[REDACTED]")
		.replace(bearerPattern, (_match, secret: string) => `Bearer [REDACTED]`)
		.replace(querySecretPattern, (_match, prefix: string) => `${prefix}[REDACTED]`)
		.replace(jwtPattern, "[REDACTED]")
}

// The final report may be fenced or surrounded by prose. Scan once, keeping
// nested objects (especially tests and findings) inside their parent report.
function finalJson(text: string): string | undefined {
	let start = -1
	let depth = 0
	let quoted = false
	let escaped = false
	let last: string | undefined
	for (let i = 0; i < text.length; i++) {
		const char = text[i]
		if (depth === 0) {
			if (char !== "{" && char !== "[") continue
			start = i
			depth = 1
		} else if (quoted) {
			if (escaped) escaped = false
			else if (char === "\\") escaped = true
			else if (char === '"') quoted = false
		} else if (char === '"') quoted = true
		else if (char === "{" || char === "[") depth++
		else if ((char === "}" || char === "]") && --depth === 0) {
			const candidate = text.slice(start, i + 1)
			// A trailing Markdown citation like [1] must not replace the report.
			if (!last || text[start] === "{" || candidate.includes("{")) last = candidate
		}
	}
	// A truncated final report must not resurrect an earlier example.
	return depth ? text.slice(start) : last
}

export function parseWorkerReport(text: string): ResultContract {
	const json = finalJson(text)
	if (!json) throw new Error("result_contract_invalid: expected a JSON report in attempt_completion.result")
	let value: unknown
	try {
		value = JSON.parse(json)
	} catch {
		throw new Error("result_contract_invalid: incomplete or malformed JSON in attempt_completion.result")
	}
	if (
		Array.isArray(value) ||
		(value &&
			typeof value === "object" &&
			"severity" in value &&
			"message" in value &&
			!("contractVersion" in value))
	) {
		throw new Error("result_contract_invalid: return the complete report with review items inside findings[]")
	}
	const parsed = resultContractSchema.safeParse(value)
	if (parsed.success) return parsed.data

	// Report field paths, not the full Zod payload or potentially sensitive model output.
	const issues = parsed.error.issues.slice(0, 4).map((issue) => {
		const field =
			issue.path
				.map((part) => (typeof part === "number" ? "[" + part + "]" : "." + part))
				.join("")
				.slice(1) || "report"
		const detail =
			issue.code === "invalid_enum_value"
				? "expected " + issue.options.join(" | ")
				: issue.code === "unrecognized_keys"
					? "unexpected fields"
					: issue.message
		return field + ": " + detail
	})
	throw new Error("result_contract_invalid: " + issues.join("; "))
}

function realpathWithMissingLeaf(file: string): string {
	let current = file
	const suffix: string[] = []
	while (!fs.lstatSync(current, { throwIfNoEntry: false })) {
		const parent = path.dirname(current)
		if (parent === current) throw new Error(`scope_violation: ${file}`)
		suffix.unshift(path.basename(current))
		current = parent
	}
	return path.join(fs.realpathSync.native(current), ...suffix)
}

function outsideWorkspace(relative: string): boolean {
	return !relative || relative === "." || relative === ".." || relative.startsWith("../") || path.isAbsolute(relative)
}

function normalizeRelative(file: string, cwd: string, field: string) {
	const workspace = fs.existsSync(cwd) ? fs.realpathSync.native(cwd) : path.resolve(cwd)
	const absolute = path.resolve(cwd, file)
	const relative = path.relative(cwd, absolute).split(path.sep).join("/")
	if (outsideWorkspace(relative)) throw new Error(`scope_violation: ${field} (outside workspace): ${file}`)
	const real = realpathWithMissingLeaf(absolute)
	const canonical = path.relative(workspace, real).split(path.sep).join("/")
	if (outsideWorkspace(canonical)) throw new Error(`scope_violation: ${field} (outside workspace): ${file}`)
	return { relative, canonical, absolute }
}

export function matchesScope(file: string, scope: string): boolean {
	const normalized = scope.replace(/^\.\//, "").replace(/\\/g, "/").replace(/\/$/, "")
	if (scope === "." || normalized === "") return true
	if (/[!*?\[\]{}()]/.test(normalized))
		return minimatch(file, normalized, {
			// Match a single normalized path. A leading ! must not invert a permission.
			nonegate: true,
			nocomment: true,
			platform: "linux",
			nocase: process.platform === "win32",
		})
	return file === normalized || file.startsWith(`${normalized}/`)
}

export function assertWorkerWrite(task: Pick<import("../task/Task").Task, "cwd" | "workerPermissions">, file: string) {
	const permissions = task.workerPermissions
	if (!permissions) return
	const scopes = permissions.fileScopes
	if (permissions.readOnly) throw new Error("scope_violation: read only")
	if (!scopes) return
	const { relative, canonical } = normalizeRelative(file, task.cwd, "filesChanged")
	const allowed = scopes.write?.length ? scopes.write : scopes.include.length ? scopes.include : ["."]
	for (const name of new Set([relative, canonical])) {
		if (
			name.split("/").some((part) => part.toLowerCase() === ".git") ||
			scopes.exclude.some((pattern) => matchesScope(name, pattern)) ||
			!allowed.some((pattern) => matchesScope(name, pattern))
		)
			throw new Error("scope_violation: " + relative)
	}
}

function enforceScopes(
	result: ResultContract,
	scopes: FileScopes,
	cwd: string,
	allowSupplementalReads = false,
): ResultContract {
	const allowedRead = scopes.include.length ? scopes.include : ["."]
	const allowedWrite = scopes.write?.length ? scopes.write : allowedRead
	const supplemental = new Set<string>()
	const check = (file: string, field: "filesRead" | "filesChanged") => {
		const { relative, canonical, absolute } = normalizeRelative(file, cwd, field)
		const paths = relative === canonical ? [relative] : [relative, canonical]
		if (paths.some((name) => scopes.exclude.some((pattern) => matchesScope(name, pattern))))
			throw new Error(`scope_violation: ${field} (excluded): ${relative}`)
		const allowed = field === "filesRead" ? allowedRead : allowedWrite
		if (paths.every((name) => allowed.some((pattern) => matchesScope(name, pattern)))) return relative

		// Record additional context already read by a worker. Never extend its write or patch scopes.
		if (
			field === "filesRead" &&
			allowSupplementalReads &&
			canonical === relative &&
			!relative.split("/").some((part) => part.startsWith(".")) &&
			fs.statSync(absolute, { throwIfNoEntry: false })?.isFile()
		) {
			supplemental.add(relative)
			return relative
		}
		throw new Error(
			`scope_violation: ${field} (outside ${field === "filesRead" ? "include" : "write"}): ${relative}`,
		)
	}
	const filesChanged = result.filesChanged.map((file) => check(file, "filesChanged"))
	const filesRead = result.filesRead.map((file) => check(file, "filesRead"))
	const risks = [...result.risks]
	if (supplemental.size)
		risks.push("Additional workspace reads outside planned include: " + [...supplemental].join(", "))
	return { ...result, filesRead, filesChanged, risks }
}

function redactContract(result: ResultContract): ResultContract {
	return JSON.parse(redactResultSecrets(JSON.stringify(result))) as ResultContract
}

export function extractResultContract(input: {
	completionMessages: ReadonlyArray<{ type?: string; ask?: string; say?: string; text?: string; partial?: boolean }>
	apiHistory?: ReadonlyArray<{ role?: string; content?: unknown }>
	fileScopes: FileScopes
	cwd: string
	persistTranscript: boolean
	allowSupplementalReads?: boolean
	usage?: Partial<BudgetUsage>
	route?: ResultContractExtraction["route"]
}): ResultContractExtraction {
	const completion = [...input.completionMessages]
		.reverse()
		.find(
			(message) =>
				message.text &&
				!message.partial &&
				((message.type === "ask" && message.ask === "completion_result") ||
					(message.type === "say" && message.say === "completion_result")),
		)
	const assistant = [...(input.apiHistory ?? [])].reverse().find((message) => message.role === "assistant")
	const assistantText =
		typeof assistant?.content === "string"
			? assistant.content
			: Array.isArray(assistant?.content)
				? assistant.content.map((block: any) => (block?.type === "text" ? block.text : "")).join("\n")
				: ""
	// Only use history when the tool did not provide a final result. An older
	// assistant example must never mask an invalid or out-of-scope completion.
	const text = completion?.text ?? assistantText
	if (!text) throw new Error("result_contract_missing: completed Task has no final completion response")
	const result = redactContract(
		enforceScopes(parseWorkerReport(text), input.fileScopes, input.cwd, input.allowSupplementalReads),
	)
	return {
		result,
		rawTranscript: input.persistTranscript ? redactResultSecrets(text) : undefined,
		usage: input.usage ?? {},
		route: input.route,
		artifactRefs: result.artifactRefs,
	}
}

export const WORKER_REPORT_FORMAT = `Set attempt_completion.result to a string containing ONE complete JSON object with this shape:
{"contractVersion":1,"status":"completed","summary":"Describe the actual outcome","filesRead":[],"filesChanged":[],"artifactRefs":[],"tests":[],"assumptions":[],"risks":[],"openQuestions":[],"nextActions":[],"findings":[]}
Use status "completed", "partial" or "failed" honestly. Include all arrays, using [] when empty. Use workspace-relative paths within the declared scopes. Leave artifactRefs empty. Each entry in tests must contain command (string) and passed (boolean), with optional exitCode (integer) and outputRef (string). Each reviewer finding belongs inside findings[], with id, severity (blocker|major|minor|note) and message as strings. Optional fields are title, file, evidence, recommendation, acceptanceCriterionRef (strings) and line (positive integer). Use only these finding fields. Put supporting details in evidence or recommendation. Omit unavailable optional fields. Never include credentials, tokens, passwords or secret values.`

export const RESULT_CONTRACT_INSTRUCTION = `Begin work immediately by calling the most relevant native inspection or execution tool. Every assistant turn must contain a native tool call. Use attempt_completion only after finishing the work. ${WORKER_REPORT_FORMAT}`

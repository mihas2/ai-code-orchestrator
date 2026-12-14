import { describe, expect, it, vi } from "vitest"
import {
	extractPlannerJson,
	isReviewOnlyGoal,
	parseAndValidatePlan,
	redactPlannerContext,
	validateReviewOnlyPlan,
} from "../planner"

const limits = { modes: ["code", "debug"], allowedScopes: ["src", "."], maxChildTokens: 100, maxRunTokens: 150 }
const plan = (
	nodes: unknown[] = [
		{
			id: "a",
			role: "worker",
			mode: "code",
			objective: "Implement",
			acceptanceCriteria: ["tests pass"],
			constraints: [],
			fileScopes: { include: ["src"], exclude: [], write: ["src/a.ts"] },
			dependencies: [],
			tokenBudget: 10,
		},
	],
) => JSON.stringify({ version: 1, nodes })

describe("planner adapter", () => {
	it("keeps compatible coding phases together and redirects the review handoff", () => {
		const chain = ["Diagnose", "Fix if confirmed", "Test", "Review"].map((objective, i) => ({
			...JSON.parse(plan()).nodes[0],
			id: String(i),
			objective,
			dependencies: i ? [String(i - 1)] : [],
			acceptanceCriteria: [objective],
			role: i === 3 ? "reviewer" : "worker",
			fileScopes: { include: ["src"], write: i === 3 ? [] : ["src/a.ts"] },
		}))
		const result = parseAndValidatePlan(plan(chain), limits)
		expect(result.map((n) => n.nodeId)).toEqual(["0", "3"])
		expect(result[0].inputContract).toMatchObject({
			tokenBudget: 30,
			acceptanceCriteria: ["Diagnose", "Fix if confirmed", "Test"],
		})
		expect(result[1].dependsOn).toEqual(["0"])
		expect(() => parseAndValidatePlan(plan(chain), { ...limits, maxChildTokens: 15 })).toThrow()
	})
	it("preserves separate scopes, parallel branches and joins", () => {
		const nodes = [[], ["0"], ["0"], ["1", "2"], ["3"]].map((dependencies, i) => ({
			...JSON.parse(plan()).nodes[0],
			id: String(i),
			dependencies,
			fileScopes: { include: ["src"], write: ["src/" + i] },
		}))
		expect(parseAndValidatePlan(plan(nodes), limits).map((n) => n.dependsOn)).toEqual(
			nodes.map((n) => n.dependencies),
		)
	})
	it("parses a valid plan", () => expect(parseAndValidatePlan(plan(), limits)[0].nodeId).toBe("a"))
	it("normalizes omitted, null and single-pattern exclusions across four nodes", () => {
		const nodes = [undefined, null, ".git/**", ["vendor/**"]].map((exclude, index) => ({
			...JSON.parse(plan()).nodes[0],
			id: "n" + index,
			fileScopes: { include: ["src"], exclude },
		}))
		const scopes = parseAndValidatePlan(plan(nodes), limits).map((node) => node.inputContract.fileScopes)
		expect(scopes.map((scope) => scope.exclude)).toEqual([[], [], [".git/**"], ["vendor/**"]])
	})
	it.each([false, 42, { pattern: "src" }, ["src", null], "../private"])(
		"rejects malformed or unsafe exclusions %j",
		(exclude) => {
			const node = JSON.parse(plan()).nodes[0]
			node.fileScopes.exclude = exclude
			expect(() => parseAndValidatePlan(plan([node]), limits)).toThrow(/exclude/)
		},
	)
	it("preserves Git exclusions across independent nodes", () => {
		const exclude = [".git/**", "**/.git/**", ".git"]
		const nodes = ["n1", "n2", "n3"].map((id) => ({
			...JSON.parse(plan()).nodes[0],
			id,
			fileScopes: { include: ["src"], write: ["src/" + id], exclude },
		}))
		const result = parseAndValidatePlan(plan(nodes), limits)
		expect(result.map((node) => node.inputContract.fileScopes.exclude)).toEqual([exclude, exclude, exclude])
	})
	it.each([
		["include", ".git/**"],
		["write", ".git/**"],
		["write", "src\\.git\\config"],
		["exclude", "../.git/**"],
		["exclude", "C:\\.git\\**"],
		["exclude", ".git/\0"],
	])("rejects unsafe %s scope %s", (field, path) => {
		const node = JSON.parse(plan()).nodes[0]
		node.fileScopes[field] = [path]
		expect(() => parseAndValidatePlan(plan([node]), limits)).toThrow("unsafe_scope:a:" + field + ":" + path)
	})
	it("keeps plans with unknown roles and logs a diagnostic", () => {
		const logger = vi.fn()
		const result = parseAndValidatePlan(plan([{ ...JSON.parse(plan()).nodes[0], role: "future-role" }]), {
			...limits,
			roles: ["worker"],
			logger,
		})
		expect(result).toHaveLength(1)
		expect(logger).toHaveBeenCalledWith(
			"info",
			"Plan includes unknown role 'future-role', may fallback to default during resolution",
		)
	})
	it.each([
		["plain JSON", plan()],
		["fenced JSON", `\`\`\`json\n${plan()}\n\`\`\``],
		["surrounded JSON", `Here is the plan:\n${plan()}\nThat is all.`],
	])("extracts %s", (_, raw) => expect(parseAndValidatePlan(raw, limits)[0].nodeId).toBe("a"))
	it("extracts arrays while preserving nested strings", () =>
		expect(extractPlannerJson('prefix ["} ]", {"ok": true}] suffix')).toBe('["} ]", {"ok": true}]'))
	it("uses the second balanced JSON candidate when the first is invalid", () => {
		const raw = `{"version":1,"nodes":[]}\n${plan()}`
		expect(parseAndValidatePlan(raw, limits)[0].nodeId).toBe("a")
	})
	it("rejects a Russian review request when the planner returns an orchestrator child", () => {
		const goal = "сделай ревью проекта" // Russian: "do a project review" - intentional multilingual test fixture
		const nodes = parseAndValidatePlan(
			plan([{ ...JSON.parse(plan()).nodes[0], role: "orchestrator", mode: "orchestrator" }]),
			{
				...limits,
				modes: [...limits.modes, "orchestrator"],
			},
		)
		expect(isReviewOnlyGoal(goal)).toBe(true)
		expect(() => validateReviewOnlyPlan(goal, nodes)).toThrow("reviewer node is required")
	})
	it("rejects review-only plans without a reviewer child", () => {
		const nodes = parseAndValidatePlan(plan(), limits)
		expect(() => validateReviewOnlyPlan("Review the completed implementation for regressions", nodes)).toThrow(
			"reviewer node is required",
		)
	})
	it("accepts review-only plans with a reviewer child", () => {
		const reviewerPlan = plan([{ ...JSON.parse(plan()).nodes[0], role: "reviewer", mode: "reviewer" }])
		const nodes = parseAndValidatePlan(reviewerPlan, { ...limits, modes: [...limits.modes, "reviewer"] })
		expect(() => validateReviewOnlyPlan("Audit the completed implementation", nodes)).not.toThrow()
	})
	it("rejects completely invalid input", () => {
		expect(() => parseAndValidatePlan("", limits)).toThrow("malformed JSON")
		expect(() => parseAndValidatePlan("{", limits)).toThrow("malformed JSON")
	})
	it("reports schema validation separately", () =>
		expect(() => parseAndValidatePlan('{"version":1,"nodes":[]}', limits)).toThrow("invalid plan"))
	it("rejects cycles", () =>
		expect(() =>
			parseAndValidatePlan(
				plan([
					{
						id: "a",
						role: "worker",
						mode: "code",
						objective: "a",
						acceptanceCriteria: [],
						constraints: [],
						fileScopes: { include: ["src"], exclude: [] },
						dependencies: ["b"],
						tokenBudget: 1,
					},
					{
						id: "b",
						role: "worker",
						mode: "code",
						objective: "b",
						acceptanceCriteria: [],
						constraints: [],
						fileScopes: { include: ["src"], exclude: [] },
						dependencies: ["a"],
						tokenBudget: 1,
					},
				]),
				limits,
			),
		).toThrow("cycle"))
	it("rejects unsafe scopes and unsupported modes", () =>
		expect(() =>
			parseAndValidatePlan(
				plan([
					{
						id: "a",
						role: "worker",
						mode: "shell",
						objective: "a",
						acceptanceCriteria: [],
						constraints: [],
						fileScopes: { include: ["../secret"], exclude: [] },
						dependencies: [],
						tokenBudget: 1,
					},
				]),
				limits,
			),
		).toThrow("unsupported_mode"))
	it("redacts secrets and bounds context", () =>
		expect(redactPlannerContext("api_key=secret ".repeat(1000))).not.toContain("secret"))
})

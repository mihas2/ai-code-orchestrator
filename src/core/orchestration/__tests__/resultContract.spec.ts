import { describe, expect, it } from "vitest"

import { extractResultContract } from "../resultContract"

const valid = {
	contractVersion: 1,
	status: "completed",
	summary: "Implemented safely",
	filesRead: ["src/a.ts"],
	filesChanged: ["src/a.ts"],
	artifactRefs: ["artifact:test-output"],
	tests: [{ command: "pnpm vitest", passed: true, exitCode: 0, outputRef: "artifact:test-output" }],
	assumptions: [],
	risks: [],
	openQuestions: [],
	nextActions: [],
}

const extract = (text: string, options: { persistTranscript?: boolean; write?: string[] } = {}) =>
	extractResultContract({
		completionMessages: [{ type: "ask", ask: "completion_result", text }],
		fileScopes: { include: ["src"], exclude: ["src/private"], write: options.write ?? ["src"] },
		cwd: "/workspace",
		persistTranscript: options.persistTranscript ?? false,
		usage: { inputTokens: 10, outputTokens: 5 },
		route: { provider: "test", modelId: "model", profileId: "profile", role: "worker" },
	})

describe("ResultContract extraction", () => {
	const finding = {
		id: "traffic-filter",
		severity: "minor",
		message: "Traffic type is set here",
		file: "src/a.ts",
		line: 12,
		acceptanceCriterionRef: "filter",
	}

	it("keeps all review findings in the outer report, including quoted braces", () => {
		const report = { ...valid, summary: 'Found "{" and }', findings: [finding, { ...finding, id: "another" }] }
		expect(extract("Review\n" + JSON.stringify(report)).result).toEqual(report)
	})

	it("keeps all three findings but drops extra model metadata before returning them to the parent", () => {
		const findings = ["one", "two", "three"].map((id) => ({ ...finding, id }))
		const report = {
			...valid,
			findings: findings.map((item) => ({
				...item,
				confidence: 0.9,
				category: "logic",
				nodeId: "untrusted",
				metadata: { source: "review" },
			})),
		}
		expect(extract(JSON.stringify(report)).result).toEqual({ ...valid, findings })
	})

	it("still validates known finding fields and rejects unexpected report and test fields", () => {
		const findings = [{ ...finding, severity: "unknown", confidence: 1 }]
		expect(() => extract(JSON.stringify({ ...valid, findings }))).toThrow("findings[0].severity")
		expect(() => extract(JSON.stringify({ ...valid, extra: true }))).toThrow("report: unexpected fields")
		const tests = [{ ...valid.tests[0], extra: true }]
		expect(() => extract(JSON.stringify({ ...valid, tests }))).toThrow("tests[0]: unexpected fields")
	})

	it("reports the actual invalid field instead of replacing it with the last finding's schema error", () => {
		const report = { ...valid, findings: [{ ...finding, line: "12" }, finding] }
		expect(() => extract(JSON.stringify(report))).toThrow(/findings\[0\]\.line/)
		expect(() => extract(JSON.stringify({ ...valid, tests: undefined, findings: [finding] }))).toThrow(
			/tests: Required/,
		)
	})

	it("does not mistake a standalone finding, an array or a nested example for a completed report", () => {
		for (const text of [JSON.stringify(finding), JSON.stringify([finding]), JSON.stringify(["example", valid])]) {
			expect(() => extract(text)).toThrow(/findings/)
		}
		expect(() => extract(JSON.stringify({ example: valid }))).toThrow("result_contract_invalid")
		expect(() => extract(JSON.stringify({ ...valid, findings: [finding] }).slice(0, -1))).toThrow(/JSON/)
	})

	it("does not reuse a previous valid report when the final completion is invalid", () => {
		expect(() =>
			extractResultContract({
				completionMessages: [{ type: "say", say: "completion_result", text: JSON.stringify(finding) }],
				apiHistory: [{ role: "assistant", content: JSON.stringify(valid) }],
				fileScopes: { include: ["src"], exclude: [] },
				cwd: "/workspace",
				persistTranscript: false,
			}),
		).toThrow("result_contract_invalid")
	})

	it("uses the last report in prose and never falls back to an earlier success on schema or scope errors", () => {
		const earlier = JSON.stringify(valid)
		const final = { ...valid, status: "failed", summary: "Not finished" }
		expect(extract(earlier + "\nFinal: " + JSON.stringify(final)).result).toEqual(final)
		expect(() => extract(earlier + "\n" + JSON.stringify({ ...final, summary: null }))).toThrow(/summary/)
		expect(() => extract(earlier + "\n" + JSON.stringify({ ...final, filesRead: ["../outside"] }))).toThrow(
			"scope_violation",
		)
	})

	it("extracts a valid contract and snapshots metadata", () => {
		const output = extract(JSON.stringify(valid))
		expect(output.result).toEqual(valid)
		expect(output.artifactRefs).toEqual(["artifact:test-output"])
		expect(output.usage).toEqual({ inputTokens: 10, outputTokens: 5 })
		expect(output.route?.modelId).toBe("model")
		expect(output.rawTranscript).toBeUndefined()
	})

	it("handles fenced JSON surrounded by prose", () => {
		const output = extract(`Done.\n\n\`\`\`json\n${JSON.stringify(valid)}\n\`\`\`\nThanks. [1]`)
		expect(output.result.summary).toBe("Implemented safely")
	})

	it("rejects malformed or missing contracts", () => {
		expect(() => extract("not json")).toThrow("result_contract_invalid")
		expect(() =>
			extractResultContract({
				completionMessages: [],
				fileScopes: { include: ["src"], exclude: [] },
				cwd: "/workspace",
				persistTranscript: false,
			}),
		).toThrow("result_contract_missing")
	})

	it("rejects read, write, exclusion, and traversal scope violations", () => {
		expect(() => extract(JSON.stringify({ ...valid, filesChanged: ["docs/a.md"] }))).toThrow("scope_violation")
		expect(() => extract(JSON.stringify({ ...valid, filesChanged: ["src/private/key.ts"] }))).toThrow(
			"scope_violation",
		)
		expect(() => extract(JSON.stringify({ ...valid, filesRead: ["../secret"] }))).toThrow("scope_violation")
		expect(() => extract(JSON.stringify(valid), { write: ["src/generated"] })).toThrow("scope_violation")
	})

	it("redacts secrets in contracts and optional raw transcripts", () => {
		const secret = { ...valid, summary: "api_key=sk-live-secret" }
		const output = extract(`Bearer abc123\n${JSON.stringify(secret)}`, { persistTranscript: true })
		expect(output.result.summary).toContain("[REDACTED]")
		expect(output.rawTranscript).not.toContain("abc123")
		expect(output.rawTranscript).not.toContain("sk-live-secret")
	})

	it("uses the actual assistant history when completion messages are unavailable", () => {
		const output = extractResultContract({
			completionMessages: [],
			apiHistory: [{ role: "assistant", content: [{ type: "text", text: JSON.stringify(valid) }] }],
			fileScopes: { include: ["src"], exclude: [] },
			cwd: "/workspace",
			persistTranscript: false,
		})
		expect(output.result.status).toBe("completed")
	})
})

import { mkdtempSync, mkdirSync, symlinkSync, writeFileSync, rmSync } from "fs"
import os from "os"
import path from "path"
import { afterEach, describe, expect, it } from "vitest"

import { assertWorkerWrite, extractResultContract, matchesScope } from "../resultContract"

const tempDirectories: string[] = []

const valid = {
	contractVersion: 1 as const,
	status: "completed" as const,
	summary: "Scope test",
	filesRead: ["src/a/generated.ts"],
	filesChanged: ["src/a/generated.ts"],
	artifactRefs: [],
	tests: [],
	assumptions: [],
	risks: [],
	openQuestions: [],
	nextActions: [],
}

const extract = (cwd: string, result: typeof valid, include: string[], write = include) =>
	extractResultContract({
		completionMessages: [{ type: "ask", ask: "completion_result", text: JSON.stringify(result) }],
		fileScopes: { include, exclude: [], write },
		cwd,
		persistTranscript: false,
	})

afterEach(() => {
	for (const directory of tempDirectories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

describe("ResultContract scope enforcement", () => {
	it("retains a supporting test read outside the planned sources without granting write access", () => {
		const cwd = mkdtempSync(path.join(os.tmpdir(), "worker-report-"))
		tempDirectories.push(cwd)
		const test = "tests/Api/StatusCest.php"
		mkdirSync(path.join(cwd, "tests/Api"), { recursive: true })
		writeFileSync(path.join(cwd, test), "test")
		const report = (filesChanged: string[], exclude: string[] = [], read = test) =>
			extractResultContract({
				completionMessages: [
					{
						type: "say",
						say: "completion_result",
						text: JSON.stringify({ ...valid, filesRead: [read], filesChanged }),
					},
				],
				fileScopes: { include: ["src/**"], exclude },
				cwd,
				persistTranscript: false,
				allowSupplementalReads: true,
			})
		const { result } = report([])
		expect(result.filesRead).toEqual([test])
		expect(result.risks.join(" ")).toContain(test)
		expect(result.summary).toBe(valid.summary)
		expect(() => report([test])).toThrow("filesChanged")
		expect(() => report([], ["tests/**"])).toThrow("filesRead (excluded)")
		expect(() => report([], [], "tests/missing.php")).toThrow("filesRead")
		expect(() => report([], [], "..")).toThrow("filesRead")
		expect(() => report([], [], "../outside.php")).toThrow("filesRead")
		symlinkSync(path.join(cwd, "tests"), path.join(cwd, "alias"), "junction")
		expect(() => report([], ["tests/**"], "alias/Api/StatusCest.php")).toThrow("filesRead")
	})

	it("uses glob semantics instead of treating ** as a directory prefix", () => {
		expect(() =>
			extract("/workspace", { ...valid, filesRead: ["src/private/secret.ts"] }, ["src/**/generated.ts"]),
		).toThrow("scope_violation")
		expect(extract("/workspace", valid, ["src/**/generated.ts"]).result.filesRead).toEqual(["src/a/generated.ts"])
	})

	it("rejects a path whose realpath escapes the workspace through a symlink", () => {
		const cwd = mkdtempSync(path.join(os.tmpdir(), "result-contract-scope-"))
		tempDirectories.push(cwd)
		const outside = mkdtempSync(path.join(os.tmpdir(), "result-contract-outside-"))
		tempDirectories.push(outside)
		mkdirSync(path.join(cwd, "src"))
		writeFileSync(path.join(outside, "secret.ts"), "secret")
		symlinkSync(outside, path.join(cwd, "src", "linked"), "junction")

		expect(() => extract(cwd, { ...valid, filesRead: ["src/linked/secret.ts"] }, ["."])).toThrow("scope_violation")
	})

	it("handles workspace root, nesting, and traversal boundaries", () => {
		const cwd = mkdtempSync(path.join(os.tmpdir(), "result-contract-scope-"))
		tempDirectories.push(cwd)
		mkdirSync(path.join(cwd, "src"))
		writeFileSync(path.join(cwd, "src", "file.ts"), "ok")

		expect(() => extract(cwd, { ...valid, filesRead: ["."] }, ["."])).toThrow("scope_violation")
		expect(extract(cwd, { ...valid, filesRead: ["src/file.ts"] }, ["."]).result.filesRead).toEqual(["src/file.ts"])
		expect(() => extract(cwd, { ...valid, filesRead: ["../outside.ts"] }, ["."])).toThrow("scope_violation")
	})
})

it("checks actual write paths before a worker edits a shared directory", () => {
	const cwd = mkdtempSync(path.join(os.tmpdir(), "worker-guard-"))
	tempDirectories.push(cwd)
	mkdirSync(path.join(cwd, "src"))
	mkdirSync(path.join(cwd, "private"))
	symlinkSync(path.join(cwd, "private"), path.join(cwd, "src", "alias"), "junction")
	const task = {
		cwd,
		workerPermissions: {
			allowWorkerMcp: false,
			allowWorkerCommands: false,
			fileScopes: { include: ["."], write: ["src"], exclude: ["src/generated"] },
		},
	}
	expect(() => assertWorkerWrite(task, "src/new.ts")).not.toThrow()
	for (const file of ["../out", "src/alias/private.ts", "src/generated/a", "src/.git/config", "other.ts"])
		expect(() => assertWorkerWrite(task, file)).toThrow()
	expect(() =>
		assertWorkerWrite({ ...task, workerPermissions: { ...task.workerPermissions, readOnly: true } }, "src/new.ts"),
	).toThrow()
})

it("checks standard worker exclusions and glob scopes on older extension hosts", () => {
	const cwd = mkdtempSync(path.join(os.tmpdir(), "worker-glob-"))
	tempDirectories.push(cwd)
	const task = {
		cwd,
		workerPermissions: {
			allowWorkerMcp: false,
			allowWorkerCommands: false,
			fileScopes: { include: ["src/**/*.{ts,js}"], exclude: [".git/**", "**/.git/**", "src/**/generated.*"] },
		},
	}
	expect(() => assertWorkerWrite(task, "src/main.ts")).not.toThrow()
	expect(() => assertWorkerWrite(task, "src/lib/main.js")).not.toThrow()
	for (const file of ["src/lib/generated.ts", "src/.git/config.ts", "src/main.json", "other/main.js"])
		expect(() => assertWorkerWrite(task, file)).toThrow("scope_violation")
	expect(matchesScope("private/file", "!src/**")).toBe(false)
})

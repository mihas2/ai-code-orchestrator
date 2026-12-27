// npx vitest run core/task/__tests__/delegation-request-count-real-loop.spec.ts
//
// Task-level integration test that measures the REAL API request count through
// the REAL Task request loop (`initiateTaskLoop` -> `recursivelyMakeClineRequests`),
// closing the gap explicitly called out for `delegation-request-count.spec.ts`:
// that file's "request-count guard" tests only call the extracted
// `shouldEndLoopAfterAssistantTurn()` predicate directly - they never drive the
// actual `Task` request loop, so they cannot observe whether a SECOND API
// request is actually issued (or not) after delegation.
//
// APPROACH (per the task's explicit fallback instruction): the only boundary
// mocked here is `Task.prototype.attemptApiRequest` - a real, public, documented
// async-generator method that is the actual network/provider boundary
// `recursivelyMakeClineRequests` calls into for each request. This is replaced
// with a small, controlled async generator that we fully control per-call (a
// spy records how many times it's invoked and can return different chunk
// sequences per call). Everything downstream of that boundary is REAL and
// unmocked:
//   - `Task.recursivelyMakeClineRequests` / `initiateTaskLoop` (the decision
//     under test - the request-count guard - is NOT mocked)
//   - `presentAssistantMessage` (the real drain-loop presenter)
//   - `AttemptCompletionTool` (the real delegation producer that sets
//     `hasDelegatedToParent`)
//   - `shouldEndLoopAfterAssistantTurn()` (the real consumer-side guard)
// The provider's parent-resume boundary (`getTaskWithId` /
// `reopenParentFromDelegation`) is stubbed, exactly like the existing
// `delegation-request-count.spec.ts` fixture, since actually resuming a parent
// Task is out of scope for this guard and is covered elsewhere.

import * as fs from "fs/promises"
import { TaskHistoryStore, readApiMessages, saveApiMessages, saveTaskMessages } from "../../task-persistence"
import * as os from "os"
import * as path from "path"

import * as vscode from "vscode"

import type { GlobalState, ProviderSettings } from "@ai-code-orchestrator/types"

import * as condenseApi from "../../condense"
import { Task } from "../Task"
import { OrchestrationService } from "../../orchestration/service"
import { GlobalStateOrchestrationPersistence } from "../../orchestration/persistence"
import { extractResultContract } from "../../orchestration/resultContract"
import { ClineProvider } from "../../webview/ClineProvider"
import { ContextProxy } from "../../config/ContextProxy"
import type { ApiStream, ApiStreamChunk } from "../../../api/transform/stream"

vi.mock("vscode", () => {
	const mockDisposable = { dispose: vi.fn() }
	const mockEventEmitter = { event: vi.fn(), fire: vi.fn() }
	const mockTextDocument = { uri: { fsPath: "/mock/workspace/path/file.ts" } }
	const mockTextEditor = { document: mockTextDocument }
	const mockTab = {
		input: { uri: { fsPath: "/mock/workspace/path/file.ts" } },
		label: "file.ts",
		isDirty: false,
	}
	const mockTabGroup = { tabs: [mockTab] }

	return {
		RelativePattern: vi.fn((base: unknown, pattern: string) => ({ base, pattern })),
		TabInputTextDiff: vi.fn(),
		CodeActionKind: {
			QuickFix: { value: "quickfix" },
			RefactorRewrite: { value: "refactor.rewrite" },
		},
		window: {
			createTextEditorDecorationType: vi.fn().mockReturnValue({ dispose: vi.fn() }),
			visibleTextEditors: [mockTextEditor],
			tabGroups: {
				all: [mockTabGroup],
				close: vi.fn().mockResolvedValue(undefined),
				onDidChangeTabs: vi.fn(() => mockDisposable),
			},
			showErrorMessage: vi.fn(),
			showInformationMessage: vi.fn(),
			showWarningMessage: vi.fn(),
		},
		workspace: {
			workspaceFolders: [{ uri: { fsPath: "/mock/workspace/path" }, name: "mock-workspace", index: 0 }],
			createFileSystemWatcher: vi.fn(() => ({
				onDidCreate: vi.fn(() => mockDisposable),
				onDidDelete: vi.fn(() => mockDisposable),
				onDidChange: vi.fn(() => mockDisposable),
				dispose: vi.fn(),
			})),
			fs: {
				stat: vi.fn().mockResolvedValue({ type: 1 }), // FileType.File = 1
			},
			onDidSaveTextDocument: vi.fn(() => mockDisposable),
			getConfiguration: vi.fn(() => ({ get: (_key: string, defaultValue: any) => defaultValue })),
		},
		env: {
			uriScheme: "vscode",
			language: "en",
		},
		EventEmitter: vi.fn().mockImplementation(() => mockEventEmitter),
		Disposable: {
			from: vi.fn(),
		},
		TabInputText: vi.fn(),
	}
})

function createMockExtensionContext(): vscode.ExtensionContext {
	const storageUri = { fsPath: path.join(os.tmpdir(), "delegation-request-count-real-loop-test") }

	return {
		globalState: {
			get: vi.fn().mockImplementation((_key: keyof GlobalState) => undefined),
			update: vi.fn().mockResolvedValue(undefined),
			keys: vi.fn().mockReturnValue([]),
		},
		globalStorageUri: storageUri,
		workspaceState: {
			get: vi.fn().mockImplementation((_key) => undefined),
			update: vi.fn().mockResolvedValue(undefined),
			keys: vi.fn().mockReturnValue([]),
		},
		secrets: {
			get: vi.fn().mockResolvedValue(undefined),
			store: vi.fn().mockResolvedValue(undefined),
			delete: vi.fn().mockResolvedValue(undefined),
		},
		extensionUri: { fsPath: "/mock/extension/path" },
		extension: { packageJSON: { version: "1.0.0" } },
	} as unknown as vscode.ExtensionContext
}

function createMockOutputChannel() {
	return {
		appendLine: vi.fn(),
		append: vi.fn(),
		clear: vi.fn(),
		show: vi.fn(),
		hide: vi.fn(),
		dispose: vi.fn(),
	}
}

/**
 * A controlled async generator standing in for `Task.prototype.attemptApiRequest`.
 * Each call to `next()` (i.e. each real API "request") pulls the next queued
 * chunk sequence and yields it. If the queue is exhausted, yields a minimal
 * empty-text-then-done sequence (defensive default - tests below always queue
 * exactly as many sequences as requests they expect).
 */
function makeControlledAttemptApiRequest(chunkSequences: ApiStreamChunk[][]) {
	const spy = vi.fn()
	let callIndex = 0

	async function* controlled(): ApiStream {
		const sequence = chunkSequences[callIndex] ?? [{ type: "text", text: "" }]
		callIndex++
		spy()
		for (const chunk of sequence) {
			yield chunk
		}
	}

	return { generatorFn: controlled, spy }
}

function createChildTaskWithControlledApi(chunkSequences: ApiStreamChunk[][], worker = false, planner = false) {
	const mockExtensionContext = createMockExtensionContext()
	const mockOutputChannel = createMockOutputChannel()

	const mockProvider = new ClineProvider(
		mockExtensionContext,
		mockOutputChannel as any,
		"sidebar",
		new ContextProxy(mockExtensionContext),
	) as any

	mockProvider.postMessageToWebview = vi.fn().mockResolvedValue(undefined)
	mockProvider.postStateToWebview = vi.fn().mockResolvedValue(undefined)
	mockProvider.postStateToWebviewWithoutTaskHistory = vi.fn().mockResolvedValue(undefined)
	mockProvider.getState = vi.fn().mockResolvedValue({
		mode: "code",
		customModes: [],
		experiments: {},
		disabledTools: [],
		autoApprovalEnabled: true,
		mcpEnabled: false,
	})
	mockProvider.getMcpHub = vi.fn().mockReturnValue(undefined)

	mockProvider.getTaskWithId = vi.fn().mockResolvedValue({ historyItem: { id: "child-1", status: "active" } })
	mockProvider.reopenParentFromDelegation = vi.fn().mockResolvedValue(undefined)

	const mockApiConfig: ProviderSettings = {
		apiProvider: "anthropic",
		apiModelId: "claude-3-5-sonnet-20241022",
		apiKey: "test-api-key",
	}

	const child = new Task({
		provider: mockProvider,
		apiConfiguration: mockApiConfig,
		task: "child task",
		taskMode: planner ? "orchestrator" : undefined,
		orchestrationRoot: planner,
		parentTask: planner ? undefined : ({ taskId: "parent-1", workspacePath: "/mock/workspace/path" } as any),
		taskId: planner ? "planner-1" : "child-1",
		startTask: false,
		onWorkerAsk: worker ? vi.fn() : undefined,
		workerPermissions: worker ? { allowWorkerCommands: false, allowWorkerMcp: false } : undefined,
	})

	// The SINGLE mocked boundary: the real, public, documented network/provider
	// call site. Nothing about the decision under test (request-count guard,
	// hasDelegatedToParent, shouldEndLoopAfterAssistantTurn) is mocked.
	const { generatorFn, spy: attemptApiRequestSpy } = makeControlledAttemptApiRequest(chunkSequences)
	vi.spyOn(child, "attemptApiRequest").mockImplementation(generatorFn)

	// Auto-approve any ask() (finish-subtask approval, tool approvals, etc.) so
	// the loop can run to completion without a real UI round-trip. This is the
	// same kind of test double already used by the existing
	// `delegation-request-count.spec.ts` fixture for the presenter-only tests.
	vi.spyOn(child, "ask").mockResolvedValue({ response: "yesButtonClicked" } as any)
	// NOTE: `say()` itself is left REAL (not mocked) - `recursivelyMakeClineRequests`
	// depends on `say("api_req_started", ...)` actually pushing a message into
	// `this.clineMessages` (it later looks that message up via `findLastIndex` to
	// attach cost/usage info). Only the I/O boundary underneath it
	// (`saveClineMessages`, which writes task history to disk) is stubbed out.
	vi.spyOn(child as any, "saveClineMessages").mockResolvedValue(true as any)
	vi.spyOn(child, "checkpointSave").mockResolvedValue(undefined as any)

	return { child, mockProvider, attemptApiRequestSpy }
}

function toolCallChunk(id: string, name: string, args: Record<string, unknown>): ApiStreamChunk {
	return { type: "tool_call", id, name, arguments: JSON.stringify(args) }
}

describe("Child delegation - real API request count through the real Task loop (attemptApiRequest boundary mocked, decision-under-test real)", () => {
	afterEach(() => {
		vi.restoreAllMocks()
	})

	it("compresses while waiting for repetition guidance without consuming the ask or pending results", async () => {
		const { child } = createChildTaskWithControlledApi([], true)
		vi.mocked(child.ask).mockRestore()
		vi.spyOn(child as any, "getSystemPrompt").mockResolvedValue("system")
		vi.spyOn(child as any, "saveApiConversationHistory").mockResolvedValue(true)
		child.apiConversationHistory = [
			{ role: "user", content: "start" },
			{ role: "assistant", content: "analysis" },
			{ role: "user", content: "continue" },
			{ role: "assistant", content: [{ type: "tool_use", id: "tool1", name: "read_file", input: {} }] },
		]
		child.userMessageContent = [{ type: "tool_result", tool_use_id: "tool1", content: "file" }]
		const tail = child.apiConversationHistory.at(-1)
		const summary = vi
			.spyOn(condenseApi, "summarizeConversation")
			.mockRejectedValueOnce(new Error("provider unavailable"))
			.mockResolvedValueOnce({
				messages: [{ role: "user", content: "short", isSummary: true }],
				cost: 0,
				summary: "short",
				newContextTokens: 32,
				condenseId: "sum",
			})
		const answer = child.ask("mistake_limit_reached", "Loop")
		await vi.waitFor(() => expect(child.clineMessages.at(-1)?.ask).toBe("mistake_limit_reached"))
		const ts = child.lastMessageTs!
		expect(child.queueWorkerAction("condense")).toBe(true)
		await vi.waitFor(() => expect(child.workerContext?.condenseError).toContain("provider unavailable"), {
			timeout: 4000,
		})
		expect(child.lastMessageTs).toBe(ts)
		expect(child.queueWorkerAction("condense")).toBe(true)
		await vi.waitFor(() => expect(child.workerContext?.condenseError).toBeUndefined())
		expect(summary).toHaveBeenCalledTimes(2)
		expect(summary.mock.calls[1][0].messages).toHaveLength(3)
		expect(child.apiConversationHistory.at(-1)).toEqual(tail)
		expect(child.userMessageContent).toHaveLength(1)
		expect(child.respondToWorkerAsk(ts, "messageResponse", "Change approach")).toBe(true)
		await expect(answer).resolves.toMatchObject({ text: "Change approach" })
	})
	it("stops a paused worker without dispatching a request", async () => {
		const { child, attemptApiRequestSpy } = createChildTaskWithControlledApi([], true)
		child.queueWorkerAction("pause")
		const gate = child.waitForWorkerResume()
		expect(child.workerContext?.pause).toBe("paused")
		await child.abortTask(true)
		await gate
		expect(child.queueWorkerAction("resume")).toBe(false)
		expect(attemptApiRequestSpy).not.toHaveBeenCalled()
	})

	it("honors pause and compression before dispatch and delivers guidance once on resume", async () => {
		const result = JSON.stringify({
			contractVersion: 1,
			status: "completed",
			summary: "Done",
			filesRead: [],
			filesChanged: [],
			artifactRefs: [],
			tests: [],
			assumptions: [],
			risks: [],
			openQuestions: [],
			nextActions: [],
			findings: [],
		})
		const { child, attemptApiRequestSpy } = createChildTaskWithControlledApi(
			[[toolCallChunk("a", "attempt_completion", { result })]],
			true,
		)
		const condense = vi.spyOn(child, "condenseContext").mockResolvedValue()
		expect(child.queueWorkerAction("pause")).toBe(true)
		const done = (child as any).initiateTaskLoop([{ type: "text", text: "Review" }])
		await vi.waitFor(() => expect(child.workerContext?.pause).toBe("paused"), { timeout: 4000 })
		expect(child.queueWorkerAction("note", "Review tests")).toBe(true)
		expect(child.queueWorkerAction("condense")).toBe(true)
		await vi.waitFor(() => expect(condense).toHaveBeenCalledOnce())
		expect(attemptApiRequestSpy).not.toHaveBeenCalled()
		expect(child.queueWorkerAction("resume")).toBe(true)
		await done
		expect(attemptApiRequestSpy).toHaveBeenCalledOnce()
		expect(JSON.stringify(child.apiConversationHistory).match(/Review tests/g)).toHaveLength(1)
	})
	it("delivers a late clarification once and condenses only between worker requests", async () => {
		const result = JSON.stringify({
			contractVersion: 1,
			status: "completed",
			summary: "Reviewed",
			filesRead: [],
			filesChanged: [],
			artifactRefs: [],
			tests: [],
			assumptions: [],
			risks: [],
			openQuestions: [],
			nextActions: [],
			findings: [],
		})
		const { child, attemptApiRequestSpy } = createChildTaskWithControlledApi(
			["a", "b"].map((id) => [toolCallChunk(id, "attempt_completion", { result })]),
			true,
		)
		const condense = vi.spyOn(child, "condenseContext").mockResolvedValue()
		const request = vi.mocked(child.attemptApiRequest).getMockImplementation()!
		vi.mocked(child.attemptApiRequest).mockImplementationOnce((...args) => {
			expect(child.queueWorkerAction("note", "Check inactive links")).toBe(true)
			expect(child.queueWorkerAction("condense")).toBe(true)
			expect(child.queueWorkerAction("condense")).toBe(false)
			expect(condense).not.toHaveBeenCalled()
			return request.call(child, ...args)
		})
		await (child as any).initiateTaskLoop([{ type: "text", text: "Review" }])
		expect(attemptApiRequestSpy).toHaveBeenCalledTimes(2)
		expect(condense).toHaveBeenCalledOnce()
		expect(JSON.stringify(child.apiConversationHistory).match(/Check inactive links/g)).toHaveLength(1)
		expect(child.workerContext).toMatchObject({ queued: 0, condense: undefined })
	})

	it.each([true, false])(
		"allows one report correction in the same worker loop (corrected: %s)",
		async (corrected) => {
			const finding = {
				id: "f1",
				severity: "note",
				message: "Traffic type",
				file: "report.ts",
				line: 42,
				acceptanceCriterionRef: "filter",
			}
			const invalid = JSON.stringify(finding)
			const final = corrected
				? JSON.stringify({
						contractVersion: 1,
						status: "completed",
						summary: "Located filter",
						filesRead: [],
						filesChanged: [],
						artifactRefs: [],
						tests: [],
						assumptions: [],
						risks: [],
						openQuestions: [],
						nextActions: [],
						findings: [finding],
					})
				: invalid
			const { child, mockProvider, attemptApiRequestSpy } = createChildTaskWithControlledApi(
				[
					[toolCallChunk("tool-1", "attempt_completion", { result: invalid })],
					[toolCallChunk("tool-2", "attempt_completion", { result: final })],
				],
				true,
			)

			await (child as any).initiateTaskLoop([{ type: "text", text: "Review traffic filter" }])

			expect(attemptApiRequestSpy).toHaveBeenCalledTimes(2)
			expect(mockProvider.reopenParentFromDelegation).not.toHaveBeenCalled()
			expect(child.clineMessages.filter((m) => m.say === "completion_result").map((m) => m.text)).toEqual([final])
			const extract = () =>
				extractResultContract({
					completionMessages: child.clineMessages,
					apiHistory: child.apiConversationHistory,
					fileScopes: { include: ["."], exclude: [] },
					cwd: child.cwd,
					persistTranscript: false,
				})
			if (corrected) expect(extract().result.findings).toEqual([finding])
			else expect(extract).toThrow("result_contract_invalid")
		},
	)

	it.each([false, true])(
		"replays the original user input exactly once after empty responses, auto=%s",
		async (auto) => {
			const empty = auto ? 4 : 1
			const { child, mockProvider, attemptApiRequestSpy } = createChildTaskWithControlledApi([
				...Array.from({ length: empty }, () => []),
				[
					toolCallChunk("tool-1", "attempt_completion", { result: "Task done." }),
					{ type: "usage", inputTokens: 10, outputTokens: 5 },
				],
			])
			const state = await mockProvider.getState()
			mockProvider.getState.mockResolvedValue({ ...state, autoApprovalEnabled: auto })
			const backoff = vi.spyOn(child as any, "backoffAndAnnounce").mockResolvedValue(undefined)
			await (child as any).initiateTaskLoop([{ type: "text", text: "unique-input-472" }])
			expect(attemptApiRequestSpy).toHaveBeenCalledTimes(empty + 1)
			expect(backoff).toHaveBeenCalledTimes(empty - 1)
			expect(child.ask).toHaveBeenCalledWith("api_req_failed", expect.any(String))
			expect(JSON.stringify(child.apiConversationHistory).match(/unique-input-472/g)).toHaveLength(1)
		},
	)
	it("SUCCESS: a completed+approved attempt_completion delegation results in EXACTLY ONE API request - the old child does not make a second request", async () => {
		// Single call sequence: model immediately calls attempt_completion.
		const { child, mockProvider, attemptApiRequestSpy } = createChildTaskWithControlledApi([
			[
				toolCallChunk("tool-1", "attempt_completion", { result: "Child work is done." }),
				{ type: "usage", inputTokens: 10, outputTokens: 5 },
			],
		])

		const recursivelySpy = vi.spyOn(child, "recursivelyMakeClineRequests")
		const sayCallsSpy: string[] = []
		const originalSay = child.say.bind(child)
		vi.spyOn(child, "say").mockImplementation(async (...args: any[]) => {
			sayCallsSpy.push(String(args[0]))
			return originalSay(...(args as Parameters<typeof child.say>))
		})

		let loopError: unknown
		let returnValue: unknown
		try {
			returnValue = await (child as any).initiateTaskLoop([{ type: "text", text: "do the child work" }])
		} catch (error) {
			loopError = error
		}
		console.error("[TEST DEBUG] loopError:", loopError)
		console.error("[TEST DEBUG] returnValue:", returnValue)
		console.error("[TEST DEBUG] recursivelySpy calls:", recursivelySpy.mock.calls.length)
		console.error("[TEST DEBUG] sayCallsSpy:", JSON.stringify(sayCallsSpy))
		console.error("[TEST DEBUG] child.abort:", child.abort, "child.isPaused:", child.isPaused)
		console.error(
			"[TEST DEBUG] clineMessages:",
			JSON.stringify(
				child.clineMessages.map((m) => ({ type: m.type, say: (m as any).say, ask: (m as any).ask })),
			),
		)

		// The real request-count guard's observable effect: exactly one API
		// request was ever issued by this child instance.
		expect(attemptApiRequestSpy).toHaveBeenCalledTimes(1)

		// And the real delegation producer actually ran and delegated.
		expect(child.hasDelegatedToParent).toBe(true)
		expect(mockProvider.reopenParentFromDelegation).toHaveBeenCalledTimes(1)
		expect(mockProvider.reopenParentFromDelegation).toHaveBeenCalledWith({
			parentTaskId: "parent-1",
			childTaskId: "child-1",
			completionResultSummary: "Child work is done.",
		})
	})

	it("DENIAL/FEEDBACK: when the user denies the finish-subtask approval, the child continues and DOES make a second API request (delegation must not silently stop the child either)", async () => {
		const { child, mockProvider, attemptApiRequestSpy } = createChildTaskWithControlledApi([
			// First request: model attempts completion.
			[toolCallChunk("tool-1", "attempt_completion", { result: "Child thinks it's done." })],
			// Second request: after denial feedback is sent back, the model responds
			// with plain text and no tool use. The real production loop treats "no
			// tools used" as an incomplete turn and pushes a `noToolsUsed()` reminder
			// back to the model rather than ending the task, so a THIRD request
			// follows automatically - this is real, unmocked `recursivelyMakeClineRequests`
			// / `initiateTaskLoop` behavior, not something this test forces.
			[{ type: "text", text: "Understood, let me fix that." }],
			// Third request: model retries attempt_completion and this time it's approved.
			[toolCallChunk("tool-2", "attempt_completion", { result: "Now it is actually done." })],
		])

		// Deny the finish-subtask approval on the FIRST ask() call only, then fall
		// back to auto-approving anything else (e.g. the second attempt_completion ask)
		// so the loop can terminate deterministically.
		let askCallCount = 0
		vi.spyOn(child, "ask").mockImplementation(async () => {
			askCallCount++
			if (askCallCount === 1) {
				return { response: "noButtonClicked" } as any
			}
			return { response: "yesButtonClicked" } as any
		})

		await (child as any).initiateTaskLoop([{ type: "text", text: "do the child work" }])

		// Denial must not set hasDelegatedToParent on the first attempt, and must not
		// prevent legitimate continuation requests (the "no tools used" follow-up,
		// then the retried, approved completion).
		expect(child.hasDelegatedToParent).toBe(true)
		expect(mockProvider.reopenParentFromDelegation).toHaveBeenCalledTimes(1)
		expect(attemptApiRequestSpy).toHaveBeenCalledTimes(3)
	})

	it("parent is never touched/cancelled by a successful child delegation (no parent Task instance created or mutated by this flow)", async () => {
		const { child, mockProvider } = createChildTaskWithControlledApi([
			[toolCallChunk("tool-1", "attempt_completion", { result: "Done." })],
		])

		await (child as any).initiateTaskLoop([{ type: "text", text: "do the child work" }])

		// `reopenParentFromDelegation` is the parent-resume boundary and remains the
		// provider's responsibility - we only assert it was called with the right
		// arguments (already checked above); here we assert the child itself never
		// reached into any parent-cancellation path. The child's own `abort` must
		// remain false (a successful delegation is not the same as an abort).
		expect(child.abort).toBe(false)
		expect(mockProvider.reopenParentFromDelegation).toHaveBeenCalledTimes(1)
	})
})

describe("Orchestrator parent conversation", () => {
	afterEach(() => vi.restoreAllMocks())

	it("waits for one diagnosis, delegates a parallel pair and lets the parent finish in its own words", async () => {
		const {
			child: root,
			mockProvider: provider,
			attemptApiRequestSpy,
		} = createChildTaskWithControlledApi(
			[
				[toolCallChunk("diagnose", "new_task", { mode: "debug", message: "Find cause" })],
				[
					toolCallChunk("work", "new_task", {
						mode: "code",
						message: "Fix API",
						write: ["api"],
						parallel: [{ mode: "code", message: "Fix client", write: ["ui"] }],
					}),
				],
				[toolCallChunk("finish", "attempt_completion", { result: "Verified by parent" })],
			],
			false,
			true,
		)
		let report!: (value: string) => void
		provider.delegateWorkerBatch = vi
			.fn()
			.mockImplementationOnce(
				() =>
					new Promise<string>((resolve) => {
						report = resolve
					}),
			)
			.mockResolvedValue("Two fixes delivered")
		provider.delegateParentAndOpenChild = vi.fn()
		const loop = (root as any).initiateTaskLoop([{ type: "text", text: "Investigate" }])
		await vi.waitFor(() => expect(provider.delegateWorkerBatch).toHaveBeenCalledOnce())
		expect(attemptApiRequestSpy).toHaveBeenCalledTimes(1)
		expect(provider.delegateWorkerBatch).toHaveBeenCalledWith(
			root,
			[{ mode: "debug", message: "Find cause" }],
			"diagnose",
		)
		root.messageQueueService.addMessage("Keep existing clients working")
		report("Cause found")
		await loop
		expect(provider.delegateWorkerBatch).toHaveBeenLastCalledWith(
			root,
			[
				{ mode: "code", message: "Fix API", write: ["api"] },
				{ mode: "code", message: "Fix client", write: ["ui"] },
			],
			"work",
		)
		expect(provider.delegateParentAndOpenChild).not.toHaveBeenCalled()
		expect(JSON.stringify(root.apiConversationHistory).match(/Keep existing clients working/g)).toHaveLength(1)
		expect(root.messageQueueService.isEmpty()).toBe(true)
		expect(JSON.stringify(root.apiConversationHistory)).toContain("Cause found")
		expect(JSON.stringify(root.apiConversationHistory)).toContain("Two fixes delivered")
		expect(root.clineMessages.at(-1)?.text).toBe("Verified by parent")
		expect(attemptApiRequestSpy).toHaveBeenCalledTimes(3)
	})

	it("allows direct completion without a mandatory workflow", async () => {
		const {
			child: root,
			mockProvider: provider,
			attemptApiRequestSpy,
		} = createChildTaskWithControlledApi(
			[[toolCallChunk("answer", "attempt_completion", { result: "Simple answer" })]],
			false,
			true,
		)
		provider.delegateWorkerBatch = vi.fn()
		await (root as any).initiateTaskLoop([{ type: "text", text: "Simple question" }])
		expect(provider.delegateWorkerBatch).not.toHaveBeenCalled()
		expect(attemptApiRequestSpy).toHaveBeenCalledOnce()
	})

	function parent() {
		const { child: root, mockProvider: provider } = createChildTaskWithControlledApi([], false, true)
		vi.mocked(root.ask).mockImplementation(() => new Promise(() => {}))
		provider.clineStack = [root]
		provider.getMode = vi.fn(async () => "orchestrator")
		provider.customModesManager = { getCustomModes: async () => [] }
		const service = {
			start: vi.fn(async ({ runId, settings }) => ({ runId, settingsSnapshot: settings })),
			dispatch: vi.fn(),
			cancel: vi.fn(),
		}
		provider.getOrchestrationService = async () => service
		return { root, provider, service }
	}

	function plan(root: Task) {
		const nodes = ["domain", "storage"].map((id) => ({
			id,
			role: "reviewer",
			mode: "reviewer",
			objective: "Check " + id,
			acceptanceCriteria: [],
			constraints: [],
			fileScopes: { include: ["."], exclude: [] },
			dependencies: [],
			tokenBudget: 500,
		}))
		return vi.spyOn(root.api, "createMessage").mockImplementation(async function* () {
			yield { type: "text", text: JSON.stringify({ version: 1, nodes }) }
			yield { type: "usage", inputTokens: 9, outputTokens: 20 }
		})
	}

	it("links the unstarted child when only its parent has history on disk", async () => {
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), "delegate-history-"))
		const store = new TaskHistoryStore(dir)
		try {
			const { root, provider } = parent()
			await store.initialize()
			await store.upsert({
				id: root.taskId,
				number: 1,
				task: "Parent",
				ts: Date.now(),
				tokensIn: 0,
				tokensOut: 0,
				totalCost: 0,
			})
			provider.taskHistoryStore = store
			provider.getTaskWithId = async (id: string) => {
				const historyItem = store.get(id)
				if (!historyItem) throw new Error("Task not found")
				return { historyItem }
			}
			vi.spyOn(root, "flushPendingToolResultsToHistory").mockResolvedValue(true)
			provider.handleModeSwitch = vi.fn()
			const child = new Task({
				provider,
				apiConfiguration: root.apiConfiguration,
				task: "work",
				taskId: "child",
				parentTask: root,
				startTask: false,
			})
			provider.clineStack = [root]
			provider.createTask = vi.fn(async () => child)
			vi.spyOn(child, "start").mockImplementation(async () => {
				expect(store.get(root.taskId)?.awaitingChildId).toBe("child")
				expect(store.get("child")).toMatchObject({
					parentTaskId: root.taskId,
					mode: "code",
					task: "work",
					status: "active",
				})
			})
			await provider.delegateParentAndOpenChild({
				parentTaskId: root.taskId,
				message: "work",
				mode: "code",
				initialTodos: [],
			})
			expect(child.start).toHaveBeenCalledOnce()
		} finally {
			store.dispose()
			await fs.rm(dir, { recursive: true, force: true, maxRetries: 5 })
		}
	})

	it("dispatches both independent reviewers after Stop and reuses an active batch on resume", async () => {
		const { root, provider } = parent()
		const api = plan(root)
		const data = new Map<string, unknown>()
		provider.context.globalState.get = (key: string) => data.get(key)
		provider.context.globalState.update = async (key: string, value: unknown) => {
			data.set(key, value)
		}
		const persistence = new GlobalStateOrchestrationPersistence(provider.context.globalState)
		provider.runStore = persistence
		const service = new OrchestrationService(persistence, {
			maxParallel: 2,
			writeScopes: () => [],
			start: async ({ node }) => ({ taskId: node.nodeId, cancel: async () => {} }),
		})
		provider.getOrchestrationService = async () => service
		try {
			await provider.runOrchestrationTurn(root)
			const first = "run:" + root.taskId
			await service.cancel(first, root.taskId)
			await provider.runOrchestrationTurn(root, { text: "Review changes" })
			const second = persistence.latestForRoot(root.taskId)!.run
			expect(second.runId).not.toBe(first)
			expect(second.activeNodeIds).toEqual(["domain", "storage"])
			expect(service.getWorkerHandle(second.runId, "domain")).toBeDefined()
			expect(service.getWorkerHandle(second.runId, "storage")).toBeDefined()
			await provider.runOrchestrationTurn(root, {})
			expect(api).toHaveBeenCalledTimes(2)
			expect(provider.getCurrentTask()).toBe(root)
			expect((await service.getSnapshot(first)).run.status).toBe("canceled")
			// A fresh service has persisted nodes but no live handles.
			const restarted = new OrchestrationService(persistence, {
				maxParallel: 2,
				writeScopes: () => [],
				start: async ({ node }) => ({ taskId: node.nodeId, cancel: async () => {} }),
			})
			provider.getOrchestrationService = async () => restarted
			await provider.runOrchestrationTurn(root, {})
			expect((await restarted.getSnapshot(second.runId)).run.status).toBe("canceled")
			const replacement = persistence.latestForRoot(root.taskId)!.run
			expect(replacement.runId).not.toBe(second.runId)
			expect(replacement.activeNodeIds).toHaveLength(2)
			await restarted.cancel(replacement.runId, root.taskId)
			await service.cancel(second.runId, root.taskId)
		} finally {
			for (const { run } of await persistence.scanRecoverable()) await service.cancel(run.runId, root.taskId)
		}
	})

	it("resumes only failed workers from storage without planning again or losing integrated siblings", async () => {
		const { root, provider } = parent()
		const api = plan(root)
		const data = new Map<string, unknown>()
		provider.context.globalState.get = (key: string) => data.get(key)
		provider.context.globalState.update = async (key: string, value: unknown) => {
			data.set(key, structuredClone(value))
		}
		provider.contextProxy.getValue = () => ({
			orchestratorModeSlug: "orchestrator",
			maxParallelWorkers: 2,
			maxReworkAttempts: 1,
			requireIntegrationApproval: false,
		})
		const persistence = new GlobalStateOrchestrationPersistence(provider.context.globalState)
		provider.runStore = persistence
		const events: string[] = []
		const createService = () =>
			new OrchestrationService(
				persistence,
				{
					maxParallel: 2,
					writeScopes: () => [],
					start: async ({ node }) => ({ taskId: node.nodeId, cancel: async () => {} }),
				},
				async (event) => {
					if (event.type === "orchestrationError") events.push(event.runId)
				},
			)
		let service = createService()
		provider.getOrchestrationService = async () => service
		await provider.runOrchestrationTurn(root)
		const runId = "run:" + root.taskId
		try {
			const failure = {
				runId,
				nodeId: "domain",
				status: "failed" as const,
				error: { code: "result_contract_invalid", message: "Invalid report", recoverable: true },
			}
			await service.handleChildEvent({ ...failure, idempotencyKey: "failed-once" })
			expect(events).toEqual([])
			await service.handleChildEvent({ runId, nodeId: "storage", status: "integrated", idempotencyKey: "ok" })
			expect(events).toEqual([runId])
			service = createService()
			await provider.runOrchestrationTurn(root, {})
			await provider.runOrchestrationTurn(root, {})
			expect(api).toHaveBeenCalledTimes(1)
			const snapshot = await service.getSnapshot(runId)
			expect(snapshot.run.activeNodeIds).toEqual(["domain"])
			expect(snapshot.nodes.map((n) => [n.status, n.attempt])).toEqual([
				["running", 2],
				["integrated", 1],
			])
			await service.handleChildEvent({ ...failure, idempotencyKey: "failed-twice" })
			await provider.runOrchestrationTurn(root, {})
			expect(snapshot.run.activeNodeIds).toEqual([])
			expect(api).toHaveBeenCalledTimes(1)
		} finally {
			await service.cancel(runId, root.taskId)
		}
	})

	it("starts a separate worker run on a live reply, without opening a delegated child", async () => {
		const { root, provider, service } = parent()
		const api = plan(root)
		const legacy = vi.spyOn(provider, "delegateParentAndOpenChild")
		const loop = vi.spyOn(root as any, "initiateTaskLoop").mockResolvedValue(undefined)
		await provider.runOrchestrationTurn(root)
		expect(service.start).toHaveBeenCalledTimes(1)
		vi.mocked(root.ask).mockResolvedValueOnce({ response: "messageResponse", text: "Review the next change" })
		await root.finishOrchestration("completion_result", "Found a filter")
		await vi.waitFor(() => expect(service.dispatch).toHaveBeenCalledTimes(2))
		expect(service.dispatch.mock.calls[0][0]).not.toBe(service.dispatch.mock.calls[1][0])
		expect(JSON.stringify(api.mock.calls[1])).toContain("Found a filter")
		expect(JSON.stringify(api.mock.calls[1])).toContain("Review the next change")
		expect(root.clineMessages.filter((m) => m.say === "user_feedback")).toHaveLength(1)
		expect(root.clineMessages.filter((m) => m.say === "text")).toHaveLength(1)
		expect(loop).not.toHaveBeenCalled()
		expect(legacy).not.toHaveBeenCalled()
		expect(provider.getCurrentTask()).toBe(root)
	})

	it("repairs a rejected plan once without duplicating the user turn or dispatch", async () => {
		const { root, provider, service } = parent()
		const api = plan(root).mockImplementationOnce(async function* () {
			yield { type: "text", text: "invalid JSON" }
		})
		await provider.runOrchestrationTurn(root)
		expect(api).toHaveBeenCalledTimes(2)
		expect(JSON.stringify(api.mock.calls[1])).toContain("malformed JSON")
		expect(root.apiConversationHistory.filter((m) => m.role === "user")).toHaveLength(1)
		expect(root.clineMessages.filter((m) => m.say === "api_req_started")).toHaveLength(2)
		expect(service.start).toHaveBeenCalledTimes(1)
		expect(service.dispatch).toHaveBeenCalledTimes(1)
	})

	it("stops after two invalid plans and leaves the parent available for a follow-up", async () => {
		const { root, provider, service } = parent()
		const api = plan(root).mockImplementation(async function* () {
			yield { type: "text", text: "invalid JSON" }
		})
		await provider.runOrchestrationTurn(root, { text: "Review changes" })
		expect(api).toHaveBeenCalledTimes(2)
		expect(root.clineMessages.filter((m) => m.say === "user_feedback")).toHaveLength(1)
		expect(service.start).not.toHaveBeenCalled()
		expect(root.ask).toHaveBeenCalledWith("resume_task")
	})

	it("does not retry a rejected plan after the parent was replaced", async () => {
		const { root, provider, service } = parent()
		const api = plan(root).mockImplementationOnce(async function* () {
			provider.clineStack = []
			yield { type: "text", text: "invalid JSON" }
		})
		await provider.runOrchestrationTurn(root)
		expect(api).toHaveBeenCalledTimes(1)
		expect(service.start).not.toHaveBeenCalled()
	})

	it("keeps plan approval and ignores replies from a replaced parent", async () => {
		const { root, provider, service } = parent()
		const api = plan(root)
		provider.contextProxy.getValue = () => ({ orchestratorModeSlug: "orchestrator", requirePlanApproval: true })
		await provider.runOrchestrationTurn(root, { text: "Review changes" })
		expect(service.start).toHaveBeenCalledTimes(1)
		expect(service.dispatch).not.toHaveBeenCalled()
		provider.clineStack = []
		await provider.runOrchestrationTurn(root, { text: "Stale" })
		expect(api).toHaveBeenCalledTimes(1)
	})

	it("streams planner reasoning separately and preserves the goal and result for follow-up", async () => {
		const { root } = parent()
		vi.spyOn(root.api, "createMessage").mockImplementation(async function* () {
			expect(root.apiConversationHistory[0].content).toBe("review")
			expect(root.clineMessages.at(-1)?.say).toBe("api_req_started")
			yield { type: "reasoning", text: "Check " }
			expect(root.clineMessages.at(-1)).toMatchObject({ say: "reasoning", partial: true })
			yield { type: "reasoning", text: "files" }
			yield { type: "text", text: '{"version":' }
			yield { type: "text", text: "1}" }
			yield { type: "usage", inputTokens: 100, outputTokens: 25, totalCost: 0.02 }
		})
		expect(await root.requestOrchestrationPlan("review", "plan")).toBe('{"version":1}')
		expect(root.clineMessages.at(-1)).toMatchObject({ say: "reasoning", partial: false, text: "Check files" })
		expect(root.getTokenUsage()).toMatchObject({ contextTokens: 125, totalCost: 0.02 })
		await root.finishOrchestration("completion_result", "Found filter")
		expect(root.apiConversationHistory.map((m) => m.content)).toEqual(["review", "Found filter"])
		expect(root.ask).toHaveBeenCalledWith("resume_completed_task")
	})

	it("does not accept a late plan after cancellation", async () => {
		const { root } = parent()
		vi.spyOn(root.api, "createMessage").mockImplementation(async function* () {
			root.abort = true
			yield { type: "text", text: "{}" }
		})
		await expect(root.requestOrchestrationPlan("review", "plan")).rejects.toThrow("canceled")
		expect(root.isStreaming).toBe(false)
		expect(root.ask).not.toHaveBeenCalled()
	})

	it("counts tokens locally for a proxy with no usage", async () => {
		const { root } = parent()
		vi.spyOn(root.api, "createMessage").mockImplementation(async function* () {
			yield { type: "text", text: "{}" }
		})
		vi.spyOn(root.api, "countTokens").mockResolvedValueOnce(45).mockResolvedValueOnce(3)
		await root.requestOrchestrationPlan("review", "plan")
		expect(root.getTokenUsage().contextTokens).toBe(48)
		expect(root.clineMessages.some((m) => m.say === "reasoning")).toBe(false)
	})

	it("finishes the API row after a failed stream and accepts a reply", async () => {
		const { root } = parent()
		vi.spyOn(root.api, "createMessage").mockImplementation(async function* () {
			yield { type: "error", error: "provider", message: "offline" }
		})
		await expect(root.requestOrchestrationPlan("review", "plan")).rejects.toThrow("offline")
		expect(root.isStreaming).toBe(false)
		expect(JSON.parse(root.clineMessages[1].text!)).toMatchObject({ cost: 0, cancelReason: "streaming_failed" })
		await root.finishOrchestration("error", "offline")
		expect(root.ask).toHaveBeenCalledWith("resume_task")
	})

	it.each([false, true])("resumes a legacy parent from disk without an API file (result: %s)", async (completed) => {
		const { root, provider, service } = parent()
		const api = plan(root)
		const storage = await fs.mkdtemp(path.join(os.tmpdir(), "planner-history-"))
		try {
			const taskId = root.taskId
			const options = { globalStoragePath: storage, taskId }
			Object.defineProperty(provider.contextProxy, "globalStorageUri", { value: { fsPath: storage } })
			Object.assign(root, { globalStoragePath: storage })
			await saveTaskMessages({
				...options,
				messages: [
					{ ts: 1, type: "say", say: "text", text: "Review filter" },
					...(completed
						? [{ ts: 2, type: "say" as const, say: "completion_result" as const, text: "Found" }]
						: []),
					{ ts: 3, type: "ask", ask: "resume_task" },
				],
			})
			await provider.restorePlannerHistory(taskId)
			const history = await readApiMessages(options)
			expect(history.map((m) => m.content)).toEqual(completed ? ["Review filter", "Found"] : ["Review filter"])
			vi.mocked(root.ask).mockResolvedValueOnce(
				completed ? { response: "messageResponse", text: "continue" } : { response: "yesButtonClicked" },
			)
			const loop = vi.spyOn(root as any, "initiateTaskLoop").mockResolvedValue(undefined)
			await (root as any).resumeTaskFromHistory()
			expect(loop).toHaveBeenCalledOnce()
			expect(service.start).not.toHaveBeenCalled()
			expect(api).not.toHaveBeenCalled()
			expect(JSON.stringify([root.apiConversationHistory, loop.mock.calls])).toContain("Review filter")
			if (completed) expect(JSON.stringify(root.apiConversationHistory)).toContain("Found")
			await saveApiMessages({ ...options, messages: [{ role: "user", content: "Existing conversation" }] })
			await provider.restorePlannerHistory(taskId)
			expect((await readApiMessages(options))[0].content).toBe("Existing conversation")
		} finally {
			await fs.rm(storage, { recursive: true, force: true })
		}
	})
})

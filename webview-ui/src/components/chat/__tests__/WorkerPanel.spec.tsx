import React from "react"
import { TooltipProvider } from "@radix-ui/react-tooltip"
import { fireEvent, render as mount, screen } from "@testing-library/react"
import type { WorkerOverview } from "@ai-code-orchestrator/types"
import WorkerPanel from "../WorkerPanel"
import { vscode } from "@src/utils/vscode"

vi.mock("@src/context/ExtensionStateContext", () => ({ useExtensionState: () => ({ reasoningBlockCollapsed: true }) }))
vi.mock("@src/utils/vscode", () => ({ vscode: { postMessage: vi.fn() } }))
vi.mock("@src/i18n/TranslationContext", () => ({ useAppTranslation: () => ({ t: (key: string) => key }) }))

function render(ui: React.ReactElement) {
	return mount(ui, { wrapper: TooltipProvider })
}
const overview: WorkerOverview = {
	rootTaskId: "root",
	runId: "run",
	limit: 2,
	status: "running",
	needsPlanApproval: false,
	nodes: [
		{
			id: "a",
			mode: "reviewer",
			title: "Review API",
			objective: "Trace requests",
			status: "running",
			activity: ["Checking routes"],
		},
		{
			id: "b",
			mode: "reviewer",
			title: "Review DB",
			objective: "Trace queries",
			status: "waiting",
			taskId: "child",
			instanceId: "instance",
			activity: [],
			request: { ask: "command", text: "ls internal", ts: 42 },
		},
		{ id: "c", mode: "code", title: "Report", objective: "Write report", status: "planned", activity: [] },
	],
}
describe("WorkerPanel", () => {
	beforeEach(() => vi.clearAllMocks())

	it("keeps a dismissed approval actionable and scopes preview and approval to the displayed batch", () => {
		const pending = {
			...overview,
			nodes: [{ ...overview.nodes[0], status: "ready_to_integrate" }],
			integration: { sequence: 42, files: ["columns.go"], conflict: "Index changed" },
		}
		const { rerender } = render(<WorkerPanel overview={pending} />)
		expect(screen.getByText("columns.go")).toBeVisible()
		expect(screen.getByText("Index changed")).toBeVisible()
		fireEvent.click(screen.getByText("chat:checkpoint.menu.viewDiff"))
		expect(vscode.postMessage).toHaveBeenCalledWith({
			type: "orchestrationPreviewIntegration",
			orchestrationRunId: "run",
			orchestrationSequence: 42,
		})
		fireEvent.click(screen.getByText("chat:approve.title"))
		expect(vscode.postMessage).toHaveBeenCalledWith({
			type: "orchestrationApproveIntegration",
			orchestrationRunId: "run",
			orchestrationSequence: 42,
		})
		rerender(<WorkerPanel overview={{ ...pending, status: "canceled" }} />)
		expect(screen.queryByText("chat:approve.title")).toBeNull()
	})

	it("expands siblings independently without navigation, and scopes decisions to the visible request", () => {
		render(<WorkerPanel overview={overview} />)
		expect(screen.queryByText("Checking routes")).toBeNull()
		expect(screen.getByText("ls internal")).toBeVisible()
		fireEvent.click(screen.getByText("Review API"))
		expect(screen.getByText("Checking routes")).toBeVisible()
		expect(screen.getByText("ls internal")).toBeVisible()
		fireEvent.click(screen.getByText("Review API"))
		expect(screen.queryByText("Checking routes")).toBeNull()
		expect(vscode.postMessage).not.toHaveBeenCalled()
		fireEvent.click(screen.getByText("chat:approve.title"))
		expect(vscode.postMessage).toHaveBeenCalledWith({
			type: "orchestrationWorkerResponse",
			taskId: "child",
			instanceId: "instance",
			messageTs: 42,
			askResponse: "yesButtonClicked",
			orchestrationRunId: "run",
			orchestrationNodeId: "b",
		})
	})

	it("shows individual context and sends guidance without approving a pending command", () => {
		const worker = {
			...overview.nodes[1],
			model: "reviewer",
			profileName: "Local proxy",
			context: { tokensIn: 700, tokensOut: 50, tokens: 500, window: 2000, queued: 0 },
		}
		const show = (status: string) => (
			<TooltipProvider>
				<WorkerPanel overview={{ ...overview, status, nodes: [worker] }} />
			</TooltipProvider>
		)
		const { rerender } = render(show("running"))
		expect(screen.getByText("25%")).toBeVisible()
		expect(screen.getByTestId("context-tokens-count")).toHaveTextContent("500")
		expect(screen.getByTitle("Local proxy")).toHaveTextContent("Local proxy")
		expect(screen.getAllByText("reviewer")).toHaveLength(2)
		expect(screen.getByText("↑ 700")).toBeVisible()
		expect(screen.getByText("↓ 50")).toBeVisible()
		fireEvent.click(screen.getByRole("button", { name: "chat:task.condenseContext" }))
		const target = {
			type: "orchestrationWorkerResponse",
			taskId: "child",
			instanceId: "instance",
			orchestrationRunId: "run",
			orchestrationNodeId: "b",
		}
		expect(vscode.postMessage).toHaveBeenLastCalledWith({ ...target, workerAction: "condense" })
		const input = screen.getByRole("textbox")
		fireEvent.change(input, { target: { value: "Look at tests" } })
		fireEvent.keyDown(input, { key: "Enter", shiftKey: true })
		expect(vscode.postMessage).toHaveBeenCalledTimes(1)
		fireEvent.keyDown(input, { key: "Enter" })
		expect(vscode.postMessage).toHaveBeenLastCalledWith({ ...target, workerAction: "note", text: "Look at tests" })
		expect(screen.getByText("chat:approve.title")).toBeEnabled()
		rerender(show("completed"))
		expect(screen.queryByRole("textbox")).toBeNull()
		expect(screen.queryByRole("button", { name: "chat:task.condenseContext" })).toBeNull()
	})

	it("pauses and resumes one worker without canceling it or answering a pending request", () => {
		const show = (pause?: "paused") => (
			<TooltipProvider>
				<WorkerPanel
					overview={{
						...overview,
						nodes: [
							{
								...overview.nodes[1],
								context: {
									tokens: 10,
									window: 100,
									queued: 0,
									pause,
									condenseError: "Compression failed",
								},
							},
						],
					}}
				/>
			</TooltipProvider>
		)
		const { rerender } = render(show())
		fireEvent.click(screen.getByRole("button", { name: "chat:workers.pauseWorker · Review DB" }))
		rerender(show("paused"))
		expect(screen.getByRole("alert")).toHaveTextContent("Compression failed")
		expect(screen.getByText("chat:approve.title")).toBeEnabled()
		fireEvent.click(screen.getByRole("button", { name: "chat:task.condenseContext" }))
		fireEvent.click(screen.getByRole("button", { name: "chat:workers.resumeWorker · Review DB" }))
		expect(vscode.postMessage).toHaveBeenCalledTimes(3)
		for (const [i, workerAction] of ["pause", "condense", "resume"].entries()) {
			expect(vscode.postMessage).toHaveBeenNthCalledWith(
				i + 1,
				expect.objectContaining({
					type: "orchestrationWorkerResponse",
					taskId: "child",
					instanceId: "instance",
					workerAction,
				}),
			)
		}
	})

	it("keeps earlier work visible without exposing stale requests or actions", async () => {
		const old = { ...overview.nodes[1], previous: true, title: "Earlier review", id: "old" }
		render(<WorkerPanel overview={{ ...overview, nodes: [overview.nodes[0], old] }} />)
		expect(screen.queryByText("Earlier review")).toBeNull()
		fireEvent.click(screen.getByText(/chat:workers.history/))
		fireEvent.click(await screen.findByText("Earlier review"))
		expect(screen.queryByText("ls internal")).toBeNull()
		expect(screen.queryByRole("textbox")).toBeNull()
		expect(screen.queryByText("chat:approve.title")).toBeNull()
		expect(screen.getByText(/chat:workers.title/)).toHaveTextContent("1")
	})
	it("allows stopping one worker or the entire run, even while collapsed", () => {
		render(<WorkerPanel overview={overview} />)
		fireEvent.click(screen.getByRole("button", { name: "chat:workers.stop · Review DB" }))
		expect(vscode.postMessage).toHaveBeenLastCalledWith({
			type: "orchestrationCancel",
			orchestrationRunId: "run",
			orchestrationNodeId: "b",
		})
		fireEvent.click(screen.getByText(/chat:workers.title/))
		expect(screen.getByText("Review DB")).not.toBeVisible()
		fireEvent.click(screen.getByText("chat:workers.stopAll"))
		expect(vscode.postMessage).toHaveBeenLastCalledWith({
			type: "orchestrationCancel",
			orchestrationRunId: "run",
			orchestrationNodeId: undefined,
		})
	})

	it("keeps details available after stopping and hides obsolete approvals and stop controls", () => {
		render(
			<WorkerPanel
				overview={{
					...overview,
					status: "canceled",
					nodes: overview.nodes.map((n) => ({ ...n, status: "canceled" })),
				}}
			/>,
		)
		fireEvent.click(screen.getByText("Review DB"))
		expect(screen.getByText("Trace queries")).toBeVisible()
		expect(screen.queryByText("chat:approve.title")).toBeNull()
		expect(screen.queryByText("chat:workers.stopAll")).toBeNull()
		expect(screen.queryAllByTitle("chat:workers.stop")).toHaveLength(0)
	})
})

const question = {
	...overview.nodes[1],
	request: {
		ask: "followup" as const,
		ts: 51,
		text: JSON.stringify({
			question: "Choose **database**",
			suggest: [{ answer: "Postgres" }, { answer: "MySQL" }],
		}),
	},
}
function showQuestion() {
	return render(
		<TooltipProvider>
			<WorkerPanel overview={{ ...overview, nodes: [question] }} />
		</TooltipProvider>,
	)
}

describe("worker conversation", () => {
	beforeEach(() => vi.clearAllMocks())

	it.each([
		["proceed", "", { askResponse: "yesButtonClicked" }],
		["proceed", "Try tests", { askResponse: "messageResponse", text: "Try tests" }],
		["restart", "Use mocks", { workerAction: "restart", text: "Use mocks" }],
	] as const)("handles a paused worker via %s with guidance '%s'", (action, text, expected) => {
		const request = { ts: 72, ask: "mistake_limit_reached" as const, text: "Repeated tool" }
		render(<WorkerPanel overview={{ ...overview, nodes: [{ ...question, request }] }} />)
		expect(screen.getByText("Repeated tool")).toBeVisible()
		const input = screen.getByRole("textbox")
		fireEvent.change(input, { target: { value: text } })
		fireEvent.click(screen.getByText("chat:workers." + action))
		expect(vscode.postMessage).toHaveBeenCalledTimes(1)
		expect(vscode.postMessage).toHaveBeenCalledWith(
			expect.objectContaining({
				...expected,
				taskId: "child",
				instanceId: "instance",
				orchestrationNodeId: "b",
				messageTs: 72,
			}),
		)
	})

	it("renders Markdown and sends a suggestion only once to the asking worker", () => {
		showQuestion()
		expect(screen.getByText("database").tagName).toBe("STRONG")
		const option = screen.getByRole("button", { name: "Postgres" })
		fireEvent.click(option)
		fireEvent.click(option)
		expect(vscode.postMessage).toHaveBeenCalledTimes(1)
		expect(vscode.postMessage).toHaveBeenCalledWith(
			expect.objectContaining({
				type: "orchestrationWorkerResponse",
				taskId: "child",
				instanceId: "instance",
				orchestrationNodeId: "b",
				messageTs: 51,
				askResponse: "messageResponse",
				text: "Postgres",
			}),
		)
	})

	it("allows editing a suggestion, keeping a draft on collapse, and replying with Enter", () => {
		showQuestion()
		fireEvent.click(screen.getByRole("button", { name: "MySQL" }), { shiftKey: true })
		expect(vscode.postMessage).toHaveBeenCalledWith(
			expect.objectContaining({ pauseWorkerAutoApproval: true, messageTs: 51 }),
		)
		const input = screen.getByRole("textbox")
		expect(input).toHaveValue("MySQL")
		fireEvent.change(input, { target: { value: "MySQL 8" } })
		fireEvent.click(screen.getByText("Review DB"))
		fireEvent.click(screen.getByText("Review DB"))
		expect(screen.getByRole("textbox")).toHaveValue("MySQL 8")
		fireEvent.keyDown(input, { key: "Enter", shiftKey: true })
		expect(vscode.postMessage).toHaveBeenCalledTimes(1)
		fireEvent.keyDown(input, { key: "Enter" })
		expect(vscode.postMessage).toHaveBeenLastCalledWith(
			expect.objectContaining({ askResponse: "messageResponse", text: "MySQL 8" }),
		)
	})

	it("shows batch paths and warnings and rejects only the current tool request", () => {
		const request = {
			ts: 52,
			ask: "tool" as const,
			text: JSON.stringify({
				tool: "readFile",
				batchFiles: [{ path: "src/a.ts" }, { path: "../external.ts", isOutsideWorkspace: true }],
			}),
		}
		render(<WorkerPanel overview={{ ...overview, nodes: [{ ...question, request }] }} />)
		expect(screen.getByText("src/a.ts", { exact: false })).toBeVisible()
		expect(screen.getByText("../external.ts", { exact: false })).toBeVisible()
		expect(screen.getByText("chat:workers.outside")).toBeVisible()
		fireEvent.click(screen.getByText("chat:reject.title"))
		expect(vscode.postMessage).toHaveBeenCalledWith(
			expect.objectContaining({ askResponse: "noButtonClicked", messageTs: 52, orchestrationNodeId: "b" }),
		)
	})

	it("shows the proposed edit with a protected-file warning before approval", () => {
		const request = {
			ts: 53,
			ask: "tool" as const,
			isProtected: true,
			text: JSON.stringify({
				tool: "appliedDiff",
				path: "config.ts",
				diff: "@@ -1 +1 @@\n-oldValue\n+newValue",
			}),
		}
		render(<WorkerPanel overview={{ ...overview, nodes: [{ ...question, request }] }} />)
		expect(screen.getByText("config.ts", { exact: false })).toBeVisible()
		expect(screen.getByText("chat:workers.protected")).toBeVisible()
		expect(screen.getByText("newValue")).toBeVisible()
		expect(vscode.postMessage).not.toHaveBeenCalled()
	})

	it("renders worker todo changes using only that worker's previous list", () => {
		const update = (ts: number, status: string) => ({
			ts,
			kind: "tool",
			text: JSON.stringify({
				tool: "updateTodoList",
				todos: [
					{ id: "internal-id", content: "Check columns", status },
					{ id: "test-id", content: "Run tests", status: "pending" },
				],
			}),
		})
		const first = { ...overview.nodes[0], activity: [update(1, "pending"), update(2, "in_progress")] }
		const second = {
			...overview.nodes[1],
			request: { ts: 3, ask: "tool" as const, text: update(3, "completed").text },
		}
		const { container } = render(<WorkerPanel overview={{ ...overview, nodes: [first, second] }} />)
		fireEvent.click(screen.getByText("Review API"))
		expect(container.querySelectorAll("[data-todo-changes]")).toHaveLength(3)
		expect(screen.getAllByText("Check columns")).toHaveLength(3)
		expect(screen.getAllByText("Run tests")).toHaveLength(2)
		expect(container.textContent).not.toContain("internal-id")
		expect(container.textContent).not.toContain("updateTodoList")
		fireEvent.click(screen.getByText("chat:approve.title"))
		expect(vscode.postMessage).toHaveBeenCalledWith(
			expect.objectContaining({ taskId: "child", messageTs: 3, askResponse: "yesButtonClicked" }),
		)
	})
	it("groups the worker MCP response with its call without changing foreground permissions", () => {
		const node = {
			...overview.nodes[0],
			activity: [
				{
					ts: 1,
					kind: "use_mcp_server",
					text: JSON.stringify({
						type: "use_mcp_tool",
						serverName: "project",
						toolName: "lookup",
						arguments: "{}",
					}),
				},
				{ ts: 2, kind: "mcp_server_response", text: "Found **endpoint**" },
			],
		}
		const { container } = render(<WorkerPanel overview={{ ...overview, nodes: [node] }} />)
		fireEvent.click(screen.getByText("Review API"))
		expect(screen.getByText("project")).toBeVisible()
		expect(screen.getByText("lookup")).toBeVisible()
		expect(screen.queryByText("endpoint")).toBeNull()
		fireEvent.click(container.querySelector("button:has(.lucide-chevron-down)")!)
		expect(screen.getByText("endpoint")).toBeVisible()
		expect(vscode.postMessage).not.toHaveBeenCalled()
	})
	it("renders file reads and groups terminal output with its command", () => {
		const node = {
			...overview.nodes[0],
			activity: [
				{
					ts: 1,
					kind: "tool",
					text: JSON.stringify({
						tool: "readFile",
						path: "src/handler.go",
						content: "/project/src/handler.go",
					}),
				},
				{ ts: 2, kind: "command", text: "go test ./..." },
				{ ts: 3, kind: "command_output", text: "\u001b[32mPASS\u001b[0m" },
			],
		}
		const { container } = render(<WorkerPanel overview={{ ...overview, nodes: [node] }} />)
		fireEvent.click(screen.getByText("Review API"))
		expect(screen.getByText("src/handler.go", { exact: false })).toBeVisible()
		expect(container.textContent).not.toContain("readFile")
		expect(container.textContent).not.toContain("/project/src")
		const toggle = screen.getByRole("button", { expanded: false })
		fireEvent.click(toggle)
		expect(toggle).toHaveAttribute("aria-expanded", "true")
		expect(screen.getByText("PASS")).toBeVisible()
		expect(vscode.postMessage).not.toHaveBeenCalled()
	})
	it("renders formatted activity, literal command output and a formatted final result", () => {
		const node = {
			...overview.nodes[0],
			activity: [
				{ ts: 1, kind: "text", text: "**Analysis**" },
				{ ts: 2, kind: "command_output", text: "**literal**" },
			],
			result: "Fixed `query`",
		}
		render(<WorkerPanel overview={{ ...overview, nodes: [node] }} />)
		fireEvent.click(screen.getByText("Review API"))
		expect(screen.getByText("Analysis").tagName).toBe("STRONG")
		expect(screen.getByText("**literal**").tagName).toBe("PRE")
		expect(screen.getByText("query").tagName).toBe("CODE")
	})
})

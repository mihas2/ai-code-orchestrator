import React from "react"
import { fireEvent, render, screen } from "@testing-library/react"
import type { WorkerOverview } from "@ai-code-orchestrator/types"
import WorkerPanel from "../WorkerPanel"
import { vscode } from "@src/utils/vscode"

vi.mock("@src/utils/vscode", () => ({ vscode: { postMessage: vi.fn() } }))
vi.mock("@src/i18n/TranslationContext", () => ({ useAppTranslation: () => ({ t: (key: string) => key }) }))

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

	it("expands siblings independently without navigation, and scopes decisions to the visible request", () => {
		render(<WorkerPanel overview={overview} />)
		expect(screen.queryByText("Checking routes")).toBeNull()
		expect(screen.queryByText("ls internal")).toBeNull()
		fireEvent.click(screen.getByText("Review API"))
		fireEvent.click(screen.getByText("Review DB"))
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

	it("allows stopping one worker or the entire run, even while collapsed", () => {
		render(<WorkerPanel overview={overview} />)
		fireEvent.click(screen.getByRole("button", { name: "chat:workers.stop · Review DB" }))
		expect(vscode.postMessage).toHaveBeenLastCalledWith({
			type: "orchestrationCancel",
			orchestrationRunId: "run",
			orchestrationNodeId: "b",
		})
		fireEvent.click(screen.getByText(/chat:workers.title/))
		expect(screen.queryByText("Review DB")).toBeNull()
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

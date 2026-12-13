import React, { useState } from "react"
import type { WorkerOverview } from "@ai-code-orchestrator/types"
import { useAppTranslation } from "@src/i18n/TranslationContext"
import { vscode } from "@src/utils/vscode"

type Worker = WorkerOverview["nodes"][number]

function stop(runId: string, nodeId?: string) {
	vscode.postMessage({ type: "orchestrationCancel", orchestrationRunId: runId, orchestrationNodeId: nodeId })
}

function formatRequest(text = "") {
	try {
		const data = JSON.parse(text)
		if (data && typeof data === "object") {
			const files = Array.isArray(data.batchFiles) ? data.batchFiles : []
			return {
				outside:
					data.isOutsideWorkspace === true ||
					files.some((file: { isOutsideWorkspace?: boolean }) => file?.isOutsideWorkspace),
				text: JSON.stringify(data, null, 2),
			}
		}
	} catch {
		// Plain commands and questions are not JSON.
	}
	return { text, outside: false }
}

function activityLabel(line: string) {
	try {
		const { tool, path, reason } = JSON.parse(line)
		if (typeof tool === "string" && typeof path === "string")
			return [tool, path, reason].filter(Boolean).join(" · ")
	} catch {
		// A streaming preview can also be partial.
	}
	return line
}

function WorkerRequest({ runId, node }: { runId: string; node: Worker }) {
	const { t } = useAppTranslation()
	const [reply, setReply] = useState("")
	const request = node.request!
	const details = request.ask === "command" ? { text: request.text, outside: false } : formatRequest(request.text)
	const respond = (askResponse: "yesButtonClicked" | "noButtonClicked" | "messageResponse") => {
		vscode.postMessage({
			type: "orchestrationWorkerResponse",
			taskId: node.taskId,
			instanceId: node.instanceId,
			orchestrationRunId: runId,
			orchestrationNodeId: node.id,
			messageTs: request.ts,
			executionId: request.executionId,
			askResponse,
			text: askResponse === "messageResponse" ? reply.trim() : undefined,
		})
	}
	const approval = ["tool", "command", "use_mcp_server"].includes(request.ask ?? "")
	const primary =
		request.ask === "command_output"
			? t("chat:proceedWhileRunning.title")
			: request.ask === "api_req_failed"
				? t("chat:retry.title")
				: approval
					? t("chat:approve.title")
					: t("chat:workers.proceed")
	return (
		<div className="my-2 rounded border border-vscode-focusBorder p-2">
			<strong>
				{t("chat:workers.status.waiting")} · {request.ask}
			</strong>
			{details.outside && <div className="text-vscode-editorWarning-foreground">{t("chat:workers.outside")}</div>}
			{request.isProtected && <div className="text-vscode-errorForeground">{t("chat:workers.protected")}</div>}
			<pre className="whitespace-pre-wrap break-words my-2 text-xs">{details.text}</pre>
			{request.ask === "followup" ? (
				<>
					<textarea
						className="w-full bg-vscode-input-background text-vscode-input-foreground"
						aria-label={t("chat:workers.reply")}
						value={reply}
						onChange={(e) => setReply(e.target.value)}
					/>
					<button
						type="button"
						className="cursor-pointer rounded px-2 py-1 bg-vscode-button-background text-vscode-button-foreground"
						disabled={!reply.trim()}
						onClick={() => respond("messageResponse")}>
						{t("chat:workers.reply")}
					</button>
				</>
			) : (
				<div className="flex flex-wrap gap-2">
					<button
						type="button"
						className="cursor-pointer rounded px-2 py-1 bg-vscode-button-background text-vscode-button-foreground"
						onClick={() => respond("yesButtonClicked")}>
						{primary}
					</button>
					{(approval || request.ask === "command_output") && (
						<button
							type="button"
							className="cursor-pointer px-2 py-1 text-vscode-foreground"
							onClick={() => respond("noButtonClicked")}>
							{request.ask === "command_output" ? t("chat:killCommand.title") : t("chat:reject.title")}
						</button>
					)}
				</div>
			)}
		</div>
	)
}

function WorkerRow({ runId, node, active }: { runId: string; node: Worker; active: boolean }) {
	const { t } = useAppTranslation()
	const [open, setOpen] = useState(false)
	const canStop = active && ["planned", "starting", "running", "waiting", "needs_rework"].includes(node.status)
	const icon =
		node.status === "running" || node.status === "starting"
			? "loading codicon-modifier-spin"
			: node.status === "waiting"
				? "bell"
				: node.status === "integrated"
					? "check"
					: node.status === "failed"
						? "error"
						: node.status === "canceled"
							? "debug-stop"
							: "clock"
	const status = t("chat:workers.status." + node.status, { defaultValue: node.status })
	return (
		<div className="border-t border-vscode-panel-border">
			<div className="flex items-center gap-1">
				<button
					type="button"
					className="cursor-pointer flex items-center gap-1.5 flex-1 min-w-0 text-left py-1.5 hover:bg-vscode-list-hoverBackground"
					aria-expanded={open}
					onClick={() => setOpen(!open)}
					title={node.title}>
					<span aria-hidden className={"codicon codicon-chevron-" + (open ? "down" : "right")} />
					<span className="flex-1 min-w-0 truncate">{node.title}</span>
					<span
						className={
							"flex items-center gap-1 text-xs " +
							(node.request
								? "text-vscode-editorWarning-foreground"
								: node.status === "failed"
									? "text-vscode-errorForeground"
									: "text-vscode-descriptionForeground")
						}>
						<span aria-hidden className={"codicon codicon-" + icon} />
						{status}
					</span>
				</button>
				{canStop && (
					<button
						type="button"
						className="cursor-pointer shrink-0 rounded p-1 hover:bg-vscode-toolbar-hoverBackground"
						title={t("chat:workers.stop")}
						aria-label={t("chat:workers.stop") + " · " + node.title}
						onClick={() => stop(runId, node.id)}>
						<span aria-hidden className="codicon codicon-debug-stop" />
					</button>
				)}
			</div>
			{open && (
				<div className="px-2 pb-2 break-words select-text">
					<div className="text-xs text-vscode-descriptionForeground">
						{[node.mode, node.model].filter(Boolean).join(" · ")}
					</div>
					<div className="my-1 whitespace-pre-wrap">{node.objective}</div>
					{node.request && active && (
						<WorkerRequest key={node.instanceId + "-" + node.request.ts} runId={runId} node={node} />
					)}
					{node.activity.map((line, i) => (
						<div
							key={i}
							className="my-1 font-mono whitespace-pre-wrap text-xs text-vscode-descriptionForeground">
							{activityLabel(line)}
						</div>
					))}
					{node.result && <div className="mt-2 whitespace-pre-wrap">{node.result}</div>}
				</div>
			)}
		</div>
	)
}

export default function WorkerPanel({ overview }: { overview: WorkerOverview }) {
	const { t } = useAppTranslation()
	const { nodes, runId, limit, status } = overview
	const active = !["completed", "failed", "canceled"].includes(status)
	const running = nodes.filter((n) => n.status === "running").length
	const waiting = nodes.filter((n) => n.status === "waiting").length
	const done = nodes.filter((n) => n.status === "integrated").length
	const [collapsed, setCollapsed] = useState(false)
	return (
		<section className="mx-3 my-1 shrink-0 rounded border border-vscode-panel-border text-vscode-foreground">
			<div className="flex items-center gap-2 px-2 py-1">
				<button
					type="button"
					className="cursor-pointer text-left min-w-0 flex-1"
					aria-expanded={!collapsed}
					onClick={() => setCollapsed(!collapsed)}>
					<span aria-hidden className={"codicon codicon-chevron-" + (collapsed ? "right" : "down")} />
					<strong className="ml-1">
						{t("chat:workers.title")} · {nodes.length}
					</strong>
					<div className="text-xs text-vscode-descriptionForeground" aria-live="polite">
						{active ? t("chat:workers.running", { running, limit }) : t("chat:workers.status." + status)} ·{" "}
						{t("chat:workers.done", { done, total: nodes.length })}
						{waiting > 0 && (
							<span className="text-vscode-editorWarning-foreground">
								{" "}
								· {t("chat:workers.waiting", { waiting })}
							</span>
						)}
					</div>
				</button>
				{active && (
					<button
						type="button"
						className="cursor-pointer rounded px-2 py-1 text-xs bg-vscode-button-secondaryBackground text-vscode-button-secondaryForeground hover:opacity-90"
						onClick={() => stop(runId)}>
						{t("chat:workers.stopAll")}
					</button>
				)}
			</div>
			{!collapsed && (
				<div className="max-h-[36vh] overflow-y-auto px-2">
					{nodes.map((node) => (
						<WorkerRow key={node.id} runId={runId} node={node} active={active} />
					))}
					{overview.needsPlanApproval && (
						<button
							type="button"
							className="cursor-pointer rounded px-2 py-1 mb-2 bg-vscode-button-background text-vscode-button-foreground"
							onClick={() =>
								vscode.postMessage({ type: "orchestrationApprovePlan", orchestrationRunId: runId })
							}>
							{t("chat:workers.approvePlan")}
						</button>
					)}
				</div>
			)}
		</section>
	)
}

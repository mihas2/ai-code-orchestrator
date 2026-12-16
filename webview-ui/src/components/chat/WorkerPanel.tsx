import React, { useEffect, useMemo, useState } from "react"
import type { WorkerOverview } from "@ai-code-orchestrator/types"
import { useAppTranslation } from "@src/i18n/TranslationContext"
import { vscode } from "@src/utils/vscode"

import MarkdownBlock from "../common/MarkdownBlock"
import DiffView from "../common/DiffView"
import { FollowUpSuggest } from "./FollowUpSuggest"
import { Clock, FoldVertical } from "lucide-react"
import { LucideIconButton } from "./LucideIconButton"
import { ContextUsageRows } from "./ContextWindowProgress"
import { ReasoningBlock } from "./ReasoningBlock"

type Worker = WorkerOverview["nodes"][number]

function stop(runId: string, nodeId?: string) {
	vscode.postMessage({ type: "orchestrationCancel", orchestrationRunId: runId, orchestrationNodeId: nodeId })
}

function parseObject(text: string): Record<string, unknown> | undefined {
	try {
		const value = JSON.parse(text)
		return value && typeof value === "object" && !Array.isArray(value) ? value : undefined
	} catch {
		return undefined
	}
}

function Literal({ text }: { text: string }) {
	return (
		<pre className="my-1 max-h-56 overflow-auto whitespace-pre-wrap break-words rounded bg-vscode-editor-background p-2 text-xs">
			{text}
		</pre>
	)
}

function ToolDetails({ text, pending = false }: { text: string; pending?: boolean }) {
	const { t } = useAppTranslation()
	const data = parseObject(text)
	if (!data) return <Literal text={text} />
	const files = [
		data,
		...[data.batchFiles, data.batchDirs, data.batchDiffs].flatMap((batch) =>
			Array.isArray(batch)
				? (batch.filter((file) => file && typeof file === "object") as Record<string, unknown>[])
				: [],
		),
	]
	const label = [data.tool, data.serverName, data.toolName, data.uri].filter((v) => typeof v === "string").join(" · ")
	const parameters = Object.entries(data).filter(
		([key]) =>
			![
				"tool",
				"serverName",
				"toolName",
				"uri",
				"path",
				"batchFiles",
				"batchDirs",
				"batchDiffs",
				"diff",
				"content",
				"originalContent",
				"isProtected",
				"isOutsideWorkspace",
			].includes(key),
	)
	return (
		<div className="my-1 rounded border border-vscode-panel-border p-2">
			{label && (
				<div className="flex items-center gap-1 font-mono text-xs">
					<span aria-hidden className="codicon codicon-tools" />
					{label}
				</div>
			)}
			{files.some((f) => f.isOutsideWorkspace === true) && (
				<div className="text-vscode-editorWarning-foreground">{t("chat:workers.outside")}</div>
			)}
			{files.some((f) => f.isProtected === true) && (
				<div className="text-vscode-errorForeground">{t("chat:workers.protected")}</div>
			)}
			{files.map((file, index) => {
				const path = typeof file.path === "string" ? file.path : undefined
				const diff = typeof file.diff === "string" ? file.diff : undefined
				const content = typeof file.content === "string" ? file.content : undefined
				const source = diff ?? content
				return (
					<div key={index}>
						{path && <div className="my-1 break-all font-mono text-xs">{path}</div>}
						{typeof file.lineSnippet === "string" && <span>{file.lineSnippet}</span>}
						{source &&
							(data.tool !== "readFile" || !path || content !== path) &&
							(/^@@ /m.test(source) ? (
								<DiffView source={source} filePath={path} />
							) : (
								<Literal text={source} />
							))}
					</div>
				)
			})}
			{parameters.map(([name, value]) => (
				<div key={name} className="my-1 text-xs">
					<span className="text-vscode-descriptionForeground">{name}</span>{" "}
					{typeof value === "object" ? (
						<Literal text={JSON.stringify(value, null, 2)} />
					) : (
						<code className="whitespace-pre-wrap">{String(value)}</code>
					)}
				</div>
			))}
			{pending && (
				<details>
					<summary className="cursor-pointer text-xs text-vscode-descriptionForeground">JSON</summary>
					<Literal text={JSON.stringify(data, null, 2)} />
				</details>
			)}
		</div>
	)
}

function WorkerMessage({ entry }: { entry: Worker["activity"][number] }) {
	const { t } = useAppTranslation()
	if (typeof entry === "string") return <MarkdownBlock markdown={entry} />
	const { kind, text, ts, partial } = entry
	switch (kind) {
		case "tool":
		case "use_mcp_server":
			return <ToolDetails text={text} />
		case "command":
			return <Literal text={text} />
		case "command_output":
			return (
				<details>
					<summary className="cursor-pointer text-xs">{t("chat:commandOutput")}</summary>
					<Literal text={text} />
				</details>
			)
		case "reasoning":
			return <ReasoningBlock content={text} ts={ts} isStreaming={!!partial} isLast={!!partial} />
		case "user_feedback":
			return (
				<div className="rounded bg-vscode-editor-background p-2">
					<strong>{t("chat:feedback.youSaid")}</strong>
					<MarkdownBlock markdown={text} />
				</div>
			)
		case "followup": {
			const question = parseObject(text)?.question
			return <MarkdownBlock markdown={typeof question === "string" ? question : text} />
		}
		case "condense_context":
			return (
				<div className="text-xs">
					{t("chat:contextManagement.condensation.title")} · {text}
				</div>
			)
		case "condense_context_error":
		case "error":
			return (
				<div className="text-vscode-errorForeground">
					<MarkdownBlock markdown={text} />
				</div>
			)
		default:
			return <MarkdownBlock markdown={text} />
	}
}

function WorkerRequest({ runId, node }: { runId: string; node: Worker }) {
	const { t } = useAppTranslation()
	const [reply, setReply] = useState("")
	const [editing, setEditing] = useState(false)
	const [sent, setSent] = useState(false)
	const request = node.request!
	const text = request.text ?? ""
	const target = {
		type: "orchestrationWorkerResponse" as const,
		taskId: node.taskId,
		instanceId: node.instanceId,
		orchestrationRunId: runId,
		orchestrationNodeId: node.id,
		messageTs: request.ts,
		executionId: request.executionId,
	}
	const respond = (askResponse: "yesButtonClicked" | "noButtonClicked" | "messageResponse", answer = reply) => {
		if (sent || (askResponse === "messageResponse" && !answer.trim())) return
		setSent(true)
		vscode.postMessage({
			...target,
			askResponse,
			text: askResponse === "messageResponse" ? answer.trim() : undefined,
		})
	}
	const edit = (value: string) => {
		if (!editing && request.ask === "followup") vscode.postMessage({ ...target, pauseWorkerAutoApproval: true })
		setEditing(true)
		setReply(value)
	}
	const limit = request.ask === "mistake_limit_reached"
	const question = request.ask === "followup"
	useEffect(() => {
		if (question && node.context?.pause) setEditing(true)
	}, [question, node.context?.pause])
	// Worker snapshots arrive during sibling streaming. Keep the countdown stable between snapshots.
	const data = useMemo(() => (question ? parseObject(text) : undefined), [question, text])
	const suggestions = useMemo(
		() =>
			Array.isArray(data?.suggest)
				? data.suggest
						.filter((item) => typeof item?.answer === "string" && item.answer.trim())
						.map(({ answer }) => ({ answer }))
				: [],
		[data],
	)
	const tool = request.ask === "tool" || request.ask === "use_mcp_server"
	const approval = tool || request.ask === "command"
	const output = request.ask === "command_output"
	const primary = output
		? t("chat:proceedWhileRunning.title")
		: request.ask === "api_req_failed"
			? t("chat:retry.title")
			: approval
				? t("chat:approve.title")
				: t("chat:workers.proceed")
	return (
		<fieldset disabled={sent} className="min-w-0 my-2 rounded border border-vscode-focusBorder p-2">
			<legend className="font-semibold">
				{limit
					? t("chat:workers.paused")
					: question
						? t("chat:questions.hasQuestion")
						: t("chat:workers.status.waiting")}
			</legend>
			{request.isProtected && <div className="text-vscode-errorForeground">{t("chat:workers.protected")}</div>}
			{question || limit ? (
				<>
					<MarkdownBlock markdown={typeof data?.question === "string" ? data.question : text} />
					{question && (
						<FollowUpSuggest
							ts={request.ts}
							suggestions={suggestions}
							isAnswered={sent}
							isFollowUpAutoApprovalPaused={editing}
							onSuggestionClick={({ answer }, event) =>
								event?.shiftKey ? edit(answer) : respond("messageResponse", answer)
							}
						/>
					)}
					{limit && (
						<p className="my-1 text-xs text-vscode-descriptionForeground">
							{t("chat:workers.restartHint")}
						</p>
					)}
					<textarea
						rows={2}
						placeholder={t("chat:typeMessage")}
						className="w-full rounded border border-vscode-input-border p-2 bg-vscode-input-background text-vscode-input-foreground"
						aria-label={t("chat:workers.reply")}
						value={reply}
						onChange={(e) => edit(e.target.value)}
						onKeyDown={(e) => {
							if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
								e.preventDefault()
								respond("messageResponse")
							}
						}}
					/>
					<button
						type="button"
						className="cursor-pointer rounded px-2 py-1 bg-vscode-button-background text-vscode-button-foreground disabled:opacity-50"
						disabled={!limit && !reply.trim()}
						onClick={() => respond(limit && !reply.trim() ? "yesButtonClicked" : "messageResponse")}>
						{limit ? t("chat:workers.proceed") : t("chat:workers.reply")}
					</button>
					{limit && (
						<button
							type="button"
							className="ml-2 cursor-pointer rounded px-2 py-1 bg-vscode-button-secondaryBackground text-vscode-button-secondaryForeground"
							onClick={() => {
								if (sent) return
								setSent(true)
								vscode.postMessage({
									...target,
									workerAction: "restart",
									text: reply.trim() || undefined,
								})
							}}>
							{t("chat:workers.restart")}
						</button>
					)}
				</>
			) : (
				<>
					{tool ? <ToolDetails text={text} pending /> : <Literal text={text} />}
					<div className="flex flex-wrap gap-2">
						<button
							type="button"
							className="cursor-pointer rounded px-2 py-1 bg-vscode-button-background text-vscode-button-foreground"
							onClick={() => respond("yesButtonClicked")}>
							{primary}
						</button>
						{(approval || output) && (
							<button
								type="button"
								className="cursor-pointer rounded px-2 py-1 bg-vscode-button-secondaryBackground text-vscode-button-secondaryForeground"
								onClick={() => respond("noButtonClicked")}>
								{output ? t("chat:killCommand.title") : t("chat:reject.title")}
							</button>
						)}
					</div>
				</>
			)}
		</fieldset>
	)
}

function WorkerRow({ runId, node, active }: { runId: string; node: Worker; active: boolean }) {
	const { t } = useAppTranslation()
	const [open, setOpen] = useState(false)
	const [draft, setDraft] = useState("")
	const context = node.context
	const live = active && node.taskId && node.instanceId && ["running", "waiting"].includes(node.status)
	const pause = live && context?.pause
	const pauseLabel = t(pause ? "chat:workers.resumeWorker" : "chat:workers.pauseWorker")
	const action = (workerAction: "condense" | "note" | "pause" | "resume") => {
		if (!live || (workerAction === "note" && !draft.trim())) return
		vscode.postMessage({
			type: "orchestrationWorkerResponse",
			taskId: node.taskId,
			instanceId: node.instanceId,
			orchestrationRunId: runId,
			orchestrationNodeId: node.id,
			workerAction,
			text: workerAction === "note" ? draft.trim() : undefined,
		})
		if (workerAction === "note") setDraft("")
		if (workerAction === "pause") setOpen(true)
	}
	const waiting = active && !!node.request
	useEffect(() => {
		if (waiting) setOpen(true)
	}, [waiting, node.instanceId, node.request?.ts])
	const canStop = active && ["planned", "starting", "running", "waiting", "needs_rework"].includes(node.status)
	const icon =
		node.status === "running" || node.status === "starting"
			? "loading codicon-modifier-spin"
			: node.status === "waiting"
				? "bell"
				: node.status === "partial"
					? "info"
					: node.status === "integrated"
						? "check"
						: node.status === "failed"
							? "error"
							: node.status === "canceled"
								? "debug-stop"
								: "clock"
	const status = pause
		? t(pause === "queued" ? "chat:workers.pausing" : "chat:workers.onPause")
		: t("chat:workers.status." + node.status, { defaultValue: node.status })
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
					<span
						className="shrink-0 rounded px-1 text-xs bg-vscode-badge-background text-vscode-badge-foreground"
						title={node.model}>
						{node.mode}
					</span>
					<span className="flex-1 min-w-0 truncate">{node.title}</span>
					{context && context.window > 0 && (
						<span
							className="text-xs text-vscode-descriptionForeground"
							title={t("chat:task.contextWindow")}>
							{Math.round((context.tokens * 100) / context.window)}%
						</span>
					)}
					<span
						className={
							"flex items-center gap-1 text-xs " +
							(node.request
								? "text-vscode-editorWarning-foreground"
								: node.status === "failed"
									? "text-vscode-errorForeground"
									: "text-vscode-descriptionForeground")
						}>
						<span
							aria-hidden
							className={"codicon codicon-" + (pause === "paused" ? "debug-pause" : icon)}
						/>
						{status}
					</span>
				</button>
				{live && (
					<button
						type="button"
						className="cursor-pointer shrink-0 rounded p-1 hover:bg-vscode-toolbar-hoverBackground"
						title={pauseLabel}
						aria-label={pauseLabel + " · " + node.title}
						onClick={() => action(pause ? "resume" : "pause")}>
						<span aria-hidden className={"codicon codicon-" + (pause ? "debug-continue" : "debug-pause")} />
					</button>
				)}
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
			{(open || waiting) && (
				<div hidden={!open} className="px-2 pb-2 break-words select-text text-[0.94em]">
					<table className="my-2 w-full text-sm">
						<tbody>
							{[
								[t("chat:workers.model"), node.model],
								[t("chat:workers.profile"), node.profileName],
							].map(
								([label, value]) =>
									value && (
										<tr key={label}>
											<th className="font-medium text-left align-top w-1 whitespace-nowrap pr-3 h-[24px]">
												{label}
											</th>
											<td className="font-light align-top break-all" title={value}>
												{value}
											</td>
										</tr>
									),
							)}
							{context && (
								<ContextUsageRows
									contextWindow={context.window}
									contextTokens={context.tokens}
									maxTokens={context.maxOutput}
									tokensIn={context.tokensIn}
									tokensOut={context.tokensOut}
									condenseButton={
										live && (
											<LucideIconButton
												title={
													context.condense === "running"
														? t("chat:contextManagement.condensation.inProgress")
														: t("chat:task.condenseContext")
												}
												icon={context.condense === "queued" ? Clock : FoldVertical}
												isLoading={context.condense === "running"}
												disabled={!!context.condense}
												onClick={() => action("condense")}
											/>
										)
									}
								/>
							)}
						</tbody>
					</table>
					{context?.condenseError && (
						<div
							role="alert"
							className="my-1 select-text whitespace-pre-wrap break-words text-vscode-errorForeground">
							{context.condenseError}
						</div>
					)}
					{live && context?.condense === "queued" && (
						<div role="status" className="text-xs">
							{t("chat:workers.compressQueued")}
						</div>
					)}
					{node.waitingFor?.map((title, i) => (
						<div key={i} className="text-xs text-vscode-descriptionForeground">
							<span aria-hidden className="codicon codicon-clock" /> {title}
						</div>
					))}
					{live && !!context?.queued && (
						<div role="status" className="text-xs">
							{t("chat:queuedMessages.title")} · {context.queued}
						</div>
					)}
					{live && node.request?.ask !== "followup" && node.request?.ask !== "mistake_limit_reached" && (
						<div className="flex items-center gap-1 my-2 rounded border border-vscode-input-border bg-vscode-input-background focus-within:border-vscode-focusBorder p-1">
							<textarea
								rows={1}
								placeholder={t("chat:typeMessage")}
								aria-label={t("chat:sendMessage") + " · " + node.title}
								value={draft}
								className="flex-1 min-w-0 resize-y bg-transparent text-vscode-input-foreground p-1"
								onChange={(e) => setDraft(e.target.value)}
								onKeyDown={(e) => {
									if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
										e.preventDefault()
										e.stopPropagation()
										action("note")
									}
								}}
							/>
							<button
								type="button"
								title={t("chat:sendMessage")}
								aria-label={t("chat:sendMessage")}
								disabled={!draft.trim()}
								className="rounded cursor-pointer bg-vscode-button-background text-vscode-button-foreground p-1 disabled:opacity-50"
								onClick={() => action("note")}>
								<span aria-hidden className="codicon codicon-send" />
							</button>
						</div>
					)}
					{waiting && (
						<WorkerRequest key={node.instanceId + "-" + node.request!.ts} runId={runId} node={node} />
					)}
					{open && (
						<>
							<MarkdownBlock markdown={node.objective} />
							{node.activity.map((entry, i) => (
								<div
									key={typeof entry === "string" ? i : entry.ts}
									className="border-t border-vscode-panel-border py-1.5">
									<WorkerMessage entry={entry} />
								</div>
							))}
							{node.result && (
								<div className="mt-2 border-t border-vscode-panel-border pt-2">
									<strong>
										{node.status === "failed" ? t("chat:error") : t("chat:subtasks.resultContent")}
									</strong>
									<MarkdownBlock markdown={node.result} />
								</div>
							)}
						</>
					)}
				</div>
			)}
		</div>
	)
}

export default function WorkerPanel({ overview }: { overview: WorkerOverview }) {
	const { t } = useAppTranslation()
	const { runId, limit, status } = overview
	const nodes = overview.nodes.filter((n) => !n.previous)
	const previous = overview.nodes.filter((n) => n.previous)
	const active = !["completed", "failed", "canceled"].includes(status)
	const running = nodes.filter((n) => n.status === "running" && n.context?.pause !== "paused").length
	const waiting = nodes.filter((n) => n.status === "waiting").length
	const done = nodes.filter((n) => n.status === "integrated").length
	const [collapsed, setCollapsed] = useState(false)
	const requests = nodes.map((node) => node.request?.ts).join(",")
	useEffect(() => {
		if (waiting) setCollapsed(false)
	}, [requests, waiting])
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
			<div hidden={collapsed} className="max-h-[48vh] overflow-y-auto px-2">
				{nodes.map((node) => (
					<WorkerRow
						key={[runId, node.id, node.instanceId].join(":")}
						runId={runId}
						node={node}
						active={active}
					/>
				))}
				{previous.length > 0 && (
					<details className="border-t border-vscode-panel-border py-1">
						<summary className="cursor-pointer text-xs text-vscode-descriptionForeground">
							{t("chat:workers.history")} · {previous.length}
						</summary>
						{previous.map((node) => (
							<WorkerRow key={node.id} node={node} runId={runId} active={false} />
						))}
					</details>
				)}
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
		</section>
	)
}

import * as vscode from "vscode"

import { TodoItem } from "@ai-code-orchestrator/types"

import { Task } from "../task/Task"
import { getModeBySlug } from "../../shared/modes"
import { formatResponse } from "../prompts/responses"
import { t } from "../../i18n"
import { parseMarkdownChecklist } from "./UpdateTodoListTool"
import { Package } from "../../shared/package"
import { BaseTool, ToolCallbacks } from "./BaseTool"
import { z } from "zod"
import type { ToolUse, NativeToolArgs } from "../../shared/tools"

type NewTaskParams = NativeToolArgs["new_task"]
const brief = z
	.object({
		mode: z.string().trim().min(1),
		message: z.string().trim().min(1),
		todos: z.string().optional(),
		write: z.array(z.string().trim().min(1)).optional(),
	})
	.strict()
const batch = brief.extend({ parallel: z.array(brief).max(31).optional() })

export class NewTaskTool extends BaseTool<"new_task"> {
	readonly name = "new_task" as const

	async execute(params: NewTaskParams, task: Task, callbacks: ToolCallbacks): Promise<void> {
		const { mode, message, todos } = params
		const { askApproval, handleError, pushToolResult } = callbacks

		try {
			// Validate required parameters.
			if (!mode) {
				task.consecutiveMistakeCount++
				task.recordToolError("new_task")
				task.didToolFailInCurrentTurn = true
				pushToolResult(await task.sayAndCreateMissingParamError("new_task", "mode"))
				return
			}

			if (!message) {
				task.consecutiveMistakeCount++
				task.recordToolError("new_task")
				task.didToolFailInCurrentTurn = true
				pushToolResult(await task.sayAndCreateMissingParamError("new_task", "message"))
				return
			}

			// Get the VSCode setting for requiring todos.
			const provider = task.providerRef.deref()

			if (!provider) {
				pushToolResult(formatResponse.toolError("Provider reference lost"))
				return
			}

			const state = await provider.getState()

			// Use Package.name (dynamic at build time) as the VSCode configuration namespace.
			// Supports multiple extension variants (e.g., stable/nightly) without hardcoded strings.
			const requireTodos = vscode.workspace
				.getConfiguration(Package.name)
				.get<boolean>("newTaskRequireTodos", false)

			// Check if todos are required based on VSCode setting.
			// Note: `undefined` means not provided, empty string is valid.
			if (requireTodos && todos === undefined) {
				task.consecutiveMistakeCount++
				task.recordToolError("new_task")
				task.didToolFailInCurrentTurn = true
				pushToolResult(await task.sayAndCreateMissingParamError("new_task", "todos"))
				return
			}

			// Parse todos if provided, otherwise use empty array
			let todoItems: TodoItem[] = []
			if (todos) {
				try {
					todoItems = parseMarkdownChecklist(todos)
				} catch (error) {
					task.consecutiveMistakeCount++
					task.recordToolError("new_task")
					task.didToolFailInCurrentTurn = true
					pushToolResult(formatResponse.toolError("Invalid todos format: must be a markdown checklist"))
					return
				}
			}

			task.consecutiveMistakeCount = 0

			// Un-escape one level of backslashes before '@' for hierarchical subtasks
			// Un-escape one level: \\@ -> \@ (removes one backslash for hierarchical subtasks)
			const unescapedMessage = message.replace(/\\\\@/g, "\\@")

			// Verify the mode exists
			const targetMode = getModeBySlug(mode, state?.customModes)

			if (!targetMode) {
				pushToolResult(formatResponse.toolError(`Invalid mode: ${mode}`))
				return
			}

			if (task.orchestrationRoot) {
				const parsed = batch.safeParse(params)
				if (!parsed.success) {
					pushToolResult(
						formatResponse.toolError(
							"Invalid delegation: " + parsed.error.issues.map((i) => i.path.join(".")).join(", "),
						),
					)
					return
				}
				const { parallel = [], ...first } = parsed.data
				const jobs = [first, ...parallel]
				for (const job of jobs) {
					if (
						!getModeBySlug(job.mode, state?.customModes) ||
						job.mode === task.taskMode ||
						job.mode === "orchestrator"
					) {
						pushToolResult(formatResponse.toolError("Invalid worker mode: " + job.mode))
						return
					}
					if (requireTodos && job.todos === undefined) {
						pushToolResult(formatResponse.toolError("Each assignment requires todos"))
						return
					}
					if (job.todos) parseMarkdownChecklist(job.todos)
				}
				const content = jobs
					.map((job) =>
						["**" + job.mode + "**", job.message, job.write?.length ? job.write.join(", ") : "", job.todos]
							.filter(Boolean)
							.join("\n\n"),
					)
					.join("\n\n---\n\n")
				if (
					!(await askApproval(
						"tool",
						JSON.stringify({ tool: "newTask", mode: jobs.map((job) => job.mode).join(" + "), content }),
					))
				)
					return
				if (task.abort) return
				const report = await provider.delegateWorkerBatch(task, jobs, callbacks.toolCallId)
				if (!task.abort) pushToolResult(report)
				return
			}
			if (params.parallel?.length || params.write !== undefined) {
				pushToolResult(formatResponse.toolError("Scoped parallel delegation requires the orchestrator."))
				return
			}

			const toolMessage = JSON.stringify({
				tool: "newTask",
				mode: targetMode.name,
				content: message,
				todos: todoItems,
			})

			const didApprove = await askApproval("tool", toolMessage)

			if (!didApprove) {
				return
			}

			// Clear approval UI before the active task changes.
			await task.say("user_feedback", "Delegating to child task...", undefined, false)
			await provider.postStateToWebview()
			await new Promise((resolve) => setTimeout(resolve, 50))

			// Delegate parent and open child as sole active task. The selected mode is
			// also the role key used by model routing.
			const child = await (provider as any).delegateParentAndOpenChild({
				parentTaskId: task.taskId,
				message: unescapedMessage,
				initialTodos: todoItems,
				mode,
				explicitRole: mode,
			})

			// Reflect delegation in tool result (no pause/unpause, no wait)
			pushToolResult(`Delegated to child task ${child.taskId}`)

			// Pause parent task to wait for child completion
			task.isPaused = true

			return
		} catch (error) {
			await handleError("creating new task", error)
			return
		}
	}

	override async handlePartial(task: Task, block: ToolUse<"new_task">): Promise<void> {
		const mode: string | undefined = block.params.mode
		const message: string | undefined = block.params.message
		const todos: string | undefined = block.params.todos

		const partialMessage = JSON.stringify({
			tool: "newTask",
			mode: mode ?? "",
			content: message ?? "",
			todos: todos,
		})
		const toolProgressStatus = {
			icon: "pencil",
			text: message ? `Writing task brief (${message.length} chars)` : "Writing task brief",
		}

		await task.ask("tool", partialMessage, block.partial, toolProgressStatus).catch(() => {})
	}
}

export const newTaskTool = new NewTaskTool()

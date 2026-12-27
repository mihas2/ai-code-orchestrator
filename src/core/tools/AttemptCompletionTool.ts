import * as vscode from "vscode"

import { AiCodeOrchestratorEventName, type HistoryItem } from "@ai-code-orchestrator/types"

import { parseWorkerReport, WORKER_REPORT_FORMAT } from "../orchestration/resultContract"
import { Task } from "../task/Task"
import { TaskCompletionStatus } from "../task/TaskCompletionStatus"
import { formatResponse } from "../prompts/responses"
import { Package } from "../../shared/package"
import type { ToolUse } from "../../shared/tools"
import { t } from "../../i18n"

import { BaseTool, ToolCallbacks } from "./BaseTool"

interface AttemptCompletionParams {
	result: string
	command?: string
}

export interface AttemptCompletionCallbacks extends ToolCallbacks {
	askFinishSubTaskApproval: () => Promise<boolean>
	toolDescription: () => string
}

/**
 * Interface for provider methods needed by AttemptCompletionTool for delegation handling.
 */
interface DelegationProvider {
	getTaskWithId(id: string): Promise<{ historyItem: HistoryItem }>
	reopenParentFromDelegation(params: {
		parentTaskId: string
		childTaskId: string
		completionResultSummary: string
	}): Promise<void>
}

export class AttemptCompletionTool extends BaseTool<"attempt_completion"> {
	readonly name = "attempt_completion" as const

	// One repair turn per worker instance, independent of concurrent workers
	// and of the scheduler's retries (which create new Task instances).
	private readonly requestedRepair = new WeakSet<Task>()

	async execute(params: AttemptCompletionParams, task: Task, callbacks: AttemptCompletionCallbacks): Promise<void> {
		// Some OpenAI-compatible providers send the report as an object instead of a JSON string.
		const result =
			task.workerPermissions && typeof params.result === "object" && params.result !== null
				? JSON.stringify(params.result)
				: params.result
		const { handleError, pushToolResult, askFinishSubTaskApproval } = callbacks

		console.log(
			`[ATTEMPT_COMPLETION] execute() called: taskId=${task.taskId}, parentTaskId=${task.parentTaskId ?? "none"}, status=${task.taskCompletionStatus}`,
		)

		// Prevent attempt_completion if any tool failed in the current turn
		if (task.didToolFailInCurrentTurn) {
			const errorMsg = t("common:errors.attempt_completion_tool_failed")

			await task.say("error", errorMsg)
			pushToolResult(formatResponse.toolError(errorMsg))
			return
		}

		const preventCompletionWithOpenTodos = vscode.workspace
			.getConfiguration(Package.name)
			.get<boolean>("preventCompletionWithOpenTodos", false)

		const hasIncompleteTodos = task.todoList && task.todoList.some((todo) => todo.status !== "completed")

		if (preventCompletionWithOpenTodos && hasIncompleteTodos) {
			task.consecutiveMistakeCount++
			task.recordToolError("attempt_completion")

			pushToolResult(
				formatResponse.toolError(
					"Cannot complete task while there are incomplete todos. Please finish all todos before attempting completion.",
				),
			)

			return
		}

		try {
			if (!result) {
				task.consecutiveMistakeCount++
				task.recordToolError("attempt_completion")
				pushToolResult(await task.sayAndCreateMissingParamError("attempt_completion", "result"))
				return
			}

			// Give the same worker a chance to correct its report before the
			// completion event disposes the task and releases its workspace.
			// The runtime still validates the final report and enforces file scopes.
			if (task.workerPermissions && !this.requestedRepair.has(task)) {
				try {
					parseWorkerReport(result)
				} catch (error) {
					this.requestedRepair.add(task)
					const reason = error instanceof Error ? error.message : "Invalid worker report"
					pushToolResult(
						formatResponse.toolError(
							reason +
								"\nCall attempt_completion again now. Reformat your previous result only. Preserve the findings and actual status. Do not repeat the work or run other tools.\n" +
								WORKER_REPORT_FORMAT,
						),
					)
					return
				}
			}

			// A clarification may arrive while the final answer is streaming. Give it a turn.
			if (task.workerPermissions && task.hasWorkerNotes) {
				pushToolResult(formatResponse.toolError("Read the pending user clarification before completing."))
				return
			}

			task.consecutiveMistakeCount = 0

			await task.say("completion_result", result, undefined, false)

			// DAG workers return a contract to the runtime. They never reopen the foreground chat.
			if (task.workerPermissions) {
				task.setCompletionStatus(TaskCompletionStatus.COMPLETING)
				this.emitTaskCompleted(task)
				return
			}

			// Check for subtask using parentTaskId (metadata-driven delegation)
			if (task.parentTaskId) {
				// Check if this subtask has already completed and returned to parent
				// to prevent duplicate tool_results when user revisits from history
				const provider = task.providerRef.deref() as DelegationProvider | undefined
				if (provider) {
					try {
						const { historyItem } = await provider.getTaskWithId(task.taskId)
						const status = historyItem?.status

						if (status === "completed") {
							// Subtask already completed - skip delegation flow entirely.
							// Fall through to normal completion ask flow below (idempotent).
							// This shows the user the completion result without injecting another tool_result to the parent.
						} else if (status === "active") {
							// Normal subtask completion - do delegation
							console.log(
								`[ATTEMPT_COMPLETION] Child task ${task.taskId} is active, starting delegation to parent ${task.parentTaskId}`,
							)
							const delegation = await this.delegateToParent(
								task,
								result,
								provider,
								askFinishSubTaskApproval,
								pushToolResult,
							)
							console.log(`[ATTEMPT_COMPLETION] Delegation result: ${delegation}`)
							if (delegation === "delegated") {
								// EXPLICIT OUTCOME MARKER: mark this child instance as delegated so its
								// own task loop (recursivelyMakeClineRequests/initiateTaskLoop) stops
								// making further API requests. This is intentionally a dedicated boolean
								// on the child Task instance, NOT a TaskCompletionStatus transition -
								// COMPLETING is a revertible, pending-confirmation status for the normal
								// completion-ask flow below, and RUNNING/COMPLETING are not proof of
								// delegation. Setting this does not touch the resumed parent (a
								// different Task instance) and leaves partial/final semantics for the
								// non-delegated completion path untouched.
								task.hasDelegatedToParent = true
								this.emitTaskCompleted(task)
							}
							if (delegation !== "continue") return
						} else {
							// Unexpected status (undefined or "delegated").
							// undefined indicates a bug in status persistence during child creation.
							// "delegated" would mean this child has its own grandchild pending (shouldn't reach attempt_completion).
							// Do NOT hide this with normal completion flow - surface the error to the user.
							const errorMsg =
								`Child task ${task.taskId} has unexpected status "${status}". ` +
								`Expected "active" or "completed". This indicates a delegation metadata corruption bug. ` +
								`The child result cannot be safely returned to the parent. Please report this issue.`

							console.error(`[AttemptCompletionTool] ${errorMsg}`)
							await task.say("error", errorMsg)
							pushToolResult(formatResponse.toolError(errorMsg))
							return
						}
					} catch (err) {
						// Check if this is a delegation error being re-thrown from inner try-catch
						// If the error message or stack includes delegation-related markers, propagate it
						const errStr = String(err)
						const errMsg = (err as Error)?.message ?? ""
						const errStack = (err as Error)?.stack ?? ""

						if (
							errMsg.includes("Resume failed") ||
							errMsg.includes("Network timeout") ||
							errMsg.includes("DB error") ||
							errStr.includes("String rejection") ||
							errStack.includes("delegateToParent") ||
							errStack.includes("reopenParentFromDelegation")
						) {
							throw err
						}

						// If we can't get the history, surface the error instead of hiding it.
						const errorMsg =
							`Failed to verify child task ${task.taskId} status before delegation: ${(err as Error)?.message ?? String(err)}. ` +
							`Cannot safely complete delegation. Please report this issue.`

						console.error(`[AttemptCompletionTool] ${errorMsg}`)
						await task.say("error", errorMsg)
						pushToolResult(formatResponse.toolError(errorMsg))
						return
					}
				}
			}

			const { response, text, images } = await task.ask("completion_result", "", false)

			if (response === "yesButtonClicked") {
				this.emitTaskCompleted(task)
				// CRITICAL: Set COMPLETING status here after task is truly completed.
				// This prevents new API requests and marks the task as terminal.
				if (task.taskCompletionStatus === TaskCompletionStatus.RUNNING) {
					task.setCompletionStatus(TaskCompletionStatus.COMPLETING)
					console.log(`[COMPLETION_STATUS] Set to COMPLETING after user approved completion`)
				}
				return
			}

			// User provided feedback - push tool result to continue the conversation
			await task.say("user_feedback", text ?? "", images)

			const feedbackText = `<user_message>\n${text}\n</user_message>`
			pushToolResult(formatResponse.toolResult(feedbackText, images))

			// CRITICAL: User rejected completion - transition back to RUNNING.
			// This allows the task to continue with the feedback.
			if (task.taskCompletionStatus === TaskCompletionStatus.COMPLETING) {
				task.setCompletionStatus(TaskCompletionStatus.REJECTED)
				console.log(`[COMPLETION_STATUS] Set to REJECTED after user feedback`)
				// Immediately transition to RUNNING to allow next iteration
				task.setCompletionStatus(TaskCompletionStatus.RUNNING)
				console.log(`[COMPLETION_STATUS] Set to RUNNING to continue after feedback`)
			}
		} catch (error) {
			await handleError("inspecting site", error as Error)
			throw error
		}
	}

	/**
	 * Handles the common delegation flow when a subtask completes.
	 * Returns:
	 * - "delegated" when completion was approved and parent resumed
	 * - "denied" when user denied finishing the subtask
	 * - "continue" when caller should fall through to normal completion ask flow
	 */
	private async delegateToParent(
		task: Task,
		result: string,
		provider: DelegationProvider,
		askFinishSubTaskApproval: () => Promise<boolean>,
		pushToolResult: (result: string) => void,
	): Promise<"delegated" | "denied" | "continue"> {
		console.log(
			`[DELEGATE_TO_PARENT] Starting delegation: childTaskId=${task.taskId}, parentTaskId=${task.parentTaskId}`,
		)

		const didApprove = await askFinishSubTaskApproval()

		if (!didApprove) {
			console.log(`[DELEGATE_TO_PARENT] User denied child completion`)
			pushToolResult(formatResponse.toolDenied())
			return "denied"
		}

		console.log(`[DELEGATE_TO_PARENT] User approved, pushing empty tool result`)
		pushToolResult("")

		// TODO: Replace this timing-based workaround with event-based synchronization
		// Currently we wait for backend to complete delegation state updates before
		// reopening the parent task. A better solution would be to emit an event
		// when delegation state is fully persisted and wait for that event instead.
		// Give backend time to complete delegation and synchronize frontend
		await new Promise((resolve) => setTimeout(resolve, 100))

		try {
			console.log(
				`[DELEGATE_TO_PARENT] Calling reopenParentFromDelegation: parent=${task.parentTaskId}, child=${task.taskId}`,
			)
			await provider.reopenParentFromDelegation({
				parentTaskId: task.parentTaskId!,
				childTaskId: task.taskId,
				completionResultSummary: result,
			})
			console.log(`[DELEGATE_TO_PARENT] reopenParentFromDelegation completed successfully`)
		} catch (err) {
			console.error(
				`[DELEGATE_TO_PARENT] Failed to reopen parent task ${task.parentTaskId} from child ${task.taskId}: ${(err as Error)?.message ?? String(err)}`,
			)
			throw err
		}

		return "delegated"
	}

	override async handlePartial(task: Task, block: ToolUse<"attempt_completion">): Promise<void> {
		// Workers publish only the final report, never a partial JSON preview.
		if (task.workerPermissions) return
		const result: string | undefined = block.params.result
		const command: string | undefined = block.params.command

		const lastMessage = task.clineMessages.at(-1)

		if (command) {
			if (lastMessage && lastMessage.ask === "command") {
				await task.ask("command", command ?? "", block.partial).catch(() => {})
			} else {
				await task.say("completion_result", result ?? "", undefined, false)
				await task.ask("command", command ?? "", block.partial).catch(() => {})
			}
		} else {
			await task.say("completion_result", result ?? "", undefined, block.partial)
		}

		// CRITICAL: handlePartial is ONLY for streaming preview/UI updates.
		// Do NOT set COMPLETING status here - that would stop the task loop before
		// the final (non-partial) block is processed, preventing execute() and
		// child-to-parent delegation from completing.
		// Status will be set in execute() after all completion logic finishes.
	}

	private emitTaskCompleted(task: Task): void {
		// Force final token usage update before emitting TaskCompleted.
		// This ensures the latest stats are captured regardless of throttle timer.
		task.emitFinalTokenUsageUpdate()
		task.emit(AiCodeOrchestratorEventName.TaskCompleted, task.taskId, task.getTokenUsage(), task.toolUsage)
	}
}

export const attemptCompletionTool = new AttemptCompletionTool()

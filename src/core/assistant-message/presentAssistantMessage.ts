import { serializeError } from "serialize-error"
import { Anthropic } from "@anthropic-ai/sdk"

import type { ToolName, ClineAsk, ToolProgressStatus } from "@ai-code-orchestrator/types"
import { customToolRegistry } from "@ai-code-orchestrator/core"

import { t } from "../../i18n"
import { NativeToolCallParser } from "./NativeToolCallParser"

import { defaultModeSlug, getModeBySlug } from "../../shared/modes"
import type { ToolParamName, ToolResponse, ToolUse, McpToolUse } from "../../shared/tools"

import { AskIgnoredError } from "../task/AskIgnoredError"
import { Task } from "../task/Task"
import { TaskCompletionStatus } from "../task/TaskCompletionStatus"

import { listFilesTool } from "../tools/ListFilesTool"
import { readFileTool } from "../tools/ReadFileTool"
import { readCommandOutputTool } from "../tools/ReadCommandOutputTool"
import { writeToFileTool } from "../tools/WriteToFileTool"
import { editTool } from "../tools/EditTool"
import { searchReplaceTool } from "../tools/SearchReplaceTool"
import { editFileTool } from "../tools/EditFileTool"
import { applyPatchTool } from "../tools/ApplyPatchTool"
import { searchFilesTool } from "../tools/SearchFilesTool"
import { executeCommandTool } from "../tools/ExecuteCommandTool"
import { useMcpToolTool } from "../tools/UseMcpToolTool"
import { accessMcpResourceTool } from "../tools/accessMcpResourceTool"
import { askFollowupQuestionTool } from "../tools/AskFollowupQuestionTool"
import { attemptCompletionTool, AttemptCompletionCallbacks } from "../tools/AttemptCompletionTool"
import { newTaskTool } from "../tools/NewTaskTool"
import { updateTodoListTool } from "../tools/UpdateTodoListTool"
import { runSlashCommandTool } from "../tools/RunSlashCommandTool"
import { skillTool } from "../tools/SkillTool"
import { generateImageTool } from "../tools/GenerateImageTool"
import { applyDiffTool as applyDiffToolClass } from "../tools/ApplyDiffTool"
import { isValidToolName, validateToolUse } from "../tools/validateToolUse"
import { codebaseSearchTool } from "../tools/CodebaseSearchTool"

import { formatResponse } from "../prompts/responses"
import { sanitizeToolUseId } from "../../utils/tool-id"
import { describeToolParameters, formatIgnoredParametersNote } from "./toolCallHints"

/**
 * Processes and presents assistant message content to the user interface.
 *
 * This function is the core message handling system that:
 * - Sequentially processes content blocks from the assistant's response.
 * - Displays text content to the user.
 * - Executes tool use requests with appropriate user approval.
 * - Manages the flow of conversation by determining when to proceed to the next content block.
 * - Coordinates file system checkpointing for modified files.
 * - Controls the conversation state to determine when to continue to the next request.
 *
 * The function uses a locking mechanism to prevent concurrent execution and handles
 * partial content blocks during streaming. It's designed to work with the streaming
 * API response pattern, where content arrives incrementally and needs to be processed
 * as it becomes available.
 */

export async function presentAssistantMessage(cline: Task) {
	const execId = `${cline.taskId}.${cline.instanceId}`

	if (cline.abort) {
		throw new Error(`[Task#presentAssistantMessage] task ${execId} aborted`)
	}

	// JOINABLE: If already processing, wait for the active execution to complete.
	// This prevents concurrent calls from returning immediately while work is pending.
	//
	// IMPORTANT (lost-wakeup guard): we flag pending updates and snapshot the active
	// promise BEFORE awaiting anything. This ordering is critical: if the owner's
	// finally-block cleanup runs between our lock-check and our promise read, we could
	// otherwise observe `locked === true` but read a `null` active promise. In that case
	// we fall through and return immediately - which is safe because a `null` active
	// promise while unlocked implies the owner has already fully drained and released the
	// lock (see the single-writer contract in presentAssistantMessageCore's finally block).
	if (cline.presentAssistantMessageLocked) {
		cline.presentAssistantMessageHasPendingUpdates = true

		// Wait for the active execution to drain all pending updates.
		// The active execution will loop until presentAssistantMessageHasPendingUpdates is false.
		const activePromise = (cline as any)._presentAssistantMessageActivePromise as Promise<void> | null | undefined

		if (activePromise) {
			// JOINER CONTRACT: propagate rejection to the caller instead of swallowing it.
			// The caller (Task.ts) is responsible for handling/observing this rejection
			// via .catch()/try-catch at its own call site. We must NOT eat errors here,
			// otherwise a failing execution becomes silently invisible to joiners while
			// still having correctly released the lock (cleanup happens in the owner's
			// finally regardless of whether joiners observe the rejection).
			await activePromise
		}

		return
	}

	cline.presentAssistantMessageLocked = true
	cline.presentAssistantMessageHasPendingUpdates = false

	// JOINABLE: Store the active promise so concurrent callers can await it.
	// OWNERSHIP: only the call that created `activePromise` (this invocation) is allowed
	// to clear `_presentAssistantMessageActivePromise`. Joiners must never clear it -
	// doing so could erase a *newer* owner's promise if a fresh call already re-acquired
	// the lock and installed its own active promise by the time this cleanup runs.
	const activePromise = presentAssistantMessageCore(cline).finally(() => {
		if ((cline as any)._presentAssistantMessageActivePromise === activePromise) {
			;(cline as any)._presentAssistantMessageActivePromise = null
		}
	})
	;(cline as any)._presentAssistantMessageActivePromise = activePromise

	// Propagate any error from the core execution to this call's caller.
	// Lock release is guaranteed by the single outer finally inside
	// presentAssistantMessageCore, regardless of success or failure here.
	await activePromise
}

/**
 * Core processing logic for presentAssistantMessage.
 * This function processes blocks in a drain loop to handle pending updates.
 *
 * LOCK CONTRACT: `cline.presentAssistantMessageLocked` is set to `true` by the caller
 * (see `presentAssistantMessage`) before this function is invoked, and is released in
 * EXACTLY ONE place: the outer `finally` block below. This is intentional and load-bearing:
 *
 * - Previously the lock was released at multiple intermediate points inside the loop
 *   body (e.g. right after a block finished executing, before deciding whether to drain
 *   the next block). That created a window where `locked === false` while this execution
 *   was still logically "in flight" (about to `continue` the while-loop). A concurrent
 *   caller could observe `locked === false` during that window and start a second,
 *   overlapping execution against the same `cline` - causing double-processing of blocks
 *   and/or a busy loop racing against the drain loop here.
 * - Releasing the lock in a single outer `finally` guarantees that ANY exit path
 *   (normal return, early return, or a thrown error propagating out of the loop) resets
 *   the lock exactly once, after all loop iterations have truly stopped. This also
 *   guarantees the lock is never left stuck at `true` if an awaited tool handler throws.
 */
async function presentAssistantMessageCore(cline: Task): Promise<void> {
	const execId = `${cline.taskId}.${cline.instanceId}`

	try {
		// DRAIN LOOP: Process blocks until no pending updates remain
		// This replaces the previous self-recursive pattern (lines 958, 971)
		while (true) {
			cline.presentAssistantMessageHasPendingUpdates = false

			if (cline.currentStreamingContentIndex >= cline.assistantMessageContent.length) {
				// This may happen if the last content block was completed before
				// streaming could finish. If streaming is finished, and we're out of
				// bounds then this means we already  presented/executed the last
				// content block and are ready to continue to next request.
				if (cline.didCompleteReadingStream) {
					cline.userMessageContentReady = true
				}

				return
			}

			let block: any
			try {
				// Performance optimization: Use shallow copy instead of deep clone.
				// The block is used read-only throughout this function - we never mutate its properties.
				// We only need to protect against the reference changing during streaming, not nested mutations.
				// This provides 80-90% reduction in cloning overhead (5-100ms saved per block).
				block = { ...cline.assistantMessageContent[cline.currentStreamingContentIndex] }
			} catch (error) {
				console.error(`ERROR cloning block:`, error)
				console.error(
					`Block content:`,
					JSON.stringify(cline.assistantMessageContent[cline.currentStreamingContentIndex], null, 2),
				)
				return
			}

			switch (block.type) {
				case "mcp_tool_use": {
					// Handle native MCP tool calls (from mcp_serverName_toolName dynamic tools)
					// These are converted to the same execution path as use_mcp_tool but preserve
					// their original name in API history
					const mcpBlock = block as McpToolUse

					if (cline.didRejectTool) {
						// For native protocol, we must send a tool_result for every tool_use to avoid API errors
						const toolCallId = mcpBlock.id
						const errorMessage = !mcpBlock.partial
							? `Skipping MCP tool ${mcpBlock.name} due to user rejecting a previous tool.`
							: `MCP tool ${mcpBlock.name} was interrupted and not executed due to user rejecting a previous tool.`

						if (toolCallId) {
							cline.pushToolResultToUserContent({
								type: "tool_result",
								tool_use_id: sanitizeToolUseId(toolCallId),
								content: errorMessage,
								is_error: true,
							})
						}
						break
					}

					// Track if we've already pushed a tool result
					let hasToolResult = false
					const toolCallId = mcpBlock.id

					// Store approval feedback to merge into tool result (GitHub #10465)
					let approvalFeedback: { text: string; images?: string[] } | undefined

					const pushToolResult = (content: ToolResponse, feedbackImages?: string[]) => {
						// CANCELLATION GUARD: Don't push results if task was aborted
						if (cline.abort) {
							console.log(`[presentAssistantMessage] Skipping pushToolResult - task aborted`)
							return
						}

						if (hasToolResult) {
							console.warn(
								`[presentAssistantMessage] Skipping duplicate tool_result for mcp_tool_use: ${toolCallId}`,
							)
							return
						}

						let resultContent: string
						let imageBlocks: Anthropic.ImageBlockParam[] = []

						if (typeof content === "string") {
							resultContent = content || "(tool did not return anything)"
						} else {
							const textBlocks = content.filter((item) => item.type === "text")
							imageBlocks = content.filter((item) => item.type === "image") as Anthropic.ImageBlockParam[]
							resultContent =
								textBlocks.map((item) => (item as Anthropic.TextBlockParam).text).join("\n") ||
								"(tool did not return anything)"
						}

						// Merge approval feedback into tool result (GitHub #10465)
						if (approvalFeedback) {
							const feedbackText = formatResponse.toolApprovedWithFeedback(approvalFeedback.text)
							resultContent = `${feedbackText}\n\n${resultContent}`

							// Add feedback images to the image blocks
							if (approvalFeedback.images) {
								const feedbackImageBlocks = formatResponse.imageBlocks(approvalFeedback.images)
								imageBlocks = [...feedbackImageBlocks, ...imageBlocks]
							}
						}

						if (toolCallId) {
							cline.pushToolResultToUserContent({
								type: "tool_result",
								tool_use_id: sanitizeToolUseId(toolCallId),
								content: resultContent,
							})

							if (imageBlocks.length > 0) {
								cline.userMessageContent.push(...imageBlocks)
							}
						}

						hasToolResult = true
					}

					const toolDescription = () => `[mcp_tool: ${mcpBlock.serverName}/${mcpBlock.toolName}]`

					const askApproval = async (
						type: ClineAsk,
						partialMessage?: string,
						progressStatus?: ToolProgressStatus,
						isProtected?: boolean,
					) => {
						// CANCELLATION GUARD: Check abort before async operations
						if (cline.abort) {
							console.log(`[presentAssistantMessage] Skipping askApproval - task aborted`)
							return false
						}

						const { response, text, images } = await cline.ask(
							type,
							partialMessage,
							false,
							progressStatus,
							isProtected || false,
						)

						// CANCELLATION GUARD: Check abort after async operation completes
						if (cline.abort) {
							console.log(`[presentAssistantMessage] Task aborted during askApproval`)
							return false
						}

						if (response !== "yesButtonClicked") {
							if (text) {
								await cline.say("user_feedback", text, images)
								pushToolResult(
									formatResponse.toolResult(formatResponse.toolDeniedWithFeedback(text), images),
								)
							} else {
								pushToolResult(formatResponse.toolDenied())
							}
							cline.didRejectTool = true
							return false
						}

						// Store approval feedback to be merged into tool result (GitHub #10465)
						// Don't push it as a separate tool_result here - that would create duplicates.
						// The tool will call pushToolResult, which will merge the feedback into the actual result.
						if (text) {
							await cline.say("user_feedback", text, images)
							approvalFeedback = { text, images }
						}

						return true
					}

					const handleError = async (action: string, error: Error) => {
						// Silently ignore AskIgnoredError - this is an internal control flow
						// signal, not an actual error. It occurs when a newer ask supersedes an older one.
						if (error instanceof AskIgnoredError) {
							return
						}

						// CANCELLATION GUARD: Don't call say/pushToolResult if task aborted
						if (cline.abort) {
							console.log(`[presentAssistantMessage] Skipping handleError - task aborted`)
							return
						}

						const errorString = `Error ${action}: ${JSON.stringify(serializeError(error))}`
						await cline.say(
							"error",
							`Error ${action}:\n${error.message ?? JSON.stringify(serializeError(error), null, 2)}`,
						)
						pushToolResult(formatResponse.toolError(errorString))
					}

					if (cline.workerPermissions && !cline.workerPermissions.allowWorkerMcp) {
						if (!mcpBlock.partial)
							pushToolResult(formatResponse.toolError("MCP is disabled for this worker"))
						break
					}
					if (!mcpBlock.partial) {
						cline.recordToolUsage("use_mcp_tool")
					}

					// Resolve sanitized server name back to original server name
					// The serverName from parsing is sanitized (e.g., "my_server" from "my server")
					// We need the original name to find the actual MCP connection
					const mcpHub = cline.providerRef.deref()?.getMcpHub()
					let resolvedServerName = mcpBlock.serverName
					if (mcpHub) {
						const originalName = mcpHub.findServerNameBySanitizedName(mcpBlock.serverName)
						if (originalName) {
							resolvedServerName = originalName
						}
					}

					// Execute the MCP tool using the same handler as use_mcp_tool
					// Create a synthetic ToolUse block that the useMcpToolTool can handle
					const syntheticToolUse: ToolUse<"use_mcp_tool"> = {
						type: "tool_use",
						id: mcpBlock.id,
						name: "use_mcp_tool",
						params: {
							server_name: resolvedServerName,
							tool_name: mcpBlock.toolName,
							arguments: JSON.stringify(mcpBlock.arguments),
						},
						partial: mcpBlock.partial,
						nativeArgs: {
							server_name: resolvedServerName,
							tool_name: mcpBlock.toolName,
							arguments: mcpBlock.arguments,
						},
					}

					try {
						if (mcpBlock.partial && toolCallId && typeof cline.beginPartialToolAsk === "function") {
							cline.beginPartialToolAsk(toolCallId)
						}

						await useMcpToolTool.handle(cline, syntheticToolUse, {
							askApproval,
							handleError,
							pushToolResult,
						})
					} finally {
						if (typeof cline.endPartialToolAsk === "function") {
							cline.endPartialToolAsk()
						}
					}
					break
				}
				case "text": {
					if (cline.didRejectTool || cline.didAlreadyUseTool) {
						break
					}

					let content = block.content

					if (content) {
						// Have to do this for partial and complete since sending
						// content in thinking tags to markdown renderer will
						// automatically be removed.
						// Strip any streamed <thinking> tags from text output.
						content = content.replace(/<thinking>\s?/g, "")
						content = content.replace(/\s?<\/thinking>/g, "")
					}

					await cline.say("text", content, undefined, block.partial)
					break
				}
				case "tool_use": {
					// Native tool calling is the only supported tool calling mechanism.
					// A tool_use block without an id is invalid and cannot be executed.
					const toolCallId = (block as any).id as string | undefined
					if (!toolCallId) {
						const errorMessage =
							"Invalid tool call: missing tool_use.id. XML tool calls are no longer supported. Remove any XML tool markup (e.g. <read_file>...</read_file>) and use native tool calling instead."
						// Record a tool error for visibility. Use the reported tool name if present.
						try {
							if (
								typeof (cline as any).recordToolError === "function" &&
								typeof (block as any).name === "string"
							) {
								;(cline as any).recordToolError((block as any).name as ToolName, errorMessage)
							}
						} catch {
							// Best-effort only
						}
						cline.consecutiveMistakeCount++
						await cline.say("error", errorMessage)
						cline.userMessageContent.push({ type: "text", text: errorMessage })
						cline.didAlreadyUseTool = true
						break
					}

					// Fetch state early so it's available for toolDescription and validation
					const state = await cline.providerRef.deref()?.getState()
					const { mode, customModes, experiments: stateExperiments, disabledTools } = state ?? {}

					const toolDescription = (): string => {
						switch (block.name) {
							case "execute_command":
								return `[${block.name} for '${block.params.command}']`
							case "read_file":
								// Prefer native typed args when available; fall back to legacy params
								// Check if nativeArgs exists (native protocol)
								if (block.nativeArgs) {
									return readFileTool.getReadFileToolDescription(block.name, block.nativeArgs)
								}
								return readFileTool.getReadFileToolDescription(block.name, block.params)
							case "write_to_file":
								return `[${block.name} for '${block.params.path}']`
							case "apply_diff":
								// Native-only: tool args are structured (no XML payloads).
								return block.params?.path
									? `[${block.name} for '${block.params.path}']`
									: `[${block.name}]`
							case "search_files":
								return `[${block.name} for '${block.params.regex}'${
									block.params.file_pattern ? ` in '${block.params.file_pattern}'` : ""
								}]`
							case "edit":
							case "search_and_replace":
								return `[${block.name} for '${block.params.file_path}']`
							case "search_replace":
								return `[${block.name} for '${block.params.file_path}']`
							case "edit_file":
								return `[${block.name} for '${block.params.file_path}']`
							case "apply_patch":
								return `[${block.name}]`
							case "list_files":
								return `[${block.name} for '${block.params.path}']`
							case "use_mcp_tool":
								return `[${block.name} for '${block.params.server_name}']`
							case "access_mcp_resource":
								return `[${block.name} for '${block.params.server_name}']`
							case "ask_followup_question":
								return `[${block.name} for '${block.params.question}']`
							case "attempt_completion":
								return `[${block.name}]`
							case "switch_mode":
								return `[${block.name} to '${block.params.mode_slug}'${block.params.reason ? ` because: ${block.params.reason}` : ""}]`
							case "codebase_search":
								return `[${block.name} for '${block.params.query}']`
							case "read_command_output":
								return `[${block.name} for '${block.params.artifact_id}']`
							case "update_todo_list":
								return `[${block.name}]`
							case "new_task": {
								const mode = block.params.mode ?? defaultModeSlug
								const message = block.params.message ?? "(no message)"
								const modeName = getModeBySlug(mode, customModes)?.name ?? mode
								return `[${block.name} in ${modeName} mode: '${message}']`
							}
							case "run_slash_command":
								return `[${block.name} for '${block.params.command}'${block.params.args ? ` with args: ${block.params.args}` : ""}]`
							case "skill":
								return `[${block.name} for '${block.params.skill}'${block.params.args ? ` with args: ${block.params.args}` : ""}]`
							case "generate_image":
								return `[${block.name} for '${block.params.path}']`
							default:
								return `[${block.name}]`
						}
					}

					if (cline.didRejectTool) {
						// Ignore any tool content after user has rejected tool once.
						// For native tool calling, we must send a tool_result for every tool_use to avoid API errors
						const errorMessage = !block.partial
							? `Skipping tool ${toolDescription()} due to user rejecting a previous tool.`
							: `Tool ${toolDescription()} was interrupted and not executed due to user rejecting a previous tool.`

						cline.pushToolResultToUserContent({
							type: "tool_result",
							tool_use_id: sanitizeToolUseId(toolCallId),
							content: errorMessage,
							is_error: true,
						})

						break
					}

					// Track if we've already pushed a tool result for this tool call (native tool calling only)
					let hasToolResult = false

					const reportUnusableToolCall = async (errorMessage: string, chatKey: string) => {
						// The drain loop shallow-copies the block, so the flag has to live on
						// the source object. Otherwise a later presentAssistantMessage for the
						// same block says the error again.
						const sourceBlock = cline.assistantMessageContent[cline.currentStreamingContentIndex] as
							| (ToolUse & { uiErrorReported?: boolean })
							| undefined
						const toolUseBlock = block as ToolUse & { uiErrorReported?: boolean }
						if (sourceBlock?.uiErrorReported || toolUseBlock.uiErrorReported) {
							return
						}
						if (sourceBlock) {
							sourceBlock.uiErrorReported = true
						}
						toolUseBlock.uiErrorReported = true

						try {
							await cline.removePartialAskForToolCall(toolCallId)
						} catch {
							// Best-effort only: the model still needs the tool_result below.
						}

						const rawArgumentsLength =
							typeof (block as { rawArgumentsLength?: number }).rawArgumentsLength === "number"
								? (block as { rawArgumentsLength?: number }).rawArgumentsLength
								: 0
						console.warn(
							`[presentAssistantMessage] tool call cannot be executed: toolName=${block.name} toolCallId=${toolCallId} rawArgumentsLength=${rawArgumentsLength} error=${errorMessage}`,
						)

						const chatError = t(chatKey, { toolName: block.name })
						try {
							await cline.say("error", chatError)
						} catch {
							// Best-effort only
						}
					}

					// If this is a native tool call but the parser couldn't construct nativeArgs
					// (e.g., malformed/unfinished JSON in a streaming tool call), we must NOT attempt to
					// execute the tool. Instead, emit exactly one structured tool_result so the provider
					// receives a matching tool_result for the tool_use_id.
					//
					// This avoids executing an invalid tool_use block and prevents duplicate/fragmented
					// error reporting.
					if (!block.partial && block.parseError) {
						const errorMessage = block.parseError
						const emptyArgumentsMessage = NativeToolCallParser.missingToolArgumentsMessage(block.name)
						const chatKey =
							errorMessage === emptyArgumentsMessage
								? "tools:unusableToolCall.emptyArguments"
								: "tools:unusableToolCall.invalidArguments"

						cline.consecutiveMistakeCount++
						try {
							cline.recordToolError(block.name as ToolName, errorMessage)
						} catch {
							// Best-effort only
						}

						await reportUnusableToolCall(errorMessage, chatKey)

						// Push tool_result directly without setting didAlreadyUseTool so streaming can
						// continue gracefully. Unknown names still need a matching tool_result.
						cline.pushToolResultToUserContent({
							type: "tool_result",
							tool_use_id: sanitizeToolUseId(toolCallId),
							content: formatResponse.toolError(errorMessage),
							is_error: true,
						})

						break
					}

					if (!block.partial) {
						const customTool = stateExperiments?.customTools
							? customToolRegistry.get(block.name)
							: undefined
						const isKnownTool = isValidToolName(String(block.name), stateExperiments)
						if (isKnownTool && !block.nativeArgs && !customTool) {
							const errorMessage = [
								`Invalid tool call for '${block.name}': the arguments were invalid or incomplete and the call could not be executed.`,
								describeToolParameters(block.name),
								"Retry the call with complete arguments that match the tool schema.",
							]
								.filter(Boolean)
								.join(" ")

							cline.consecutiveMistakeCount++
							try {
								cline.recordToolError(block.name as ToolName, errorMessage)
							} catch {
								// Best-effort only
							}

							await reportUnusableToolCall(errorMessage, "tools:unusableToolCall.invalidArguments")

							// Push tool_result directly without setting didAlreadyUseTool so streaming can
							// continue gracefully.
							cline.pushToolResultToUserContent({
								type: "tool_result",
								tool_use_id: sanitizeToolUseId(toolCallId),
								content: formatResponse.toolError(errorMessage),
								is_error: true,
							})

							break
						}
					}

					// Store approval feedback to merge into tool result (GitHub #10465)
					let approvalFeedback: { text: string; images?: string[] } | undefined

					const pushToolResult = (content: ToolResponse) => {
						// CANCELLATION GUARD: Don't push results if task was aborted
						if (cline.abort) {
							console.log(`[presentAssistantMessage] Skipping pushToolResult - task aborted`)
							return
						}

						// Native tool calling: only allow ONE tool_result per tool call
						if (hasToolResult) {
							console.warn(
								`[presentAssistantMessage] Skipping duplicate tool_result for tool_use_id: ${toolCallId}`,
							)
							return
						}

						let resultContent: string
						let imageBlocks: Anthropic.ImageBlockParam[] = []

						if (typeof content === "string") {
							resultContent = content || "(tool did not return anything)"
						} else {
							const textBlocks = content.filter((item) => item.type === "text")
							imageBlocks = content.filter((item) => item.type === "image") as Anthropic.ImageBlockParam[]
							resultContent =
								textBlocks.map((item) => (item as Anthropic.TextBlockParam).text).join("\n") ||
								"(tool did not return anything)"
						}

						// Tell the model about parameters the tool does not define, so it stops sending them.
						if (block.ignoredParams?.length) {
							resultContent = `${resultContent}\n\n${formatIgnoredParametersNote(block.name, block.ignoredParams)}`
						}

						// Merge approval feedback into tool result (GitHub #10465)
						if (approvalFeedback) {
							const feedbackText = formatResponse.toolApprovedWithFeedback(approvalFeedback.text)
							resultContent = `${feedbackText}\n\n${resultContent}`
							if (approvalFeedback.images) {
								const feedbackImageBlocks = formatResponse.imageBlocks(approvalFeedback.images)
								imageBlocks = [...feedbackImageBlocks, ...imageBlocks]
							}
						}

						cline.pushToolResultToUserContent({
							type: "tool_result",
							tool_use_id: sanitizeToolUseId(toolCallId),
							content: resultContent,
						})

						if (imageBlocks.length > 0) {
							cline.userMessageContent.push(...imageBlocks)
						}

						hasToolResult = true
					}

					const askApproval = async (
						type: ClineAsk,
						partialMessage?: string,
						progressStatus?: ToolProgressStatus,
						isProtected?: boolean,
					) => {
						// CANCELLATION GUARD: Check abort before async operations
						if (cline.abort) {
							console.log(`[presentAssistantMessage] Skipping askApproval - task aborted`)
							return false
						}

						const { response, text, images } = await cline.ask(
							type,
							partialMessage,
							false,
							progressStatus,
							isProtected || false,
						)

						// CANCELLATION GUARD: Check abort after async operation completes
						if (cline.abort) {
							console.log(`[presentAssistantMessage] Task aborted during askApproval`)
							return false
						}

						if (response !== "yesButtonClicked") {
							// Handle both messageResponse and noButtonClicked with text.
							if (text) {
								await cline.say("user_feedback", text, images)
								pushToolResult(
									formatResponse.toolResult(formatResponse.toolDeniedWithFeedback(text), images),
								)
							} else {
								pushToolResult(formatResponse.toolDenied())
							}
							cline.didRejectTool = true
							return false
						}

						// Store approval feedback to be merged into tool result (GitHub #10465)
						// Don't push it as a separate tool_result here - that would create duplicates.
						// The tool will call pushToolResult, which will merge the feedback into the actual result.
						if (text) {
							await cline.say("user_feedback", text, images)
							approvalFeedback = { text, images }
						}

						return true
					}

					const askFinishSubTaskApproval = async () => {
						// Ask the user to approve this task has completed, and he has
						// reviewed it, and we can declare task is finished and return
						// control to the parent task to continue running the rest of
						// the sub-tasks.
						const toolMessage = JSON.stringify({ tool: "finishTask" })
						return await askApproval("tool", toolMessage)
					}

					const handleError = async (action: string, error: Error) => {
						// Silently ignore AskIgnoredError - this is an internal control flow
						// signal, not an actual error. It occurs when a newer ask supersedes an older one.
						if (error instanceof AskIgnoredError) {
							return
						}

						// CANCELLATION GUARD: Don't call say/pushToolResult if task aborted
						if (cline.abort) {
							console.log(`[presentAssistantMessage] Skipping handleError - task aborted`)
							return
						}

						const errorString = `Error ${action}: ${JSON.stringify(serializeError(error))}`

						await cline.say(
							"error",
							`Error ${action}:\n${error.message ?? JSON.stringify(serializeError(error), null, 2)}`,
						)

						pushToolResult(formatResponse.toolError(errorString))
					}

					const permissions = cline.workerPermissions
					if (
						permissions &&
						(block.name === "new_task" ||
							block.name === "switch_mode" ||
							(block.name === "execute_command" && !permissions.allowWorkerCommands) ||
							((block.name === "use_mcp_tool" || block.name === "access_mcp_resource") &&
								!permissions.allowWorkerMcp))
					) {
						if (!block.partial)
							pushToolResult(formatResponse.toolError(`${block.name} is disabled for this worker`))
						break
					}
					if (!block.partial) {
						// Check if this is a custom tool - if so, record as "custom_tool" (like MCP tools)
						const isCustomTool = stateExperiments?.customTools && customToolRegistry.has(block.name)
						const recordName = isCustomTool ? "custom_tool" : block.name
						cline.recordToolUsage(recordName)
					}

					// Validate tool use before execution - ONLY for complete (non-partial) blocks.
					// Validating partial blocks would cause validation errors to be thrown repeatedly
					// during streaming, pushing multiple tool_results for the same tool_use_id and
					// potentially causing the stream to appear frozen.
					if (!block.partial) {
						const modelInfo = cline.api.getModel()
						// Resolve aliases in includedTools before validation
						// e.g., "edit_file" should resolve to "apply_diff"
						const rawIncludedTools = modelInfo?.info?.includedTools
						const { resolveToolAlias } = await import("../prompts/tools/filter-tools-for-mode")
						const includedTools = rawIncludedTools?.map((tool) => resolveToolAlias(tool))

						try {
							const toolRequirements =
								disabledTools?.reduce(
									(acc: Record<string, boolean>, tool: string) => {
										acc[tool] = false
										const resolvedToolName = resolveToolAlias(tool)
										acc[resolvedToolName] = false
										return acc
									},
									{} as Record<string, boolean>,
								) ?? {}

							validateToolUse(
								block.name as ToolName,
								mode ?? defaultModeSlug,
								customModes ?? [],
								toolRequirements,
								block.params,
								stateExperiments,
								includedTools,
							)
						} catch (error) {
							cline.consecutiveMistakeCount++
							// For validation errors (unknown tool, tool not allowed for mode), we need to:
							// 1. Send a tool_result with the error (required for native tool calling)
							// 2. NOT set didAlreadyUseTool = true (the tool was never executed, just failed validation)
							// This prevents the stream from being interrupted with "Response interrupted by tool use result"
							// which would cause the extension to appear to hang
							const errorContent = formatResponse.toolError(error.message)
							// Push tool_result directly without setting didAlreadyUseTool
							cline.pushToolResultToUserContent({
								type: "tool_result",
								tool_use_id: sanitizeToolUseId(toolCallId),
								content: typeof errorContent === "string" ? errorContent : "(validation error)",
								is_error: true,
							})

							break
						}
					}

					// Check for identical consecutive tool calls.
					if (!block.partial) {
						if (cline.workerPermissions) {
							await cline.waitForWorkerResume()
							if (cline.abort) break
						}
						// Use the detector to check for repetition, passing the ToolUse
						// block directly.
						const repetitionCheck = cline.toolRepetitionDetector.check(block)

						// If execution is not allowed, notify user and break.
						if (!repetitionCheck.allowExecution && repetitionCheck.askUser) {
							// Handle repetition similar to mistake_limit_reached pattern.
							const { response, text, images } = await cline.ask(
								repetitionCheck.askUser.messageKey as ClineAsk,
								repetitionCheck.askUser.messageDetail.replace("{toolName}", block.name),
							)

							if (response === "messageResponse") {
								// Add user feedback to userContent.
								cline.userMessageContent.push(
									{
										type: "text" as const,
										text: `Tool repetition limit reached. User feedback: ${text}`,
									},
									...formatResponse.imageBlocks(images),
								)

								// Add user feedback to chat.
								await cline.say("user_feedback", text, images)
							}

							// Return tool result message about the repetition
							pushToolResult(
								formatResponse.toolError(
									`Tool call repetition limit reached for ${block.name}. Please try a different approach.`,
								),
							)
							break
						}
					}

					try {
						if (block.partial && typeof cline.beginPartialToolAsk === "function") {
							cline.beginPartialToolAsk(toolCallId)
						}

						switch (block.name) {
							case "write_to_file":
								await checkpointSaveAndMark(cline)
								await writeToFileTool.handle(cline, block as ToolUse<"write_to_file">, {
									askApproval,
									handleError,
									pushToolResult,
								})
								break
							case "update_todo_list":
								await updateTodoListTool.handle(cline, block as ToolUse<"update_todo_list">, {
									askApproval,
									handleError,
									pushToolResult,
								})
								break
							case "apply_diff":
								await checkpointSaveAndMark(cline)
								await applyDiffToolClass.handle(cline, block as ToolUse<"apply_diff">, {
									askApproval,
									handleError,
									pushToolResult,
								})
								break
							case "edit":
							case "search_and_replace":
								await checkpointSaveAndMark(cline)
								await editTool.handle(cline, block as ToolUse<"edit">, {
									askApproval,
									handleError,
									pushToolResult,
								})
								break
							case "search_replace":
								await checkpointSaveAndMark(cline)
								await searchReplaceTool.handle(cline, block as ToolUse<"search_replace">, {
									askApproval,
									handleError,
									pushToolResult,
								})
								break
							case "edit_file":
								await checkpointSaveAndMark(cline)
								await editFileTool.handle(cline, block as ToolUse<"edit_file">, {
									askApproval,
									handleError,
									pushToolResult,
								})
								break
							case "apply_patch":
								await checkpointSaveAndMark(cline)
								await applyPatchTool.handle(cline, block as ToolUse<"apply_patch">, {
									askApproval,
									handleError,
									pushToolResult,
								})
								break
							case "read_file":
								// Type assertion is safe here because we're in the "read_file" case
								await readFileTool.handle(cline, block as ToolUse<"read_file">, {
									askApproval,
									handleError,
									pushToolResult,
								})
								break
							case "list_files":
								await listFilesTool.handle(cline, block as ToolUse<"list_files">, {
									askApproval,
									handleError,
									pushToolResult,
								})
								break
							case "codebase_search":
								await codebaseSearchTool.handle(cline, block as ToolUse<"codebase_search">, {
									askApproval,
									handleError,
									pushToolResult,
								})
								break
							case "search_files":
								await searchFilesTool.handle(cline, block as ToolUse<"search_files">, {
									askApproval,
									handleError,
									pushToolResult,
								})
								break
							case "execute_command":
								await executeCommandTool.handle(cline, block as ToolUse<"execute_command">, {
									askApproval,
									handleError,
									pushToolResult,
								})
								break
							case "read_command_output":
								await readCommandOutputTool.handle(cline, block as ToolUse<"read_command_output">, {
									askApproval,
									handleError,
									pushToolResult,
								})
								break
							case "use_mcp_tool":
								await useMcpToolTool.handle(cline, block as ToolUse<"use_mcp_tool">, {
									askApproval,
									handleError,
									pushToolResult,
								})
								break
							case "access_mcp_resource":
								await accessMcpResourceTool.handle(cline, block as ToolUse<"access_mcp_resource">, {
									askApproval,
									handleError,
									pushToolResult,
								})
								break
							case "ask_followup_question":
								await askFollowupQuestionTool.handle(cline, block as ToolUse<"ask_followup_question">, {
									askApproval,
									handleError,
									pushToolResult,
								})
								break
							case "new_task":
								await checkpointSaveAndMark(cline)
								await newTaskTool.handle(cline, block as ToolUse<"new_task">, {
									askApproval,
									handleError,
									pushToolResult,
									toolCallId: block.id,
								})
								break
							case "attempt_completion": {
								const completionCallbacks: AttemptCompletionCallbacks = {
									askApproval,
									handleError,
									pushToolResult,
									askFinishSubTaskApproval,
									toolDescription,
								}
								await attemptCompletionTool.handle(
									cline,
									block as ToolUse<"attempt_completion">,
									completionCallbacks,
								)

								// CRITICAL: Do NOT force-finalize partial blocks or set completion status here.
								// Partial blocks are streaming previews only. The final non-partial block will:
								// 1. Call execute() which handles approval, delegation, and tool_result
								// 2. Set COMPLETING status from within execute() after all logic completes
								// 3. Set userMessageContentReady via normal block processing flow
								//
								// Setting status or userMessageContentReady here would stop the task loop
								// before execute() runs, preventing child-to-parent delegation.
								//
								// The resurrection protection is handled by the loop guard in Task.ts
								// which checks COMPLETING status BETWEEN iterations, not during tool execution.
								break
							}
							case "run_slash_command":
								await runSlashCommandTool.handle(cline, block as ToolUse<"run_slash_command">, {
									askApproval,
									handleError,
									pushToolResult,
								})
								break
							case "skill":
								await skillTool.handle(cline, block as ToolUse<"skill">, {
									askApproval,
									handleError,
									pushToolResult,
								})
								break
							case "generate_image":
								await checkpointSaveAndMark(cline)
								await generateImageTool.handle(cline, block as ToolUse<"generate_image">, {
									askApproval,
									handleError,
									pushToolResult,
								})
								break
							default: {
								// Handle unknown/invalid tool names OR custom tools
								// This is critical for native tool calling where every tool_use MUST have a tool_result

								// CRITICAL: Don't process partial blocks for unknown tools - just let them stream in.
								// If we try to show errors for partial blocks, we'd show the error on every streaming chunk,
								// creating a loop that appears to freeze the extension. Only handle complete blocks.
								if (block.partial) {
									break
								}

								const customTool = stateExperiments?.customTools
									? customToolRegistry.get(block.name)
									: undefined

								if (customTool) {
									try {
										let customToolArgs

										if (customTool.parameters) {
											try {
												customToolArgs = customTool.parameters.parse(
													block.nativeArgs || block.params || {},
												)
											} catch (parseParamsError) {
												const message = `Custom tool "${block.name}" argument validation failed: ${parseParamsError.message}`
												console.error(message)
												cline.consecutiveMistakeCount++
												await cline.say("error", message)
												pushToolResult(formatResponse.toolError(message))
												break
											}
										}

										const result = await customTool.execute(customToolArgs, {
											mode: mode ?? defaultModeSlug,
											task: cline,
										})

										pushToolResult(result)
										cline.consecutiveMistakeCount = 0
									} catch (executionError: any) {
										cline.consecutiveMistakeCount++
										// Record custom tool error with static name
										cline.recordToolError("custom_tool", executionError.message)
										await handleError(`executing custom tool "${block.name}"`, executionError)
									}

									break
								}

								// Not a custom tool - handle as unknown tool error
								const errorMessage = `Unknown tool "${block.name}". This tool does not exist. Please use one of the available tools.`
								cline.consecutiveMistakeCount++
								cline.recordToolError(block.name as ToolName, errorMessage)
								await cline.say("error", t("tools:unknownToolError", { toolName: block.name }))
								// Push tool_result directly WITHOUT setting didAlreadyUseTool
								// This prevents the stream from being interrupted with "Response interrupted by tool use result"
								cline.pushToolResultToUserContent({
									type: "tool_result",
									tool_use_id: sanitizeToolUseId(toolCallId),
									content: formatResponse.toolError(errorMessage),
									is_error: true,
								})
								break
							}
						}
					} finally {
						if (typeof cline.endPartialToolAsk === "function") {
							cline.endPartialToolAsk()
						}
					}

					break
				}
			}

			// NOTE ON LOCK STATE: the lock intentionally stays `true` here (it is released
			// exactly once, in the outer `finally` of this function). See the LOCK CONTRACT
			// comment on presentAssistantMessageCore for why releasing it mid-loop is unsafe:
			// it would open a window where a concurrent caller could start a second overlapping
			// execution while this drain loop is still deciding whether to `continue` or exit.

			// NOTE: When tool is rejected, iterator stream is interrupted and it waits
			// for `userMessageContentReady` to be true. Future calls to present will
			// skip execution since `didRejectTool` and iterate until `contentIndex` is
			// set to message length and it sets userMessageContentReady to true itself
			// (instead of preemptively doing it in iterator).
			if (!block.partial || cline.didRejectTool || cline.didAlreadyUseTool) {
				// Block is finished streaming and executing.
				if (cline.currentStreamingContentIndex === cline.assistantMessageContent.length - 1) {
					// It's okay that we increment if !didCompleteReadingStream, it'll
					// just return because out of bounds and as streaming continues it
					// will call `presentAssitantMessage` if a new block is ready. If
					// streaming is finished then we set `userMessageContentReady` to
					// true when out of bounds. This gracefully allows the stream to
					// continue on and all potential content blocks be presented.
					// Last block is complete and it is finished executing
					cline.userMessageContentReady = true // Will allow `pWaitFor` to continue.
				}

				// Call next block if it exists (if not then read stream will call it
				// when it's ready).
				// Need to increment regardless, so when read stream calls this function
				// again it will be streaming the next block.
				cline.currentStreamingContentIndex++

				if (cline.currentStreamingContentIndex < cline.assistantMessageContent.length) {
					// IMPORTANT: Guard here prevents recursive processing of blocks after attempt_completion.
					// DO NOT add a similar guard at the start of the function - it blocks subtask processing!
					// See specification: plans/presentAssistantMessage-infinite-loop-fix-spec.md
					// COMPLETION_GUARD: Stop processing if task is completing/completed
					// Note: Status may have changed during execution (e.g., after attempt_completion)
					// TypeScript's flow analysis doesn't account for runtime changes, so we cast to full enum
					const currentStatus = cline.taskCompletionStatus as TaskCompletionStatus
					if (
						currentStatus === TaskCompletionStatus.COMPLETING ||
						currentStatus === TaskCompletionStatus.COMPLETED
					) {
						cline.userMessageContentReady = true
						return
					}

					// DRAIN: Continue processing next block in the same execution
					// Previously this was a recursive call (line 1000), but that could cause stack issues
					// The drain loop (line 114) will process the next block
					continue
				} else {
					// CRITICAL FIX: If we're out of bounds and the stream is complete, set userMessageContentReady
					// This handles the case where assistantMessageContent is empty or becomes empty after processing
					if (cline.didCompleteReadingStream) {
						cline.userMessageContentReady = true
					}
				}
			}

			// Block is partial, but the read stream may have finished.
			// Check if more updates are pending and continue the drain loop
			if (cline.presentAssistantMessageHasPendingUpdates) {
				// DRAIN: Loop back to process pending updates
				// Previously this was a recursive call (line 1013)
				continue
			}

			// DRAIN EXIT: No more blocks to process and no pending updates
			// Exit the drain loop; the lock is released below in the outer finally.
			break
		} // End of while(true) drain loop
	} finally {
		// SINGLE-WRITER LOCK RELEASE: this is the ONLY place that clears the lock.
		// Runs on every exit path - normal completion, early `return`, or an error
		// thrown from anywhere inside the loop (e.g. an awaited tool handler rejecting).
		// This guarantees the lock can never be left stuck at `true`, which would
		// otherwise deadlock every future joiner waiting on `_presentAssistantMessageActivePromise`.
		cline.presentAssistantMessageLocked = false
	}
}

/**
 * save checkpoint and mark done in the current streaming task.
 * @param task The Task instance to checkpoint save and mark.
 * @returns
 */
async function checkpointSaveAndMark(task: Task) {
	if (task.currentStreamingDidCheckpoint) {
		return
	}
	try {
		await task.checkpointSave(true)
		task.currentStreamingDidCheckpoint = true
	} catch (error) {
		console.error(`[Task#presentAssistantMessage] Error saving checkpoint: ${error.message}`, error)
	}
}

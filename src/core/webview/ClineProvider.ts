import os from "os"
import { randomUUID } from "crypto"
import * as path from "path"
import fs from "fs/promises"
import EventEmitter from "events"

import { Anthropic } from "@anthropic-ai/sdk"
import delay from "delay"
import axios from "axios"
import pWaitFor from "p-wait-for"
import * as vscode from "vscode"

import {
	type TaskProviderLike,
	type TaskProviderEvents,
	type GlobalState,
	type ProviderName,
	type ProviderSettings,
	type AiCodeOrchestratorSettings,
	type ProviderSettingsEntry,
	type CodeActionId,
	type CodeActionName,
	type TerminalActionId,
	type TerminalActionPromptType,
	type HistoryItem,
	type CreateTaskOptions,
	type TokenUsage,
	type ToolUsage,
	type ExtensionMessage,
	type ExtensionState,
	AiCodeOrchestratorEventName,
	requestyDefaultModelId,
	openRouterDefaultModelId,
	DEFAULT_WRITE_DELAY_MS,
	ORGANIZATION_ALLOW_ALL,
	DEFAULT_MODES,
	DEFAULT_CHECKPOINT_TIMEOUT_SECONDS,
	getModelId,
	modelIdKeys,
	modelIdKeysByProvider,
	isRetiredProvider,
} from "@ai-code-orchestrator/types"
import { safeJsonParse } from "@ai-code-orchestrator/core"
import { aggregateTaskCostsRecursive, type AggregatedCosts } from "./aggregateTaskCosts"

import { Package } from "../../shared/package"
import { findLast } from "../../shared/array"
import { supportPrompt } from "../../shared/support-prompt"
import { GlobalFileNames } from "../../shared/globalFileNames"
import { Mode, defaultModeSlug, getModeBySlug } from "../../shared/modes"
import { experimentDefault } from "../../shared/experiments"
import { formatLanguage } from "../../shared/language"
import { WebviewMessage } from "../../shared/WebviewMessage"
import { EMBEDDING_MODEL_PROFILES } from "../../shared/embeddingModels"
import { ProfileValidator } from "../../shared/ProfileValidator"

import { Terminal } from "../../integrations/terminal/Terminal"
import { downloadTask, getTaskFileName } from "../../integrations/misc/export-markdown"
import { resolveDefaultSaveUri, saveLastExportPath } from "../../utils/export"
import { getTheme } from "../../integrations/theme/getTheme"
import WorkspaceTracker from "../../integrations/workspace/WorkspaceTracker"

import { McpHub } from "../../services/mcp/McpHub"
import { McpServerManager } from "../../services/mcp/McpServerManager"
import { ShadowCheckpointService } from "../../services/checkpoints/ShadowCheckpointService"
import { CodeIndexManager } from "../../services/code-index/manager"
import type { IndexProgressUpdate } from "../../services/code-index/interfaces/manager"
import { SkillsManager } from "../../services/skills/SkillsManager"

import { fileExistsAtPath } from "../../utils/fs"
import { setTtsEnabled, setTtsSpeed } from "../../utils/tts"
import { getWorkspaceGitInfo } from "../../utils/git"
import { getWorkspacePath } from "../../utils/path"
import { OrganizationAllowListViolationError } from "../../utils/errors"

import { setPanel } from "../../activate/registerCommands"

import { t } from "../../i18n"

import { buildApiHandler } from "../../api"
import { forceFullModelDetailsLoad, hasLoadedFullDetails } from "../../api/providers/fetchers/lmstudio"

import { ContextProxy } from "../config/ContextProxy"
import { ProviderSettingsManager } from "../config/ProviderSettingsManager"
import { CustomModesManager } from "../config/CustomModesManager"
import { Task } from "../task/Task"

import { webviewMessageHandler } from "./webviewMessageHandler"
import { sanitizeToolUseId } from "../../utils/tool-id"
import { OrchestrationService } from "../orchestration/service"
import { GitIntegrationAdapter } from "../orchestration/integrationAdapter"
import { OrchestrationSynthesisAdapter, ReviewerAdapter } from "../orchestration/reviewerAdapter"
import { GlobalStateOrchestrationPersistence } from "../orchestration/persistence"
import { AgentRuntime, describeWorkers } from "../orchestration/agentRuntime"
import type { OrchestrationNode } from "../orchestration/types"
import {
	readyAssignments,
	batchReport,
	isReviewOnlyGoal,
	parseAndValidatePlan,
	redactPlannerContext,
	validateReviewOnlyPlan,
} from "../orchestration/planner"
import type { ClineMessage, TodoItem } from "@ai-code-orchestrator/types"
import {
	type ApiMessage,
	readApiMessages,
	saveApiMessages,
	saveTaskMessages,
	TaskHistoryStore,
} from "../task-persistence"
import { readTaskMessages } from "../task-persistence/taskMessages"
import { getNonce } from "./getNonce"
import { getUri } from "./getUri"
import { REQUESTY_BASE_URL } from "../../shared/utils/requesty"
import { validateAndFixToolResultIds } from "../task/validateToolResultIds"

/**
 * https://github.com/microsoft/vscode-webview-ui-toolkit-samples/blob/main/default/weather-webview/src/providers/WeatherViewProvider.ts
 * https://github.com/KumarVariable/vscode-extension-sidebar-html/blob/master/src/customSidebarViewProvider.ts
 */

export type ClineProviderEvents = {
	clineCreated: [cline: Task]
}

interface PendingEditOperation {
	messageTs: number
	editedContent: string
	images?: string[]
	messageIndex: number
	apiConversationHistoryIndex: number
	timeoutId: NodeJS.Timeout
	createdAt: number
}

export class ClineProvider
	extends EventEmitter<TaskProviderEvents>
	implements vscode.WebviewViewProvider, TaskProviderLike
{
	// Used in package.json as the view's id. This value cannot be changed due
	// to how VSCode caches views based on their id, and updating the id would
	// break existing instances of the extension.
	public static readonly sideBarId = `${Package.name}.SidebarProvider`
	public static readonly tabPanelId = `${Package.name}.TabPanelProvider`
	private static activeInstances: Set<ClineProvider> = new Set()
	private disposables: vscode.Disposable[] = []
	private webviewDisposables: vscode.Disposable[] = []
	private view?: vscode.WebviewView | vscode.WebviewPanel
	private clineStack: Task[] = []
	private codeIndexStatusSubscription?: vscode.Disposable
	private codeIndexManager?: CodeIndexManager
	private _workspaceTracker?: WorkspaceTracker // workSpaceTracker read-only for access outside this class
	protected mcpHub?: McpHub // Change from private to protected
	protected skillsManager?: SkillsManager
	private taskCreationCallback: (task: Task) => void
	private taskEventListeners: WeakMap<Task, Array<() => void>> = new WeakMap()
	private currentWorkspacePath: string | undefined
	private _disposed = false
	private clearTaskInFlight?: Promise<void>

	private recentTasksCache?: string[]
	public readonly taskHistoryStore: TaskHistoryStore
	private taskHistoryStoreInitialized = false
	private readonly delegationResumeInFlight = new Map<string, { childTaskId: string; promise: Promise<void> }>()
	private readonly delegationResumeTasks = new Map<
		string,
		{ childTaskId: string; task: Task; runtimeResumed: boolean }
	>()
	private delegationInProgress = new Set<string>()
	private globalStateWriteThroughTimer: ReturnType<typeof setTimeout> | null = null
	private static readonly GLOBAL_STATE_WRITE_THROUGH_DEBOUNCE_MS = 5000 // 5 seconds
	private pendingOperations: Map<string, PendingEditOperation> = new Map()
	private static readonly PENDING_OPERATION_TIMEOUT_MS = 30000 // 30 seconds

	/**
	 * Monotonically increasing sequence number for clineMessages state pushes.
	 * Used by the frontend to reject stale state that arrives out-of-order.
	 */
	private clineMessagesSeq = 0
	private static readonly STATE_POST_DEBOUNCE_MS = 32
	private pendingStatePost?: Promise<void>

	public isViewLaunched = false
	public settingsImportedAt?: number
	public readonly latestAnnouncementId = "1.3.5-release" // Release announcement shown once after updating.
	public readonly providerSettingsManager: ProviderSettingsManager
	public readonly customModesManager: CustomModesManager
	private orchestrationService?: OrchestrationService
	private agentRuntime?: AgentRuntime
	private archivedWorkers?: ReturnType<typeof describeWorkers>

	constructor(
		readonly context: vscode.ExtensionContext,
		private readonly outputChannel: vscode.OutputChannel,
		private readonly renderContext: "sidebar" | "editor" = "sidebar",
		public readonly contextProxy: ContextProxy,
	) {
		super()
		this.currentWorkspacePath = getWorkspacePath()

		ClineProvider.activeInstances.add(this)

		this.updateGlobalState("codebaseIndexModels", EMBEDDING_MODEL_PROFILES)

		// Initialize the per-task file-based history store.
		// The globalState write-through is debounced separately (not on every mutation)
		// since per-task files are authoritative and globalState is only for downgrade compat.
		this.taskHistoryStore = new TaskHistoryStore(this.contextProxy.globalStorageUri.fsPath, {
			onWrite: async () => {
				this.scheduleGlobalStateWriteThrough()
			},
			onExternalChange: () => {
				// External reconcile updates are not local upserts, so reuse the
				// existing full-history broadcast rather than a new message type.
				void this.broadcastTaskHistoryUpdate().catch((error) => {
					this.log(
						`[taskHistoryStore] Failed to broadcast external history change: ${error instanceof Error ? error.message : String(error)}`,
					)
				})
			},
		})
		this.initializeTaskHistoryStore().catch((error) => {
			this.log(`Failed to initialize TaskHistoryStore: ${error}`)
		})

		this._workspaceTracker = new WorkspaceTracker(this)

		this.providerSettingsManager = new ProviderSettingsManager(this.context)

		this.customModesManager = new CustomModesManager(this.context, async () => {
			await this.postStateToWebviewWithoutClineMessages()
		})

		// Initialize MCP Hub through the singleton manager
		McpServerManager.getInstance(this.context, this)
			.then((hub) => {
				this.mcpHub = hub
				this.mcpHub.registerClient()
			})
			.catch((error) => {
				this.log(`Failed to initialize MCP Hub: ${error}`)
			})

		// Initialize Skills Manager for skill discovery
		this.skillsManager = new SkillsManager(this)
		this.skillsManager.initialize().catch((error) => {
			this.log(`Failed to initialize Skills Manager: ${error}`)
		})

		// Forward <most> task events to the provider.
		// We do something fairly similar for the IPC-based API.
		this.taskCreationCallback = (instance: Task) => {
			this.emit(AiCodeOrchestratorEventName.TaskCreated, instance)

			// Create named listener functions so we can remove them later.
			const onTaskStarted = () => this.emit(AiCodeOrchestratorEventName.TaskStarted, instance.taskId)
			const onTaskCompleted = (taskId: string, tokenUsage: TokenUsage, toolUsage: ToolUsage) =>
				this.emit(AiCodeOrchestratorEventName.TaskCompleted, taskId, tokenUsage, toolUsage)
			const onTaskAborted = async () => {
				this.emit(AiCodeOrchestratorEventName.TaskAborted, instance.taskId)

				try {
					// Only rehydrate on genuine streaming failures.
					// User-initiated cancels are handled by cancelTask().
					// TODO: During a full stack drain (clearTaskImpl) this rehydrate can
					// push a task back onto the stack. The `current.instanceId` guard does
					// not help when the last task is removed, because getCurrentTask()
					// already returns undefined by then. An explicit drain-scoped guard is
					// needed.
					if (instance.abortReason === "streaming_failed") {
						// Defensive safeguard: if another path already replaced this instance, skip
						const current = this.getCurrentTask()
						if (current && current.instanceId !== instance.instanceId) {
							this.log(
								`[onTaskAborted] Skipping rehydrate: current instance ${current.instanceId} != aborted ${instance.instanceId}`,
							)
							return
						}

						const { historyItem } = await this.getTaskWithId(instance.taskId)
						const rootTask = instance.rootTask
						const parentTask = instance.parentTask
						await this.createTaskWithHistoryItem({ ...historyItem, rootTask, parentTask })
					}
				} catch (error) {
					this.log(
						`[onTaskAborted] Failed to rehydrate after streaming failure: ${
							error instanceof Error ? error.message : String(error)
						}`,
					)
				}
			}
			const onTaskFocused = () => this.emit(AiCodeOrchestratorEventName.TaskFocused, instance.taskId)
			const onTaskUnfocused = () => this.emit(AiCodeOrchestratorEventName.TaskUnfocused, instance.taskId)
			const onTaskActive = (taskId: string) => this.emit(AiCodeOrchestratorEventName.TaskActive, taskId)
			const onTaskInteractive = (taskId: string) => this.emit(AiCodeOrchestratorEventName.TaskInteractive, taskId)
			const onTaskResumable = (taskId: string) => this.emit(AiCodeOrchestratorEventName.TaskResumable, taskId)
			const onTaskIdle = (taskId: string) => this.emit(AiCodeOrchestratorEventName.TaskIdle, taskId)
			const onTaskPaused = (taskId: string) => this.emit(AiCodeOrchestratorEventName.TaskPaused, taskId)
			const onTaskUnpaused = (taskId: string) => this.emit(AiCodeOrchestratorEventName.TaskUnpaused, taskId)
			const onTaskSpawned = (taskId: string) => this.emit(AiCodeOrchestratorEventName.TaskSpawned, taskId)
			const onTaskUserMessage = (taskId: string) => this.emit(AiCodeOrchestratorEventName.TaskUserMessage, taskId)
			const onTaskTokenUsageUpdated = (taskId: string, tokenUsage: TokenUsage, toolUsage: ToolUsage) =>
				this.emit(AiCodeOrchestratorEventName.TaskTokenUsageUpdated, taskId, tokenUsage, toolUsage)

			// Attach the listeners.
			instance.on(AiCodeOrchestratorEventName.TaskStarted, onTaskStarted)
			instance.on(AiCodeOrchestratorEventName.TaskCompleted, onTaskCompleted)
			instance.on(AiCodeOrchestratorEventName.TaskAborted, onTaskAborted)
			instance.on(AiCodeOrchestratorEventName.TaskFocused, onTaskFocused)
			instance.on(AiCodeOrchestratorEventName.TaskUnfocused, onTaskUnfocused)
			instance.on(AiCodeOrchestratorEventName.TaskActive, onTaskActive)
			instance.on(AiCodeOrchestratorEventName.TaskInteractive, onTaskInteractive)
			instance.on(AiCodeOrchestratorEventName.TaskResumable, onTaskResumable)
			instance.on(AiCodeOrchestratorEventName.TaskIdle, onTaskIdle)
			instance.on(AiCodeOrchestratorEventName.TaskPaused, onTaskPaused)
			instance.on(AiCodeOrchestratorEventName.TaskUnpaused, onTaskUnpaused)
			instance.on(AiCodeOrchestratorEventName.TaskSpawned, onTaskSpawned)
			instance.on(AiCodeOrchestratorEventName.TaskUserMessage, onTaskUserMessage)
			instance.on(AiCodeOrchestratorEventName.TaskTokenUsageUpdated, onTaskTokenUsageUpdated)

			// Store the cleanup functions for later removal.
			this.taskEventListeners.set(instance, [
				() => instance.off(AiCodeOrchestratorEventName.TaskStarted, onTaskStarted),
				() => instance.off(AiCodeOrchestratorEventName.TaskCompleted, onTaskCompleted),
				() => instance.off(AiCodeOrchestratorEventName.TaskAborted, onTaskAborted),
				() => instance.off(AiCodeOrchestratorEventName.TaskFocused, onTaskFocused),
				() => instance.off(AiCodeOrchestratorEventName.TaskUnfocused, onTaskUnfocused),
				() => instance.off(AiCodeOrchestratorEventName.TaskActive, onTaskActive),
				() => instance.off(AiCodeOrchestratorEventName.TaskInteractive, onTaskInteractive),
				() => instance.off(AiCodeOrchestratorEventName.TaskResumable, onTaskResumable),
				() => instance.off(AiCodeOrchestratorEventName.TaskIdle, onTaskIdle),
				() => instance.off(AiCodeOrchestratorEventName.TaskUserMessage, onTaskUserMessage),
				() => instance.off(AiCodeOrchestratorEventName.TaskPaused, onTaskPaused),
				() => instance.off(AiCodeOrchestratorEventName.TaskUnpaused, onTaskUnpaused),
				() => instance.off(AiCodeOrchestratorEventName.TaskSpawned, onTaskSpawned),
				() => instance.off(AiCodeOrchestratorEventName.TaskTokenUsageUpdated, onTaskTokenUsageUpdated),
			])
		}
	}

	/**
	 * Initialize the TaskHistoryStore and migrate from globalState if needed.
	 */
	private async initializeTaskHistoryStore(): Promise<void> {
		try {
			await this.taskHistoryStore.initialize()

			// Migration: backfill per-task files from globalState on first run
			const migrationKey = "taskHistoryMigratedToFiles"
			const alreadyMigrated = this.context.globalState.get<boolean>(migrationKey)

			if (!alreadyMigrated) {
				const legacyHistory = this.context.globalState.get<HistoryItem[]>("taskHistory") ?? []

				if (legacyHistory.length > 0) {
					this.log(`[initializeTaskHistoryStore] Migrating ${legacyHistory.length} entries from globalState`)
					await this.taskHistoryStore.migrateFromGlobalState(legacyHistory)
				}

				await this.context.globalState.update(migrationKey, true)
				this.log("[initializeTaskHistoryStore] Migration complete")
			}

			this.taskHistoryStoreInitialized = true
		} catch (error) {
			this.log(`[initializeTaskHistoryStore] Error: ${error instanceof Error ? error.message : String(error)}`)
		}
	}

	/**
	 * Override EventEmitter's on method to match TaskProviderLike interface
	 */
	override on<K extends keyof TaskProviderEvents>(
		event: K,
		listener: (...args: TaskProviderEvents[K]) => void | Promise<void>,
	): this {
		return super.on(event, listener as any)
	}

	/**
	 * Override EventEmitter's off method to match TaskProviderLike interface
	 */
	override off<K extends keyof TaskProviderEvents>(
		event: K,
		listener: (...args: TaskProviderEvents[K]) => void | Promise<void>,
	): this {
		return super.off(event, listener as any)
	}

	// Adds a new Task instance to clineStack, marking the start of a new task.
	// The instance is pushed to the top of the stack (LIFO order).
	// When the task is completed, the top instance is removed, reactivating the
	// previous task.
	async addClineToStack(task: Task) {
		// Add this cline instance into the stack that represents the order of
		// all the called tasks.
		this.clineStack.push(task)
		task.emit(AiCodeOrchestratorEventName.TaskFocused)

		// Perform special setup provider specific tasks.
		await this.performPreparationTasks(task)

		// Ensure getState() resolves correctly.
		const state = await this.getState()

		if (!state || typeof state.mode !== "string") {
			throw new Error(t("common:errors.retrieve_current_mode"))
		}
	}

	async performPreparationTasks(cline: Task) {
		// LMStudio: We need to force model loading in order to read its context
		// size; we do it now since we're starting a task with that model selected.
		if (cline.apiConfiguration && cline.apiConfiguration.apiProvider === "lmstudio") {
			try {
				if (!hasLoadedFullDetails(cline.apiConfiguration.lmStudioModelId!)) {
					await forceFullModelDetailsLoad(
						cline.apiConfiguration.lmStudioBaseUrl ?? "http://localhost:1234",
						cline.apiConfiguration.lmStudioModelId!,
					)
				}
			} catch (error) {
				this.log(`Failed to load full model details for LM Studio: ${error}`)
				vscode.window.showErrorMessage(error.message)
			}
		}
	}

	// Removes and destroys the top Cline instance (the current finished task),
	// activating the previous one (resuming the parent task).
	async removeClineFromStack(options?: { skipDelegationRepair?: boolean }) {
		if (this.clineStack.length === 0) {
			return
		}

		// Pop the top Cline instance from the stack.
		let task = this.clineStack.pop()

		if (task) {
			// Capture delegation metadata before abort/dispose, since abortTask(true)
			// is async and the task reference is cleared afterwards.
			const childTaskId = task.taskId
			const parentTaskId = task.parentTaskId

			task.emit(AiCodeOrchestratorEventName.TaskUnfocused)

			try {
				// Abort the running task and set isAbandoned to true so
				// all running promises will exit as well.
				await task.abortTask(true)
			} catch (e) {
				this.log(
					`[ClineProvider#removeClineFromStack] abortTask() failed ${task.taskId}.${task.instanceId}: ${e.message}`,
				)
			}

			// Remove event listeners before clearing the reference.
			const cleanupFunctions = this.taskEventListeners.get(task)

			if (cleanupFunctions) {
				cleanupFunctions.forEach((cleanup) => cleanup())
				this.taskEventListeners.delete(task)
			}

			// Make sure no reference kept, once promises end it will be
			// garbage collected.
			task = undefined

			// Delegation-aware parent metadata repair:
			// If the popped task was a delegated child, repair the parent's metadata
			// so it transitions from "delegated" back to "active" and becomes resumable
			// from the task history list.
			// Skip when called from delegateParentAndOpenChild() during nested delegation
			// transitions (A→B→C), where the caller intentionally replaces the active
			// child and will update the parent to point at the new child.
			if (parentTaskId && childTaskId && !options?.skipDelegationRepair) {
				try {
					const { historyItem: parentHistory } = await this.getTaskWithId(parentTaskId)

					if (parentHistory.status === "delegated" && parentHistory.awaitingChildId === childTaskId) {
						await this.updateTaskHistory({
							...parentHistory,
							status: "active",
							awaitingChildId: undefined,
						})
						this.log(
							`[ClineProvider#removeClineFromStack] Repaired parent ${parentTaskId} metadata: delegated → active (child ${childTaskId} removed)`,
						)
					}
				} catch (err) {
					// Non-fatal: log but do not block the pop operation.
					this.log(
						`[ClineProvider#removeClineFromStack] Failed to repair parent metadata for ${parentTaskId} (non-fatal): ${
							err instanceof Error ? err.message : String(err)
						}`,
					)
				}
			}
		}
	}

	getTaskStackSize(): number {
		return this.clineStack.length
	}

	public getCurrentTaskStack(): string[] {
		return this.clineStack.map((cline) => cline.taskId)
	}

	// Pending Edit Operations Management

	/**
	 * Sets a pending edit operation with automatic timeout cleanup
	 */
	public setPendingEditOperation(
		operationId: string,
		editData: {
			messageTs: number
			editedContent: string
			images?: string[]
			messageIndex: number
			apiConversationHistoryIndex: number
		},
	): void {
		// Clear any existing operation with the same ID
		this.clearPendingEditOperation(operationId)

		// Create timeout for automatic cleanup
		const timeoutId = setTimeout(() => {
			this.clearPendingEditOperation(operationId)
			this.log(`[setPendingEditOperation] Automatically cleared stale pending operation: ${operationId}`)
		}, ClineProvider.PENDING_OPERATION_TIMEOUT_MS)

		// Store the operation
		this.pendingOperations.set(operationId, {
			...editData,
			timeoutId,
			createdAt: Date.now(),
		})

		this.log(`[setPendingEditOperation] Set pending operation: ${operationId}`)
	}

	/**
	 * Gets a pending edit operation by ID
	 */
	private getPendingEditOperation(operationId: string): PendingEditOperation | undefined {
		return this.pendingOperations.get(operationId)
	}

	/**
	 * Clears a specific pending edit operation
	 */
	private clearPendingEditOperation(operationId: string): boolean {
		const operation = this.pendingOperations.get(operationId)
		if (operation) {
			clearTimeout(operation.timeoutId)
			this.pendingOperations.delete(operationId)
			this.log(`[clearPendingEditOperation] Cleared pending operation: ${operationId}`)
			return true
		}
		return false
	}

	/**
	 * Clears all pending edit operations
	 */
	private clearAllPendingEditOperations(): void {
		for (const [operationId, operation] of this.pendingOperations) {
			clearTimeout(operation.timeoutId)
		}
		this.pendingOperations.clear()
		this.log(`[clearAllPendingEditOperations] Cleared all pending operations`)
	}

	/*
	VSCode extensions use the disposable pattern to clean up resources when the sidebar/editor tab is closed by the user or system. This applies to event listening, commands, interacting with the UI, etc.
	- https://vscode-docs.readthedocs.io/en/stable/extensions/patterns-and-principles/
	- https://github.com/microsoft/vscode-extension-samples/blob/main/webview-sample/src/extension.ts
	*/
	private clearWebviewResources() {
		while (this.webviewDisposables.length) {
			const x = this.webviewDisposables.pop()
			if (x) {
				x.dispose()
			}
		}
	}

	async dispose() {
		if (this._disposed) {
			return
		}

		this._disposed = true
		this.log("Disposing ClineProvider...")

		// Clear all tasks from the stack.
		while (this.clineStack.length > 0) {
			await this.removeClineFromStack()
		}

		this.log("Cleared all tasks")

		// Clear all pending edit operations to prevent memory leaks
		this.clearAllPendingEditOperations()
		this.log("Cleared pending operations")

		if (this.view && "dispose" in this.view) {
			this.view.dispose()
			this.log("Disposed webview")
		}

		this.clearWebviewResources()

		while (this.disposables.length) {
			const x = this.disposables.pop()

			if (x) {
				x.dispose()
			}
		}

		this._workspaceTracker?.dispose()
		this._workspaceTracker = undefined
		await this.mcpHub?.unregisterClient()
		this.mcpHub = undefined
		await this.skillsManager?.dispose()
		this.skillsManager = undefined
		this.customModesManager?.dispose()
		this.taskHistoryStore.clearExternalChangeListener()
		this.taskHistoryStore.dispose()
		this.flushGlobalStateWriteThrough()
		this.log("Disposed all disposables")
		ClineProvider.activeInstances.delete(this)

		// Clean up any event listeners attached to this provider
		this.removeAllListeners()

		McpServerManager.unregisterProvider(this)
	}

	public static getVisibleInstance(): ClineProvider | undefined {
		return findLast(Array.from(this.activeInstances), (instance) => instance.view?.visible === true)
	}

	public static async getInstance(): Promise<ClineProvider | undefined> {
		let visibleProvider = ClineProvider.getVisibleInstance()

		// If no visible provider, try to show the sidebar view
		if (!visibleProvider) {
			await vscode.commands.executeCommand(`${Package.name}.SidebarProvider.focus`)
			// Wait briefly for the view to become visible
			await delay(100)
			visibleProvider = ClineProvider.getVisibleInstance()
		}

		// If still no visible provider, return
		if (!visibleProvider) {
			return
		}

		return visibleProvider
	}

	public static async isActiveTask(): Promise<boolean> {
		const visibleProvider = await ClineProvider.getInstance()

		if (!visibleProvider) {
			return false
		}

		// Check if there is a cline instance in the stack (if this provider has an active task)
		if (visibleProvider.getCurrentTask()) {
			return true
		}

		return false
	}

	public static async handleCodeAction(
		command: CodeActionId,
		promptType: CodeActionName,
		params: Record<string, string | any[]>,
	): Promise<void> {
		const visibleProvider = await ClineProvider.getInstance()

		if (!visibleProvider) {
			return
		}

		const { customSupportPrompts } = await visibleProvider.getState()

		// TODO: Improve type safety for promptType.
		const prompt = supportPrompt.create(promptType, params, customSupportPrompts)

		if (command === "addToContext") {
			await visibleProvider.postMessageToWebview({
				type: "invoke",
				invoke: "setChatBoxMessage",
				text: `${prompt}\n\n`,
			})
			await visibleProvider.postMessageToWebview({ type: "action", action: "focusInput" })
			return
		}

		await visibleProvider.createTask(prompt)
	}

	public static async handleTerminalAction(
		command: TerminalActionId,
		promptType: TerminalActionPromptType,
		params: Record<string, string | any[]>,
	): Promise<void> {
		const visibleProvider = await ClineProvider.getInstance()

		if (!visibleProvider) {
			return
		}

		const { customSupportPrompts } = await visibleProvider.getState()
		const prompt = supportPrompt.create(promptType, params, customSupportPrompts)

		if (command === "terminalAddToContext") {
			await visibleProvider.postMessageToWebview({
				type: "invoke",
				invoke: "setChatBoxMessage",
				text: `${prompt}\n\n`,
			})
			await visibleProvider.postMessageToWebview({ type: "action", action: "focusInput" })
			return
		}

		try {
			await visibleProvider.createTask(prompt)
		} catch (error) {
			if (error instanceof OrganizationAllowListViolationError) {
				// Errors from terminal commands seem to get swallowed / ignored.
				vscode.window.showErrorMessage(error.message)
			}

			throw error
		}
	}

	async resolveWebviewView(webviewView: vscode.WebviewView | vscode.WebviewPanel) {
		this.view = webviewView
		const inTabMode = "onDidChangeViewState" in webviewView

		if (inTabMode) {
			setPanel(webviewView, "tab")
		} else if ("onDidChangeVisibility" in webviewView) {
			setPanel(webviewView, "sidebar")
		}

		// Initialize out-of-scope variables that need to receive persistent
		// global state values.
		this.getState().then(
			({
				terminalShellIntegrationTimeout = Terminal.defaultShellIntegrationTimeout,
				terminalShellIntegrationDisabled = false,
				terminalCommandDelay = 0,
				terminalZshClearEolMark = true,
				terminalZshOhMy = false,
				terminalZshP10k = false,
				terminalPowershellCounter = false,
				terminalZdotdir = false,
				ttsEnabled,
				ttsSpeed,
			}) => {
				Terminal.setShellIntegrationTimeout(terminalShellIntegrationTimeout)
				Terminal.setShellIntegrationDisabled(terminalShellIntegrationDisabled)
				Terminal.setCommandDelay(terminalCommandDelay)
				Terminal.setTerminalZshClearEolMark(terminalZshClearEolMark)
				Terminal.setTerminalZshOhMy(terminalZshOhMy)
				Terminal.setTerminalZshP10k(terminalZshP10k)
				Terminal.setPowershellCounter(terminalPowershellCounter)
				Terminal.setTerminalZdotdir(terminalZdotdir)
				setTtsEnabled(ttsEnabled ?? false)
				setTtsSpeed(ttsSpeed ?? 1)
			},
		)

		// Set up webview options with proper resource roots
		const resourceRoots = [this.contextProxy.extensionUri]

		// Add workspace folders to allow access to workspace files
		if (vscode.workspace.workspaceFolders) {
			resourceRoots.push(...vscode.workspace.workspaceFolders.map((folder) => folder.uri))
		}

		webviewView.webview.options = {
			enableScripts: true,
			localResourceRoots: resourceRoots,
		}

		webviewView.webview.html =
			this.contextProxy.extensionMode === vscode.ExtensionMode.Development && process.env.AICO_E2E !== "1"
				? await this.getHMRHtmlContent(webviewView.webview)
				: await this.getHtmlContent(webviewView.webview)

		// Sets up an event listener to listen for messages passed from the webview view context
		// and executes code based on the message that is received.
		this.setWebviewMessageListener(webviewView.webview)

		// Initialize code index status subscription for the current workspace.
		this.updateCodeIndexStatusSubscription()

		// Listen for active editor changes to update code index status for the
		// current workspace.
		const activeEditorSubscription = vscode.window.onDidChangeActiveTextEditor(() => {
			// Update subscription when workspace might have changed.
			this.updateCodeIndexStatusSubscription()
		})
		this.webviewDisposables.push(activeEditorSubscription)

		// Listen for when the panel becomes visible.
		// https://github.com/microsoft/vscode-discussions/discussions/840
		if ("onDidChangeViewState" in webviewView) {
			// WebviewView and WebviewPanel have all the same properties except
			// for this visibility listener panel.
			const viewStateDisposable = webviewView.onDidChangeViewState(() => {
				if (this.view?.visible) {
					this.postMessageToWebview({ type: "action", action: "didBecomeVisible" })
				}
			})

			this.webviewDisposables.push(viewStateDisposable)
		} else if ("onDidChangeVisibility" in webviewView) {
			// sidebar
			const visibilityDisposable = webviewView.onDidChangeVisibility(() => {
				if (this.view?.visible) {
					this.postMessageToWebview({ type: "action", action: "didBecomeVisible" })
				}
			})

			this.webviewDisposables.push(visibilityDisposable)
		}

		// Listen for when the view is disposed
		// This happens when the user closes the view or when the view is closed programmatically
		webviewView.onDidDispose(
			async () => {
				if (inTabMode) {
					this.log("Disposing ClineProvider instance for tab view")
					await this.dispose()
				} else {
					this.log("Clearing webview resources for sidebar view")
					this.clearWebviewResources()
					// Reset current workspace manager reference when view is disposed
					this.codeIndexManager = undefined
				}
			},
			null,
			this.disposables,
		)

		// Listen for when color changes
		const configDisposable = vscode.workspace.onDidChangeConfiguration(async (e) => {
			if (e && e.affectsConfiguration("workbench.colorTheme")) {
				// Sends latest theme name to webview
				await this.postMessageToWebview({ type: "theme", text: JSON.stringify(await getTheme()) })
			}
		})
		this.webviewDisposables.push(configDisposable)

		// If the extension is starting a new session, clear previous task state.
		// But don't clear if there's already an active task (e.g., resumed via IPC/bridge).
		const currentTask = this.getCurrentTask()
		if (!currentTask || currentTask.abandoned || currentTask.abort) {
			await this.removeClineFromStack()
		}
	}

	public async createTaskWithHistoryItem(
		historyItem: HistoryItem & { rootTask?: Task; parentTask?: Task },
		options?: { startTask?: boolean; strictProfileRestore?: boolean },
	) {
		const isCliRuntime = process.env.AICO_CLI_RUNTIME === "1"
		// CLI injects runtime provider settings from command flags/env at startup.
		// Restoring provider profiles from task history can overwrite those
		// runtime settings with stale/incomplete persisted profiles.
		const skipProfileRestoreFromHistory = isCliRuntime

		let restoredApiConfiguration: ProviderSettings | undefined

		// Check if we're rehydrating the current task to avoid flicker
		const currentTask = this.getCurrentTask()
		const isRehydratingCurrentTask = currentTask && currentTask.taskId === historyItem.id

		if (!isRehydratingCurrentTask) {
			await this.removeClineFromStack()
		}

		// If the history item has a saved mode, restore it and its associated API configuration.
		if (historyItem.mode) {
			// Validate that the mode still exists
			const customModes = await this.customModesManager.getCustomModes()
			const modeExists = getModeBySlug(historyItem.mode, customModes) !== undefined

			if (!modeExists) {
				// Mode no longer exists, fall back to default mode.
				this.log(
					`Mode '${historyItem.mode}' from history no longer exists. Falling back to default mode '${defaultModeSlug}'.`,
				)
				historyItem.mode = defaultModeSlug
			}

			await this.updateGlobalState("mode", historyItem.mode)

			// Load the saved API config for the restored mode if it exists.
			// Skip mode-based profile activation if historyItem.apiConfigName exists,
			// since the task's specific provider profile will override it anyway.
			const lockApiConfigAcrossModes = this.context.workspaceState.get("lockApiConfigAcrossModes", false)

			if (!historyItem.apiConfigName && !lockApiConfigAcrossModes && !skipProfileRestoreFromHistory) {
				const savedConfigId = await this.providerSettingsManager.getModeConfigId(historyItem.mode)
				const listApiConfig = await this.providerSettingsManager.listConfig()

				// Update listApiConfigMeta first to ensure UI has latest data.
				await this.updateGlobalState("listApiConfigMeta", listApiConfig)

				// If this mode has a saved config, use it.
				if (savedConfigId) {
					const profile = listApiConfig.find(({ id }) => id === savedConfigId)

					if (profile?.name) {
						try {
							// Check if the profile has actual API configuration (not just an id).
							// In CLI mode, the ProviderSettingsManager may return empty default profiles
							// that only contain 'id' and 'name' fields. Activating such a profile would
							// overwrite the CLI's working API configuration with empty settings.
							const {
								name: _name,
								id: _id,
								...fullProfile
							} = await this.providerSettingsManager.getProfile({
								name: profile.name,
							})
							const hasActualSettings = !!fullProfile.apiProvider

							if (hasActualSettings) {
								restoredApiConfiguration = fullProfile
							} else {
								// The task will continue with the current/default configuration.
							}
						} catch (error) {
							// Log the error but continue with task restoration.
							this.log(
								`Failed to restore API configuration for mode '${historyItem.mode}': ${
									error instanceof Error ? error.message : String(error)
								}. Continuing with default configuration.`,
							)
							// The task will continue with the current/default configuration.
						}
					}
				}
			}
		}

		// If the history item has a saved API config name (provider profile), restore it.
		// This overrides any mode-based config restoration above, because the task's
		// specific provider profile takes precedence over mode defaults.
		if (historyItem.apiConfigName && !skipProfileRestoreFromHistory) {
			const listApiConfig = await this.providerSettingsManager.listConfig()
			// Keep global state/UI in sync with latest profiles for parity with mode restoration above.
			await this.updateGlobalState("listApiConfigMeta", listApiConfig)
			const profile = listApiConfig.find(({ name }) => name === historyItem.apiConfigName)

			if (profile?.name) {
				try {
					const {
						name: _name,
						id: _id,
						...taskProfile
					} = await this.providerSettingsManager.getProfile({
						name: profile.name,
					})
					restoredApiConfiguration = taskProfile
				} catch (error) {
					const message = `Failed to restore API configuration '${historyItem.apiConfigName}': ${
						error instanceof Error ? error.message : String(error)
					}`
					if (options?.strictProfileRestore) throw new Error(message)
					this.log(`${message}. Continuing with current configuration.`)
				}
			} else {
				const message = `Provider profile '${historyItem.apiConfigName}' from history no longer exists`
				if (options?.strictProfileRestore) throw new Error(message)
				this.log(`${message}. Using current configuration.`)
			}
		} else if (historyItem.apiConfigName && skipProfileRestoreFromHistory) {
			this.log(
				`Skipping restore of provider profile '${historyItem.apiConfigName}' for task ${historyItem.id} in CLI runtime.`,
			)
		}

		const state = await this.getState()
		const { apiConfiguration, enableCheckpoints, checkpointTimeout, experiments } = state
		const { effectiveApiConfiguration: resolvedApiConfiguration, isRoleSpecificConfig } =
			await this.resolveEffectiveApiConfiguration({
				mode: historyItem.mode,
				baseApiConfiguration: restoredApiConfiguration ?? apiConfiguration,
				state,
			})
		const effectiveApiConfiguration = { ...resolvedApiConfiguration }
		if (historyItem.modelId && effectiveApiConfiguration.apiProvider) {
			const modelKey =
				effectiveApiConfiguration.apiProvider === "openai"
					? "openAiModelId"
					: modelIdKeysByProvider[
							effectiveApiConfiguration.apiProvider as keyof typeof modelIdKeysByProvider
						] || "apiModelId"
			for (const key of modelIdKeys) delete effectiveApiConfiguration[key]
			effectiveApiConfiguration[modelKey] = historyItem.modelId
		}

		// Restore terminal cards from the existing snapshot once per history open.
		// Never represent a persisted running node as a live worker after reload.
		this.archivedWorkers = undefined
		const orchestrationRoot =
			!historyItem.parentTaskId &&
			!historyItem.parentTask &&
			historyItem.mode ===
				((await this.contextProxy.getValue("orchestrationSettings"))?.orchestratorModeSlug ?? "orchestrator")
		if (orchestrationRoot) {
			try {
				await this.restorePlannerHistory(historyItem.id)
				const snapshot = new GlobalStateOrchestrationPersistence(this.context.globalState).latestForRoot(
					historyItem.id,
				)
				if (
					snapshot?.run.rootTaskId === historyItem.id &&
					["completed", "failed", "canceled"].includes(snapshot.run.status)
				) {
					this.archivedWorkers = describeWorkers(snapshot)
					if (snapshot.run.toolCallId) {
						for (const batch of new GlobalStateOrchestrationPersistence(this.context.globalState)
							.batchesForRoot(historyItem.id)
							.reverse()) {
							if (batch.run.runId !== snapshot.run.runId)
								this.archivedWorkers.nodes.push(
									...describeWorkers(batch).nodes.map((node) => ({
										...node,
										previous: true,
										id: batch.run.runId + ":" + node.id,
									})),
								)
						}
					}
				}
			} catch (error) {
				this.log("[Orchestration] Cannot restore subtask details: " + String(error))
			}
		}

		const task = new Task({
			provider: this,
			apiConfiguration: effectiveApiConfiguration,
			isRoleSpecificConfig,
			enableCheckpoints,
			checkpointTimeout,
			consecutiveMistakeLimit: apiConfiguration.consecutiveMistakeLimit,
			historyItem,
			orchestrationRoot,
			experiments,
			rootTask: historyItem.rootTask,
			parentTask: historyItem.parentTask,
			taskNumber: historyItem.number,
			workspacePath: historyItem.workspace,
			onCreated: this.taskCreationCallback,
			startTask: options?.startTask ?? true,
			// Preserve the status from the history item to avoid overwriting it when the task saves messages
			initialStatus: historyItem.status,
		})

		if (isRehydratingCurrentTask) {
			// Replace the current task in-place to avoid UI flicker
			const stackIndex = this.clineStack.length - 1

			// Properly dispose of the old task to ensure garbage collection
			const oldTask = this.clineStack[stackIndex]

			// Abort the old task to stop running processes and mark as abandoned
			try {
				await oldTask.abortTask(true)
			} catch (e) {
				this.log(
					`[createTaskWithHistoryItem] abortTask() failed for old task ${oldTask.taskId}.${oldTask.instanceId}: ${e.message}`,
				)
			}

			// Remove event listeners from the old task
			const cleanupFunctions = this.taskEventListeners.get(oldTask)
			if (cleanupFunctions) {
				cleanupFunctions.forEach((cleanup) => cleanup())
				this.taskEventListeners.delete(oldTask)
			}

			// Replace the task in the stack
			this.clineStack[stackIndex] = task
			task.emit(AiCodeOrchestratorEventName.TaskFocused)

			// Perform preparation tasks and set up event listeners
			await this.performPreparationTasks(task)

			this.log(
				`[createTaskWithHistoryItem] rehydrated task ${task.taskId}.${task.instanceId} in-place (flicker-free)`,
			)
		} else {
			await this.addClineToStack(task)

			this.log(
				`[createTaskWithHistoryItem] ${task.parentTask ? "child" : "parent"} task ${task.taskId}.${task.instanceId} instantiated`,
			)
		}

		// Check if there's a pending edit after checkpoint restoration
		const operationId = `task-${task.taskId}`
		const pendingEdit = this.getPendingEditOperation(operationId)
		if (pendingEdit) {
			this.clearPendingEditOperation(operationId) // Clear the pending edit

			this.log(`[createTaskWithHistoryItem] Processing pending edit after checkpoint restoration`)

			// Process the pending edit after a short delay to ensure the task is fully initialized
			setTimeout(async () => {
				try {
					// Find the message index in the restored state
					const { messageIndex, apiConversationHistoryIndex } = (() => {
						const messageIndex = task.clineMessages.findIndex((msg) => msg.ts === pendingEdit.messageTs)
						const apiConversationHistoryIndex = task.apiConversationHistory.findIndex(
							(msg) => msg.ts === pendingEdit.messageTs,
						)
						return { messageIndex, apiConversationHistoryIndex }
					})()

					if (messageIndex !== -1) {
						// Remove the target message and all subsequent messages
						await task.overwriteClineMessages(task.clineMessages.slice(0, messageIndex))

						if (apiConversationHistoryIndex !== -1) {
							await task.overwriteApiConversationHistory(
								task.apiConversationHistory.slice(0, apiConversationHistoryIndex),
							)
						}

						// Process the edited message
						await task.handleWebviewAskResponse(
							"messageResponse",
							pendingEdit.editedContent,
							pendingEdit.images,
						)
					}
				} catch (error) {
					this.log(`[createTaskWithHistoryItem] Error processing pending edit: ${error}`)
				}
			}, 100) // Small delay to ensure task is fully ready
		}

		return task
	}

	// Older planner-only roots wrote the chat but never opened an API conversation.
	// Restore only missing files, before Task starts reading history. Leave corrupt
	// files and legacy claude_messages.json to the existing persistence layer.
	private async restorePlannerHistory(taskId: string) {
		const globalStoragePath = this.contextProxy.globalStorageUri.fsPath
		const { getTaskDirectoryPath } = await import("../../utils/storage")
		const dir = await getTaskDirectoryPath(globalStoragePath, taskId)
		const files = await fs.readdir(dir)
		if (files.includes(GlobalFileNames.apiConversationHistory) || files.includes("claude_messages.json")) return
		const messages = await readTaskMessages({ taskId, globalStoragePath })
		const first = messages[0]
		if (first?.say !== "text" || !first.text || messages.some((m) => m.say === "api_req_started")) return
		const history: ApiMessage[] = [{ role: "user", content: redactPlannerContext(first.text), ts: first.ts }]
		const result = findLast(messages.slice(1), (m) => m.say === "completion_result" || m.say === "text")
		if (result?.text) history.push({ role: "assistant", content: result.text, ts: result.ts })
		await saveApiMessages({ taskId, globalStoragePath, messages: history })
	}

	// New goals, replies and history resumes share dispatch and approval handling.
	private readonly planningRoots = new WeakSet<Task>()
	private readonly cancelRunOnAbort = new WeakMap<Task, () => void>()

	private untrackOrchestration(root: Task) {
		const previous = this.cancelRunOnAbort.get(root)
		if (previous) root.off(AiCodeOrchestratorEventName.TaskAborted, previous)
		this.cancelRunOnAbort.delete(root)
	}

	private trackOrchestration(root: Task, service: OrchestrationService, runId: string) {
		this.untrackOrchestration(root)
		const cancel = () => {
			void service.cancel(runId, root.taskId).catch((error) => this.log(String(error)))
		}
		this.cancelRunOnAbort.set(root, cancel)
		root.once(AiCodeOrchestratorEventName.TaskAborted, cancel)
	}

	// Only recover the selected parent. Scanning every unfinished run at startup
	// can dispatch old work in another workspace before the user presses Resume.
	private replacingRunId?: string

	private async restoreWorkerRun(root: Task, reply: { text?: string; images?: string[] }) {
		const latest = new GlobalStateOrchestrationPersistence(this.context.globalState).latestForRoot(root.taskId)
		if (!latest || ["completed", "failed", "canceled"].includes(latest.run.status)) return false
		const service = await this.getOrchestrationService()
		const snapshot = await service.getSnapshot(latest.run.runId)
		if (root.abort || root !== this.getCurrentTask()) return true
		const { runId, activeNodeIds, status } = snapshot.run
		const live = activeNodeIds.some((id) => service.getWorkerHandle(runId, id))
		if (!live && !snapshot.pendingApproval) {
			if (
				!reply.text?.trim() &&
				!reply.images?.length &&
				!activeNodeIds.length &&
				snapshot.nodes.some((node) => node.status === "failed")
			) {
				this.trackOrchestration(root, service, runId)
				try {
					if (status === "paused") await service.resume(runId)
					if (!root.abort && root === this.getCurrentTask())
						await service.retryFailedWorkers(runId, root.taskId)
				} catch (error) {
					if (!root.abort && root === this.getCurrentTask()) {
						this.untrackOrchestration(root)
						await root.finishOrchestration("error", error instanceof Error ? error.message : String(error))
					}
				}
				return true
			}
			// Worker processes cannot survive an extension host restart. Close the
			// orphan before replanning, without asking for the same reply twice.
			this.replacingRunId = runId
			try {
				await service.cancel(runId, root.taskId, "Interrupted before resume")
			} finally {
				this.replacingRunId = undefined
			}
			return false
		}
		this.trackOrchestration(root, service, runId)
		if (status === "paused") await service.resume(runId)
		this.agentRuntime?.observe(snapshot)
		await this.postStateToWebviewWithoutTaskHistory()
		if (snapshot.pendingApproval === "integration")
			void this.requestPatchApproval(snapshot, new GitIntegrationAdapter(this.cwd)).catch((error) =>
				this.log(String(error)),
			)
		if (reply.text || reply.images?.length)
			await this.postMessageToWebview({
				type: "invoke",
				invoke: "setChatBoxMessage",
				text: reply.text,
				images: reply.images,
			})
		return true
	}

	// One ordinary tool result per invocation. No parent stack switch and no
	// speculative successors. The parent model decides whether another call is needed.
	public async delegateWorkerBatch(root: Task, jobs: import("../../shared/tools").Delegation[], toolCallId?: string) {
		if (!root.orchestrationRoot || root.abort || root !== this.getCurrentTask() || !toolCallId)
			throw new Error("Inactive coordinator or missing tool call id")
		const service = await this.getOrchestrationService()
		const modes = [...DEFAULT_MODES, ...(await this.customModesManager.getCustomModes())].map((m) => m.slug)
		const configured =
			(await this.contextProxy.getValue("orchestrationSettings")) ??
			(await import("@ai-code-orchestrator/types")).DEFAULT_ORCHESTRATION_SETTINGS
		const settings = { ...configured }
		const previous = new GlobalStateOrchestrationPersistence(this.context.globalState).batchesForRoot(root.taskId)
		for (const { run } of previous) {
			if (!["completed", "failed", "canceled"].includes(run.status))
				throw new Error("Previous delegation still active")
			const usage = run.budget.used
			if (settings.maxRunTokens !== undefined)
				settings.maxRunTokens -=
					usage.inputTokens + usage.cachedInputTokens + usage.outputTokens + usage.reasoningTokens
			if (settings.maxRunCost !== undefined) settings.maxRunCost -= usage.cost ?? 0
		}
		if (settings.maxRunCost !== undefined && settings.maxRunCost <= 0)
			throw new Error("Worker cost budget exhausted")
		const runId = "batch:" + root.taskId + ":" + randomUUID()
		const nodes = readyAssignments(jobs, modes, runId, settings)
		if (root.abort || root !== this.getCurrentTask()) throw new Error("Coordinator changed before delegation")
		const goal = jobs.map((j) => j.mode).join(", ")
		this.trackOrchestration(root, service, runId)
		try {
			await service.start({
				runId,
				rootTaskId: root.taskId,
				toolCallId: sanitizeToolUseId(toolCallId),
				goal,
				settings,
				nodes,
			})
			if (root.abort || root !== this.getCurrentTask()) {
				await service.cancel(runId, root.taskId)
				return "Canceled"
			}
			if (!settings.requirePlanApproval) await service.dispatch(runId)
			const snapshot = await service.joinBatch(runId, root.taskId)
			return this.workerToolResult(root, snapshot)
		} catch (error) {
			await service.cancel(runId, root.taskId).catch(() => {})
			throw error
		} finally {
			this.untrackOrchestration(root)
		}
	}

	private async workerToolResult(root: Task, snapshot: import("../orchestration/types").OrchestrationSnapshot) {
		const report = batchReport(snapshot)
		if (
			snapshot.run.status === "canceled" &&
			snapshot.run.error?.code === "canceled" &&
			!root.abort &&
			root === this.getCurrentTask()
		) {
			// Stop all must not immediately provoke another model request.
			const reply = await root.ask("resume_task")
			if (reply.response === "messageResponse" && reply.text) {
				await root.say("user_feedback", reply.text, reply.images)
				return report + "\nUser clarification: " + reply.text
			}
		}
		return report
	}

	public async recoverDelegation(root: Task, toolCallId: string) {
		const latest = new GlobalStateOrchestrationPersistence(this.context.globalState).latestForRoot(root.taskId)
		if (!latest || latest.run.toolCallId !== toolCallId) return undefined
		if (["completed", "failed", "canceled"].includes(latest.run.status)) return batchReport(latest)
		const service = await this.getOrchestrationService()
		const snapshot = await service.getSnapshot(latest.run.runId)
		if (root.abort || root !== this.getCurrentTask()) return undefined
		const { runId, activeNodeIds } = snapshot.run
		if (activeNodeIds.some((id) => !service.getWorkerHandle(runId, id))) {
			await service.cancel(runId, root.taskId, "Interrupted before resume")
			return batchReport(snapshot)
		}
		this.trackOrchestration(root, service, runId)
		try {
			this.agentRuntime?.observe(snapshot)
			await this.postStateToWebviewWithoutTaskHistory()
			if (snapshot.run.status === "paused") await service.resume(runId)
			if (snapshot.pendingApproval === "integration")
				void this.requestPatchApproval(snapshot, new GitIntegrationAdapter(this.cwd)).catch((error) =>
					this.log(String(error)),
				)
			else if (!snapshot.pendingApproval) await service.dispatch(runId)
			return batchReport(await service.joinBatch(runId, root.taskId))
		} finally {
			this.untrackOrchestration(root)
		}
	}

	public async runOrchestrationTurn(root: Task, continuation?: { text?: string; images?: string[] }) {
		if (root.abort || root !== this.getCurrentTask() || this.planningRoots.has(root)) return
		this.planningRoots.add(root)
		try {
			if (continuation && (await this.restoreWorkerRun(root, continuation))) return
			if (root.abort || root !== this.getCurrentTask()) return
			const first = root.clineMessages[0]?.text ?? root.metadata.task
			const previous = findLast(root.clineMessages, (m) => m.say === "user_feedback" && !!m.text)?.text
			const goal = continuation?.text?.trim() || previous || first || ""
			if (!goal && !continuation?.images?.length && !root.metadata.images?.length)
				throw new Error("Missing orchestration goal")
			// start() is idempotent by run id. Never reuse a finished run for a new turn.
			const id = "run:" + root.taskId + (continuation ? ":" + randomUUID() : "")
			const run = await this.planOrchestration(goal, id, root.taskId, continuation)
			if (!root.abort && root === this.getCurrentTask() && !run.settingsSnapshot.requirePlanApproval)
				await (await this.getOrchestrationService()).dispatch(run.runId)
		} catch (error) {
			if (!root.abort && root === this.getCurrentTask()) {
				await root.finishOrchestration(
					"error",
					"Failed to plan orchestration: " + (error instanceof Error ? error.message : String(error)),
				)
			}
		} finally {
			this.planningRoots.delete(root)
		}
	}

	public async planOrchestration(
		goal: string,
		runId: string,
		rootTaskId: string,
		continuation?: { text?: string; images?: string[] },
	): Promise<import("../orchestration/types").OrchestrationRun> {
		const task = this.getCurrentTask()
		if (!task || task.abort || task.taskId !== rootTaskId) throw new Error("Orchestration root unavailable")
		const settings =
			(await this.contextProxy.getValue("orchestrationSettings")) ??
			(await import("@ai-code-orchestrator/types")).DEFAULT_ORCHESTRATION_SETTINGS
		if ((await this.getMode()) !== (settings?.orchestratorModeSlug ?? "orchestrator"))
			throw new Error("Orchestration is only available in orchestrator mode")
		const context = redactPlannerContext(`${goal}\nWorkspace: ${this.cwd}`)
		// Pass only bounded, visible conversation context, never tool calls or private reasoning.
		const background = continuation
			? redactPlannerContext(
					JSON.stringify({
						originalGoal: task.clineMessages[0]?.text?.slice(0, 2500),
						recent: task.clineMessages
							.slice(1)
							.filter(
								(m) => m.say === "user_feedback" || m.say === "completion_result" || m.say === "text",
							)
							.slice(-4)
							.map((m) => ({ kind: m.say, text: m.text?.slice(0, 1800) })),
					}),
				)
			: ""
		const prompt = `Return ONLY JSON plan: {\"version\":1,\"nodes\":[{\"id\":\"n1\",\"role\":\"worker\",\"mode\":\"code\",\"objective\":\"...\",\"acceptanceCriteria\":[],\"constraints\":[],\"fileScopes\":{\"include\":[],\"exclude\":[]},\"dependencies\":[],\"tokenBudget\":1}]}\n\nDelegation rule: if the goal is review-only (review, audit, inspect, assess, or find regressions without changing code), every review node MUST use role="reviewer" and mode="reviewer". The orchestrator is a coordinator only and MUST NOT perform review itself. A review-only plan without a reviewer node is invalid and must not be executed.\n\nFile scope rules: fileScopes must contain only project source code and configuration files necessary to complete the goal. For independent nodes, specify non-overlapping write paths in fileScopes.write and list shared read paths in include. NEVER include .git or any of its subdirectories, .aico or any of its subdirectories, node_modules, .vscode, or other standard service/tooling directories and files (for example build output, caches, logs, and IDE metadata). These paths are forbidden even if they appear relevant; omit them from include and write. Exclusions such as .git/** are allowed in exclude.\n${background ? "Earlier conversation (context only, do not repeat completed work): " + background + "\n" : ""}Goal: ${context}`
		const customModes = await this.customModesManager.getCustomModes()
		const validate = (raw: string) => {
			const nodes = parseAndValidatePlan(raw, {
				modes: DEFAULT_MODES.map((m) => m.slug),
				roles: [...DEFAULT_MODES.map((m) => m.slug), ...customModes.map((m) => m.slug)],
				reviewOnly: isReviewOnlyGoal(goal),
				logger: (_level, message) => this.log(message),
				allowedScopes: [".", this.cwd],
				maxChildTokens: settings.maxChildTokens,
				maxRunTokens: settings.maxRunTokens,
			})
			validateReviewOnlyPlan(goal, nodes)
			return nodes
		}
		if (task.abort || task !== this.getCurrentTask()) throw new Error("Orchestration root changed during planning")
		const raw = await task.requestOrchestrationPlan(redactPlannerContext(goal), prompt, continuation)
		let nodes: ReturnType<typeof parseAndValidatePlan>
		try {
			nodes = validate(raw)
		} catch (error) {
			if (task.abort || task !== this.getCurrentTask()) throw error
			const reason = redactPlannerContext(error instanceof Error ? error.message : String(error), 1000)
			this.log("[Orchestration planner] Retrying rejected plan: " + reason)
			const retry = await task.streamOrchestrationPlan(
				prompt +
					"\nYour previous plan failed validation. Generate a corrected full JSON plan. Errors: " +
					reason,
				continuation ? continuation.images : task.metadata.images,
			)
			nodes = validate(retry)
		}
		for (const node of nodes) {
			node.inputContract.runId = runId
			node.inputContract.goal = goal
			node.inputContract.parentContextDigest = "planner"
		}
		if (task.abort || task !== this.getCurrentTask()) throw new Error("Orchestration root changed during planning")
		const service = await this.getOrchestrationService()
		if (task !== this.getCurrentTask() || task.abort || task.taskId !== rootTaskId)
			throw new Error("Orchestration root changed during planning")
		const run = await service.start({
			runId,
			rootTaskId,
			goal,
			settings,
			nodes,
			estimatedTokens: nodes.reduce((s, n) => s + n.inputContract.tokenBudget, 0),
		})
		this.trackOrchestration(task, service, runId)
		if (task.abort || task !== this.getCurrentTask()) await service.cancel(runId, rootTaskId)
		return run
	}

	private async resolveAssignedProfile({
		profileName,
		profileId,
		activeProfileName,
		role,
		orchestration = false,
	}: {
		profileName?: string
		profileId?: string
		activeProfileName: string
		role: string
		orchestration?: boolean
	}): Promise<ProviderSettings & { id?: string; name?: string }> {
		try {
			return profileName
				? await this.providerSettingsManager.getProfile({ name: profileName })
				: profileId
					? await this.providerSettingsManager.getProfile({ id: profileId })
					: await this.providerSettingsManager.getProfile({ name: activeProfileName })
		} catch (error) {
			const requestedProfile = profileName ?? profileId
			if (orchestration && requestedProfile) {
				throw new Error(
					`Orchestration profile '${requestedProfile}' for role '${role}' could not be resolved: ${error instanceof Error ? error.message : String(error)}`,
				)
			}
			if (!requestedProfile) throw error
			this.log(
				`Profile '${requestedProfile}' for role '${role}' could not be loaded; falling back to active profile '${activeProfileName}': ${error instanceof Error ? error.message : String(error)}`,
			)
			return await this.providerSettingsManager.getProfile({ name: activeProfileName })
		}
	}

	private async resolveOrchestrationRoute(node: {
		role: string
		mode?: string
		nodeId?: string
	}): Promise<import("@ai-code-orchestrator/types").ModelRoute> {
		const state = await this.getState()
		const availableModes = [...DEFAULT_MODES, ...(await this.customModesManager.getCustomModes())]
		const knownRole = availableModes.some((mode) => mode.slug === node.role)
		const fallbackRole = node.role === "orchestrator" || node.mode === "orchestrator" ? "orchestrator" : "worker"
		if (!knownRole) {
			this.log(
				`Unknown role '${node.role}' not found in available modes, falling back to default '${fallbackRole}'`,
			)
		}
		this.log(
			`[Orchestration route] Resolving role='${node.role}' mode='${node.mode ?? "unset"}' nodeId='${node.nodeId ?? "unset"}' ` +
				`activeProfile='${state.currentApiConfigName ?? "default"}' assignments=${JSON.stringify(Object.keys(state.roleAssignments?.roles ?? {}))}`,
		)
		// The UI persists assignments under the selected mode slug (visualMode), while
		// orchestration plans identify nodes by role. Check both canonical and legacy
		// keys before falling back to the built-in orchestration roles.
		const assignments = state.roleAssignments?.roles
		const assignmentEntries = [
			["node.role", node.role, assignments?.[node.role]],
			["node.nodeId", node.nodeId, assignments?.[node.nodeId ?? ""]],
			["node.mode", node.mode, assignments?.[node.mode ?? ""]],
			[`role.${fallbackRole}`, fallbackRole, assignments?.[fallbackRole]],
		] as const
		const [assignmentKey, assignmentLookupKey, assignment] = assignmentEntries.find(
			([, , value]) => value != null,
		) ?? ["none", undefined, undefined]
		this.log(
			`[Orchestration route] Assignment lookup role='${node.role}' fallback='${fallbackRole}' ` +
				`selected=${assignmentKey}:${assignmentLookupKey ?? "none"} ` +
				`profile='${assignment?.profileName ?? "active"}' model='${assignment?.modelId ?? "primary"}'`,
		)
		const activeProfileName: string = state.currentApiConfigName ?? "default"
		const assignedProfileId = state.modeApiConfigs?.[node.mode ?? node.role]
		const profileRef = assignment?.profileName
		// A role assignment is canonical. modeApiConfigs is only a compatibility fallback.
		const profile = await this.resolveAssignedProfile({
			profileName: profileRef,
			profileId: assignedProfileId,
			activeProfileName,
			role: node.role,
			orchestration: true,
		})
		const profileName = profile.name ?? activeProfileName
		this.log(
			`[Orchestration route] Loaded profile='${profileName}' id='${profile.id ?? "unset"}' ` +
				`provider='${profile.apiProvider ?? "unset"}' primaryModel='${getModelId(profile) ?? "unset"}' ` +
				`roleModelKeys=${JSON.stringify(Object.keys(profile.profileRoleModelSettings?.roleModels ?? {}))}`,
		)
		if (!profileRef && !assignedProfileId) {
			this.log(
				`[Orchestration route] Role '${node.role}' has no assigned profile; using active profile '${activeProfileName}'.`,
			)
		}
		if (assignment?.modelId && assignment.inheritPrimary !== false) {
			this.log(
				`[Orchestration route] Role '${node.role}' has model '${assignment.modelId}' with inheritPrimary=true; using the explicitly configured role model for backwards compatibility.`,
			)
		}
		if (!profile.apiProvider) throw new Error(`Role '${node.role}' has no configured provider profile`)

		const route = (await import("@ai-code-orchestrator/types")).resolveModelRoute({
			profileId: profile.id ?? this.getProviderProfileEntry(profileName)?.id ?? profileName,
			provider: profile.apiProvider,
			primaryModelId: getModelId(profile) ?? "",
			role: node.role,
			// Role assignments are global and take precedence over profile primary models.
			explicitModelId: assignment?.modelId,
			roleModels: profile.profileRoleModelSettings,
		})
		this.log(
			`[Orchestration route] Resolved role='${node.role}' profile='${route.profileId}' ` +
				`provider='${route.provider}' model='${route.modelId}' source='${route.source}'`,
		)
		return route
	}

	private async resolveWorkerProfile(node: OrchestrationNode) {
		const route = node.route
		let selectedProfile: (ProviderSettings & { id?: string; name?: string }) | undefined
		if (!route) throw new Error("Missing worker model route")
		try {
			selectedProfile = await this.providerSettingsManager.getProfile({ id: route.profileId })
			if (!selectedProfile) throw new Error(`Profile '${route.profileId}' was not found by id`)
		} catch (error) {
			// Routes may use the profile name as a stable fallback when no id is persisted.
			this.log(
				`[Orchestration executor] Profile id '${route.profileId}' lookup failed; retrying by name: ${error instanceof Error ? error.message : String(error)}`,
			)
			try {
				selectedProfile = await this.providerSettingsManager.getProfile({
					name: route.profileId,
				})
				if (!selectedProfile) throw new Error(`Profile '${route.profileId}' was not found by name`)
			} catch (nameError) {
				const activeProfileName = (await this.getState()).currentApiConfigName ?? "default"
				this.log(
					`[Orchestration executor] Profile '${route.profileId}' unavailable; using active profile '${activeProfileName}': ${nameError instanceof Error ? nameError.message : String(nameError)}`,
				)
				selectedProfile = await this.providerSettingsManager.getProfile({
					name: activeProfileName,
				})
			}
		}
		if (!selectedProfile?.apiProvider) {
			throw new Error(`Resolved orchestration route '${route.profileId}' has no usable provider profile`)
		}
		const modelKey =
			selectedProfile.apiProvider === "openai"
				? "openAiModelId"
				: modelIdKeysByProvider[selectedProfile.apiProvider as keyof typeof modelIdKeysByProvider] ||
					"apiModelId"
		const configuration = { ...selectedProfile }
		for (const key of modelIdKeys) delete configuration[key]
		const apiConfiguration = { ...configuration, [modelKey]: route.modelId }
		if (!ProfileValidator.isProfileAllowed(apiConfiguration, (await this.getState()).organizationAllowList)) {
			throw new OrganizationAllowListViolationError(t("common:errors.violated_organization_allowlist"))
		}
		return { apiConfiguration, name: selectedProfile.name ?? route.profileId }
	}

	// Only the root owns the chat and its input. Workers have separately scoped controls.
	public getChatTask(): Task | undefined {
		return this.getCurrentTask()
	}

	public getWorkerOverview() {
		const root = this.getCurrentTask()
		return (
			this.agentRuntime?.overview(root) ??
			(this.archivedWorkers && this.archivedWorkers.rootTaskId === root?.taskId ? this.archivedWorkers : null)
		)
	}

	public respondToWorker(message: WebviewMessage) {
		return this.agentRuntime?.respond(message) ?? false
	}

	public async getOrchestrationService(): Promise<OrchestrationService> {
		const settings =
			(await this.contextProxy.getValue("orchestrationSettings")) ??
			(await import("@ai-code-orchestrator/types")).DEFAULT_ORCHESTRATION_SETTINGS
		if ((await this.getMode()) !== (settings?.orchestratorModeSlug ?? "orchestrator")) {
			throw new Error("Orchestration is only available in orchestrator mode")
		}
		if (!this.orchestrationService) {
			const integration = new GitIntegrationAdapter(this.cwd)
			const executor = new AgentRuntime(
				this,
				(node) => this.resolveWorkerProfile(node),
				(event) => this.orchestrationService!.handleChildEvent(event),
			)
			this.agentRuntime = executor
			const reviewer = new ReviewerAdapter(
				async ({ result }) =>
					(result.findings ?? []).map((finding) => ({
						...finding,
						provenance: {
							source: "worker",
							artifactRefs: [],
							conflictRefs: [],
							detectedAt: Date.now(),
						},
					})),
				this.context,
			)
			await reviewer.restoreState(this.context)
			this.orchestrationService = new OrchestrationService(
				new GlobalStateOrchestrationPersistence(this.context.globalState),
				executor,
				async (event) => {
					await this.postMessageToWebview({ type: "orchestrationEvent", payload: event })
					const snapshot = await this.orchestrationService?.getSnapshot(event.runId)
					if (snapshot) await this.postMessageToWebview({ type: "orchestrationSnapshot", payload: snapshot })
					const root = this.getCurrentTask()
					if (root && !root.abort && root.taskId === snapshot?.run.rootTaskId) {
						executor.observe(snapshot)
						if (snapshot.run.toolCallId) {
							// The pending new_task call owns the result and the parent conversation.
							if (
								(event.type === "nodeReport" || event.type === "conflictDetected") &&
								snapshot.pendingApproval === "integration"
							) {
								void this.requestPatchApproval(snapshot, integration).catch((error) =>
									this.log(String(error)),
								)
							}
							return
						}
						if (snapshot.run.status === "canceled") {
							if (event.runId === this.replacingRunId) return
							const summary = snapshot.nodes
								.map((n) => {
									const icon = n.status === "integrated" ? "✓" : n.status === "failed" ? "✗" : "⏹"
									return "- " + icon + " " + n.mode + " · " + n.title
								})
								.join("\n")
							await root.finishOrchestration("text", summary)
						} else if (event.type === "orchestrationCompleted" && snapshot.synthesis) {
							const summary = snapshot.synthesis.nodeSummaries
								.map((n) => n.summary)
								.filter(Boolean)
								.join("\n\n")
							await root.finishOrchestration("completion_result", summary || snapshot.synthesis.summary)
							root.emit(
								AiCodeOrchestratorEventName.TaskCompleted,
								root.taskId,
								root.getTokenUsage(),
								root.toolUsage,
							)
						} else if (snapshot.run.status === "failed") {
							await root.finishOrchestration(
								"error",
								snapshot.run.error?.message || "Orchestration failed",
							)
						} else if (event.type === "orchestrationError" && event.payload.status === "workers_failed") {
							// Closing the chat while waiting for Resume must not cancel the saved batch.
							this.untrackOrchestration(root)
							const summary = snapshot.nodes
								.filter((node) => node.status === "failed")
								.map((node) => node.title + " — " + (node.error?.message ?? "Worker failed"))
								.join("\n")
							await root.finishOrchestration("error", summary)
						} else if (
							event.type === "nodeStatusChanged" &&
							event.payload.status === "failed" &&
							snapshot.run.activeNodeIds.length
						) {
							const failed = snapshot.nodes.find((n) => n.nodeId === event.payload.nodeId)
							if (failed?.error) await root.say("error", failed.title + " — " + failed.error.message)
						}
					}
					if (
						snapshot &&
						(event.type === "nodeReport" || event.type === "conflictDetected") &&
						snapshot.pendingApproval === "integration"
					) {
						void this.requestPatchApproval(snapshot, integration).catch((error) =>
							this.log(`[Orchestration] Approval failed: ${String(error)}`),
						)
					}
				},
				{
					integration,
					review: reviewer,
					synthesis: new OrchestrationSynthesisAdapter(),
					route: { resolve: ({ node }) => this.resolveOrchestrationRoute(node) },
				},
			)
		}
		return this.orchestrationService
	}

	private async requestPatchApproval(
		snapshot: import("../orchestration/types").OrchestrationSnapshot,
		integration: GitIntegrationAdapter,
	) {
		const { runId, rootTaskId, eventSequence } = snapshot.run
		const ready = snapshot.nodes.filter((n) => n.status === "ready_to_integrate")
		const refs = new Set(ready.flatMap((n) => n.artifactRefs))
		const artifacts = (snapshot.artifacts ?? []).filter((a) => refs.has(a.ref))
		const files = artifacts.flatMap((a) => a.changedFiles ?? [])
		const conflict = snapshot.conflicts?.at(-1)
		const message =
			conflict && ready.some((n) => conflict.nodeIds.includes(n.nodeId))
				? conflict.message
				: `Orchestration: ${ready.map((n) => n.title).join(", ")} — ${files.length} file(s). Apply and stage changes?`
		const action = await vscode.window.showInformationMessage(
			message,
			"Approve",
			...(files.length ? ["View patch"] : []),
			"Cancel run",
		)
		const current = this.getCurrentTask()
		if (
			!current ||
			(current.rootTaskId ?? current.taskId) !== rootTaskId ||
			snapshot.run.eventSequence !== eventSequence ||
			snapshot.pendingApproval !== "integration"
		)
			return
		if (action === "View patch") {
			const content = (await Promise.all(artifacts.map((a) => integration.preview(a)))).join("\n")
			await vscode.window.showTextDocument(
				await vscode.workspace.openTextDocument({ content, language: "diff" }),
				{ preview: true },
			)
			if (snapshot.run.eventSequence === eventSequence) await this.requestPatchApproval(snapshot, integration)
		} else if (action === "Approve")
			await this.orchestrationService?.approveIntegration(runId, rootTaskId, eventSequence)
		else if (action === "Cancel run") await this.orchestrationService?.cancel(runId, rootTaskId)
	}

	public async postMessageToWebview(message: ExtensionMessage) {
		if (this._disposed) {
			return
		}

		try {
			await this.view?.webview.postMessage(message)
		} catch (error) {
			this.log(
				`[ClineProvider] Failed to publish webview message (${message.type}): ${
					error instanceof Error ? error.message : String(error)
				}`,
			)
		}
	}

	private async getHMRHtmlContent(webview: vscode.Webview): Promise<string> {
		let localPort = "5173"

		try {
			const fs = require("fs")
			const path = require("path")
			const portFilePath = path.resolve(__dirname, "../../.vite-port")

			if (fs.existsSync(portFilePath)) {
				localPort = fs.readFileSync(portFilePath, "utf8").trim()
				console.log(`[ClineProvider:Vite] Using Vite server port from ${portFilePath}: ${localPort}`)
			} else {
				console.log(
					`[ClineProvider:Vite] Port file not found at ${portFilePath}, using default port: ${localPort}`,
				)
			}
		} catch (err) {
			console.error("[ClineProvider:Vite] Failed to read Vite port file:", err)
		}

		const localServerUrl = `localhost:${localPort}`

		// Check if local dev server is running.
		try {
			await axios.get(`http://${localServerUrl}`)
		} catch (error) {
			vscode.window.showErrorMessage(t("common:errors.hmr_not_running"))
			return this.getHtmlContent(webview)
		}

		const nonce = getNonce()

		// Get the OpenRouter base URL from configuration
		const { apiConfiguration } = await this.getState()
		const openRouterBaseUrl = apiConfiguration.openRouterBaseUrl || "https://openrouter.ai"
		// Extract the domain for CSP
		const openRouterDomain = openRouterBaseUrl.match(/^(https?:\/\/[^\/]+)/)?.[1] || "https://openrouter.ai"

		const stylesUri = getUri(webview, this.contextProxy.extensionUri, [
			"webview-ui",
			"build",
			"assets",
			"index.css",
		])

		const codiconsUri = getUri(webview, this.contextProxy.extensionUri, ["assets", "codicons", "codicon.css"])
		const materialIconsUri = getUri(webview, this.contextProxy.extensionUri, [
			"assets",
			"vscode-material-icons",
			"icons",
		])
		const imagesUri = getUri(webview, this.contextProxy.extensionUri, ["assets", "images"])
		const audioUri = getUri(webview, this.contextProxy.extensionUri, ["webview-ui", "audio"])

		const file = "src/index.tsx"
		const scriptUri = `http://${localServerUrl}/${file}`

		const reactRefresh = /*html*/ `
			<script nonce="${nonce}" type="module">
				import RefreshRuntime from "http://localhost:${localPort}/@react-refresh"
				RefreshRuntime.injectIntoGlobalHook(window)
				window.$RefreshReg$ = () => {}
				window.$RefreshSig$ = () => (type) => type
				window.__vite_plugin_react_preamble_installed__ = true
			</script>
		`

		const csp = [
			"default-src 'none'",
			`font-src ${webview.cspSource} data:`,
			`style-src ${webview.cspSource} 'unsafe-inline' https://* http://${localServerUrl} http://0.0.0.0:${localPort}`,
			`img-src ${webview.cspSource} https://storage.googleapis.com https://img.clerk.com data:`,
			`media-src ${webview.cspSource}`,
			`script-src 'unsafe-eval' ${webview.cspSource} https://* http://${localServerUrl} http://0.0.0.0:${localPort} 'nonce-${nonce}'`,
			`connect-src ${webview.cspSource} ${openRouterDomain} https://* ws://${localServerUrl} ws://0.0.0.0:${localPort} http://${localServerUrl} http://0.0.0.0:${localPort}`,
		]

		return /*html*/ `
			<!DOCTYPE html>
			<html lang="en">
				<head>
					<meta charset="utf-8">
					<meta name="viewport" content="width=device-width,initial-scale=1,shrink-to-fit=no">
					<meta http-equiv="Content-Security-Policy" content="${csp.join("; ")}">
					<link rel="stylesheet" type="text/css" href="${stylesUri}">
					<link href="${codiconsUri}" rel="stylesheet" />
					<script nonce="${nonce}">
						window.IMAGES_BASE_URI = "${imagesUri}"
						window.AUDIO_BASE_URI = "${audioUri}"
						window.MATERIAL_ICONS_BASE_URI = "${materialIconsUri}"
					</script>
					<title>AI Code Orchestrator</title>
				</head>
				<body>
					<div id="root"></div>
					${reactRefresh}
					<script type="module" src="${scriptUri}"></script>
				</body>
			</html>
		`
	}

	/**
	 * Defines and returns the HTML that should be rendered within the webview panel.
	 *
	 * @remarks This is also the place where references to the React webview build files
	 * are created and inserted into the webview HTML.
	 *
	 * @param webview A reference to the extension webview
	 * @param extensionUri The URI of the directory containing the extension
	 * @returns A template string literal containing the HTML that should be
	 * rendered within the webview panel
	 */
	private async getHtmlContent(webview: vscode.Webview): Promise<string> {
		// Get the local path to main script run in the webview,
		// then convert it to a uri we can use in the webview.

		// The CSS file from the React build output
		const stylesUri = getUri(webview, this.contextProxy.extensionUri, [
			"webview-ui",
			"build",
			"assets",
			"index.css",
		])

		const scriptUri = getUri(webview, this.contextProxy.extensionUri, ["webview-ui", "build", "assets", "index.js"])
		const codiconsUri = getUri(webview, this.contextProxy.extensionUri, ["assets", "codicons", "codicon.css"])
		const materialIconsUri = getUri(webview, this.contextProxy.extensionUri, [
			"assets",
			"vscode-material-icons",
			"icons",
		])
		const imagesUri = getUri(webview, this.contextProxy.extensionUri, ["assets", "images"])
		const audioUri = getUri(webview, this.contextProxy.extensionUri, ["webview-ui", "audio"])

		// Use a nonce to only allow a specific script to be run.
		/*
		content security policy of your webview to only allow scripts that have a specific nonce
		create a content security policy meta tag so that only loading scripts with a nonce is allowed
		As your extension grows you will likely want to add custom styles, fonts, and/or images to your webview. If you do, you will need to update the content security policy meta tag to explicitly allow for these resources. E.g.
				<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource}; font-src ${webview.cspSource}; img-src ${webview.cspSource} https:; script-src 'nonce-${nonce}';">
		- 'unsafe-inline' is required for styles due to vscode-webview-toolkit's dynamic style injection
		- since we pass base64 images to the webview, we need to specify img-src ${webview.cspSource} data:;

		in meta tag we add nonce attribute: A cryptographic nonce (only used once) to allow scripts. The server must generate a unique nonce value each time it transmits a policy. It is critical to provide a nonce that cannot be guessed as bypassing a resource's policy is otherwise trivial.
		*/
		const nonce = getNonce()

		// Get the OpenRouter base URL from configuration
		const { apiConfiguration } = await this.getState()
		const openRouterBaseUrl = apiConfiguration.openRouterBaseUrl || "https://openrouter.ai"
		// Extract the domain for CSP
		const openRouterDomain = openRouterBaseUrl.match(/^(https?:\/\/[^\/]+)/)?.[1] || "https://openrouter.ai"

		// Tip: Install the es6-string-html VS Code extension to enable code highlighting below
		return /*html*/ `
        <!DOCTYPE html>
        <html lang="en">
          <head>
            <meta charset="utf-8">
            <meta name="viewport" content="width=device-width,initial-scale=1,shrink-to-fit=no">
            <meta name="theme-color" content="#000000">
            <meta http-equiv="Content-Security-Policy" content="default-src 'none'; font-src ${webview.cspSource} data:; style-src ${webview.cspSource} 'unsafe-inline'; img-src ${webview.cspSource} https://storage.googleapis.com https://img.clerk.com data:; media-src ${webview.cspSource}; script-src ${webview.cspSource} 'wasm-unsafe-eval' 'nonce-${nonce}' 'strict-dynamic'; connect-src ${webview.cspSource} ${openRouterDomain} https://api.requesty.ai;">
            <link rel="stylesheet" type="text/css" href="${stylesUri}">
			<link href="${codiconsUri}" rel="stylesheet" />
			<script nonce="${nonce}">
				window.IMAGES_BASE_URI = "${imagesUri}"
				window.AUDIO_BASE_URI = "${audioUri}"
				window.MATERIAL_ICONS_BASE_URI = "${materialIconsUri}"
			</script>
            <title>AI Code Orchestrator</title>
          </head>
          <body>
            <noscript>You need to enable JavaScript to run this app.</noscript>
            <div id="root"></div>
            <script nonce="${nonce}" type="module" src="${scriptUri}"></script>
          </body>
        </html>
      `
	}

	/**
	 * Sets up an event listener to listen for messages passed from the webview context and
	 * executes code based on the message that is received.
	 *
	 * @param webview A reference to the extension webview
	 */
	private setWebviewMessageListener(webview: vscode.Webview) {
		const onReceiveMessage = async (message: WebviewMessage) => webviewMessageHandler(this, message)

		const messageDisposable = webview.onDidReceiveMessage(onReceiveMessage)
		this.webviewDisposables.push(messageDisposable)
	}

	/** Apply a mode change to a task without changing Settings state. */
	public async switchRuntimeMode(task: Task, newMode: string) {
		task.emit(AiCodeOrchestratorEventName.TaskModeSwitched, task.taskId, newMode)

		try {
			const taskHistoryItem =
				this.taskHistoryStore.get(task.taskId) ??
				(this.getGlobalState("taskHistory") ?? []).find((item) => item.id === task.taskId)

			if (taskHistoryItem) {
				await this.updateTaskHistory({ ...taskHistoryItem, mode: newMode })
			}

			;(task as any)._taskMode = newMode
			console.log("[ClineProvider] Applied mode to task:", { taskId: task.taskId, mode: task.taskMode })
			await this.postMessageToWebview({ type: "state", state: { runtimeMode: newMode } })
		} catch (error) {
			this.log(
				`Failed to persist mode switch for task ${task.taskId}: ${error instanceof Error ? error.message : String(error)}`,
			)
			throw error
		}
	}

	/** Persist the user's default mode and reset the active runtime mode to it. */
	public async setDefaultMode(newMode: string) {
		const task = this.getCurrentTask()
		if (task) {
			await this.switchRuntimeMode(task, newMode)
		}

		await this.updateGlobalState("mode", newMode)
		this.emit(AiCodeOrchestratorEventName.ModeChanged, newMode)
		await this.postMessageToWebview({
			type: "state",
			state: { defaultMode: newMode, mode: newMode, runtimeMode: newMode },
		})

		// If workspace lock is on, keep the current API config — don't load mode-specific config
		const lockApiConfigAcrossModes = this.context.workspaceState.get("lockApiConfigAcrossModes", false)
		if (lockApiConfigAcrossModes) {
			await this.postStateToWebview()
			return
		}

		// Load the saved API config for the new mode if it exists.
		const savedConfigId = await this.providerSettingsManager.getModeConfigId(newMode)
		const listApiConfig = await this.providerSettingsManager.listConfig()

		// Update listApiConfigMeta first to ensure UI has latest data.
		await this.updateGlobalState("listApiConfigMeta", listApiConfig)

		// If this mode has a saved config, use it.
		if (savedConfigId) {
			const profile = listApiConfig.find(({ id }) => id === savedConfigId)

			if (profile?.name) {
				// Check if the profile has actual API configuration (not just an id).
				// In CLI mode, the ProviderSettingsManager may return empty default profiles
				// that only contain 'id' and 'name' fields. Activating such a profile would
				// overwrite the CLI's working API configuration with empty settings.
				// Skip activation if the profile has no apiProvider set - this indicates
				// an unconfigured/empty profile.
				const fullProfile = await this.providerSettingsManager.getProfile({ name: profile.name })
				const hasActualSettings = !!fullProfile.apiProvider

				if (hasActualSettings) {
					await this.activateProviderProfile({ name: profile.name })
				} else {
					// The task will continue with the current/default configuration.
				}
			} else {
				// The task will continue with the current/default configuration.
			}
		} else {
			// If no saved config for this mode, save current config as default.
			const currentApiConfigNameAfter = this.getGlobalState("currentApiConfigName")

			if (currentApiConfigNameAfter) {
				const config = listApiConfig.find((c) => c.name === currentApiConfigNameAfter)

				if (config?.id) {
					await this.providerSettingsManager.setModeConfig(newMode, config.id)
				}
			}
		}

		await this.postStateToWebview()
	}

	/** @deprecated Use setDefaultMode for Settings actions. */
	public async handleModeSwitch(newMode: Mode) {
		return this.setDefaultMode(newMode)
	}

	// Provider Profile Management

	/**
	 * Updates the current task's API handler.
	 * Rebuilds when:
	 * - provider or model changes, OR
	 * - explicitly forced (e.g., user-initiated profile switch/save to apply changed settings like headers/baseUrl/tier).
	 * Always synchronizes task.apiConfiguration with latest provider settings.
	 * @param providerSettings The new provider settings to apply
	 * @param options.forceRebuild Force rebuilding the API handler regardless of provider/model equality
	 */
	private updateTaskApiHandlerIfNeeded(
		providerSettings: ProviderSettings,
		options: { forceRebuild?: boolean } = {},
	): void {
		const task = this.getCurrentTask()
		if (!task) return

		const { forceRebuild = false } = options

		if ((task as any).hasRoleSpecificApiConfiguration?.()) return

		// Determine if we need to rebuild using the previous configuration snapshot
		const prevConfig = task.apiConfiguration
		const prevProvider = prevConfig?.apiProvider
		const prevModelId = prevConfig ? getModelId(prevConfig) : undefined
		const newProvider = providerSettings.apiProvider
		const newModelId = getModelId(providerSettings)

		const needsRebuild = forceRebuild || prevProvider !== newProvider || prevModelId !== newModelId

		if (needsRebuild) {
			// Use updateApiConfiguration which handles both API handler rebuild and parser sync.
			// Note: updateApiConfiguration is declared async but has no actual async operations,
			// so we can safely call it without awaiting.
			task.updateApiConfiguration(providerSettings)
		} else {
			// No rebuild needed, just sync an isolated configuration snapshot.
			;(task as any).apiConfiguration = structuredClone(providerSettings)
		}
	}

	getProviderProfileEntries(): ProviderSettingsEntry[] {
		return this.contextProxy.getValues().listApiConfigMeta || []
	}

	getProviderProfileEntry(name: string): ProviderSettingsEntry | undefined {
		return this.getProviderProfileEntries().find((profile) => profile.name === name)
	}

	public hasProviderProfileEntry(name: string): boolean {
		return !!this.getProviderProfileEntry(name)
	}

	async upsertProviderProfile(
		name: string,
		providerSettings: ProviderSettings,
		activate: boolean = true,
	): Promise<string | undefined> {
		try {
			// TODO: Do we need to be calling `activateProfile`? It's not
			// clear to me what the source of truth should be; in some cases
			// we rely on the `ContextProxy`'s data store and in other cases
			// we rely on the `ProviderSettingsManager`'s data store. It might
			// be simpler to unify these two.
			const id = await this.providerSettingsManager.saveConfig(name, providerSettings)

			if (activate) {
				const { mode } = await this.getState()

				// These promises do the following:
				// 1. Adds or updates the list of provider profiles.
				// 2. Sets the current provider profile.
				// 3. Sets the current mode's provider profile.
				// 4. Copies the provider settings to the context.
				//
				// Note: 1, 2, and 4 can be done in one `ContextProxy` call:
				// this.contextProxy.setValues({ ...providerSettings, listApiConfigMeta: ..., currentApiConfigName: ... })
				// We should probably switch to that and verify that it works.
				// I left the original implementation in just to be safe.
				await Promise.all([
					this.updateGlobalState("listApiConfigMeta", await this.providerSettingsManager.listConfig()),
					this.updateGlobalState("currentApiConfigName", name),
					this.providerSettingsManager.setModeConfig(mode, id),
					this.contextProxy.setProviderSettings(providerSettings),
				])

				// Change the provider for the current task.
				// TODO: We should rename `buildApiHandler` for clarity (e.g. `getProviderClient`).
				this.updateTaskApiHandlerIfNeeded(providerSettings, { forceRebuild: true })

				// Keep the current task's sticky provider profile in sync with the newly-activated profile.
				await this.persistStickyProviderProfileToCurrentTask(name)
			} else {
				await this.updateGlobalState("listApiConfigMeta", await this.providerSettingsManager.listConfig())
			}

			await this.postStateToWebview()
			return id
		} catch (error) {
			this.log(
				`Error create new api configuration: ${JSON.stringify(error, Object.getOwnPropertyNames(error), 2)}`,
			)

			vscode.window.showErrorMessage(t("common:errors.create_api_config"))
			return undefined
		}
	}

	async deleteProviderProfile(profileToDelete: ProviderSettingsEntry) {
		const globalSettings = this.contextProxy.getValues()
		let profileToActivate: string | undefined = globalSettings.currentApiConfigName

		if (profileToDelete.name === profileToActivate) {
			profileToActivate = this.getProviderProfileEntries().find(({ name }) => name !== profileToDelete.name)?.name
		}

		if (!profileToActivate) {
			throw new Error("You cannot delete the last profile")
		}

		const entries = this.getProviderProfileEntries().filter(({ name }) => name !== profileToDelete.name)

		await this.contextProxy.setValues({
			...globalSettings,
			currentApiConfigName: profileToActivate,
			listApiConfigMeta: entries,
		})

		await this.postStateToWebview()
	}

	private async persistStickyProviderProfileToCurrentTask(apiConfigName: string): Promise<void> {
		const task = this.getCurrentTask()
		if (!task) {
			return
		}

		try {
			// Update in-memory state immediately so sticky behavior works even before the task has
			// been persisted into taskHistory (it will be captured on the next save).
			task.setTaskApiConfigName(apiConfigName)

			const taskHistoryItem =
				this.taskHistoryStore.get(task.taskId) ??
				(this.getGlobalState("taskHistory") ?? []).find((item) => item.id === task.taskId)

			if (taskHistoryItem) {
				await this.updateTaskHistory({ ...taskHistoryItem, apiConfigName })
			}
		} catch (error) {
			// If persistence fails, log the error but don't fail the profile switch.
			this.log(
				`Failed to persist provider profile switch for task ${task.taskId}: ${
					error instanceof Error ? error.message : String(error)
				}`,
			)
		}
	}

	async activateProviderProfile(
		args: { name: string } | { id: string },
		options?: { persistModeConfig?: boolean; persistTaskHistory?: boolean; syncGlobalProviderState?: boolean },
	) {
		const syncGlobalProviderState = options?.syncGlobalProviderState ?? false
		const { name, id, ...providerSettings } = syncGlobalProviderState
			? await this.providerSettingsManager.activateProfile(args)
			: await this.providerSettingsManager.getProfile(args)

		const persistModeConfig = options?.persistModeConfig ?? true
		const persistTaskHistory = options?.persistTaskHistory ?? true

		// Task restoration reads a profile without changing the global Settings profile.
		if (syncGlobalProviderState) {
			await Promise.all([
				this.contextProxy.setValue("listApiConfigMeta", await this.providerSettingsManager.listConfig()),
				this.contextProxy.setValue("currentApiConfigName", name),
				this.contextProxy.setProviderSettings(providerSettings),
			])
		}

		const { mode } = await this.getState()

		if (syncGlobalProviderState && id && persistModeConfig) {
			await this.providerSettingsManager.setModeConfig(mode, id)
		}

		// Change the provider for the current task.
		this.updateTaskApiHandlerIfNeeded(providerSettings, { forceRebuild: true })

		// Update the current task's sticky provider profile, unless this activation is
		// being used purely as a non-persisting restoration (e.g., reopening a task from history).
		if (persistTaskHistory) {
			await this.persistStickyProviderProfileToCurrentTask(name)
		}

		await this.postStateToWebview()

		if (providerSettings.apiProvider) {
			this.emit(AiCodeOrchestratorEventName.ProviderProfileChanged, {
				name,
				provider: providerSettings.apiProvider,
			})
		}
	}

	async updateCustomInstructions(instructions?: string) {
		// User may be clearing the field.
		await this.updateGlobalState("customInstructions", instructions || undefined)
		await this.postStateToWebview()
	}

	// MCP

	async ensureMcpServersDirectoryExists(): Promise<string> {
		// Get platform-specific application data directory
		let mcpServersDir: string
		if (process.platform === "win32") {
			// Windows: %APPDATA%\AI Code Orchestrator-Code\MCP
			mcpServersDir = path.join(os.homedir(), "AppData", "Roaming", "AI Code Orchestrator-Code", "MCP")
		} else if (process.platform === "darwin") {
			// macOS: ~/Documents/Cline/MCP
			mcpServersDir = path.join(os.homedir(), "Documents", "Cline", "MCP")
		} else {
			// Linux: ~/.local/share/Cline/MCP
			mcpServersDir = path.join(os.homedir(), ".local", "share", "AI Code Orchestrator-Code", "MCP")
		}

		try {
			await fs.mkdir(mcpServersDir, { recursive: true })
		} catch (error) {
			// Fallback to a relative path if directory creation fails
			return path.join(os.homedir(), ".ai-code-orchestrator", "mcp")
		}
		return mcpServersDir
	}

	async ensureSettingsDirectoryExists(): Promise<string> {
		const { getSettingsDirectoryPath } = await import("../../utils/storage")
		const globalStoragePath = this.contextProxy.globalStorageUri.fsPath
		return getSettingsDirectoryPath(globalStoragePath)
	}

	// OpenRouter

	async handleOpenRouterCallback(code: string) {
		let { apiConfiguration, currentApiConfigName = "default" } = await this.getState()

		let apiKey: string

		try {
			const baseUrl = apiConfiguration.openRouterBaseUrl || "https://openrouter.ai/api/v1"
			// Extract the base domain for the auth endpoint.
			const baseUrlDomain = baseUrl.match(/^(https?:\/\/[^\/]+)/)?.[1] || "https://openrouter.ai"
			const response = await axios.post(`${baseUrlDomain}/api/v1/auth/keys`, { code })

			if (response.data && response.data.key) {
				apiKey = response.data.key
			} else {
				throw new Error("Invalid response from OpenRouter API")
			}
		} catch (error) {
			this.log(
				`Error exchanging code for API key: ${JSON.stringify(error, Object.getOwnPropertyNames(error), 2)}`,
			)

			throw error
		}

		const newConfiguration: ProviderSettings = {
			...apiConfiguration,
			apiProvider: "openrouter",
			openRouterApiKey: apiKey,
			openRouterModelId: apiConfiguration?.openRouterModelId || openRouterDefaultModelId,
		}

		await this.upsertProviderProfile(currentApiConfigName, newConfiguration)
	}

	// Requesty

	async handleRequestyCallback(code: string, baseUrl: string | null) {
		let { apiConfiguration } = await this.getState()

		const newConfiguration: ProviderSettings = {
			...apiConfiguration,
			apiProvider: "requesty",
			requestyApiKey: code,
			requestyModelId: apiConfiguration?.requestyModelId || requestyDefaultModelId,
		}

		// set baseUrl as undefined if we don't provide one
		// or if it is the default requesty url
		if (!baseUrl || baseUrl === REQUESTY_BASE_URL) {
			newConfiguration.requestyBaseUrl = undefined
		} else {
			newConfiguration.requestyBaseUrl = baseUrl
		}

		const profileName = `Requesty (${new Date().toLocaleString()})`
		await this.upsertProviderProfile(profileName, newConfiguration)
	}

	// Task history

	async getTaskWithId(id: string): Promise<{
		historyItem: HistoryItem
		taskDirPath: string
		apiConversationHistoryFilePath: string
		uiMessagesFilePath: string
		apiConversationHistory: Anthropic.MessageParam[]
	}> {
		const historyItem =
			this.taskHistoryStore.get(id) ?? (this.getGlobalState("taskHistory") ?? []).find((item) => item.id === id)

		if (!historyItem) {
			throw new Error("Task not found")
		}

		const { getTaskDirectoryPath } = await import("../../utils/storage")
		const globalStoragePath = this.contextProxy.globalStorageUri.fsPath
		const taskDirPath = await getTaskDirectoryPath(globalStoragePath, id)
		const apiConversationHistoryFilePath = path.join(taskDirPath, GlobalFileNames.apiConversationHistory)
		const uiMessagesFilePath = path.join(taskDirPath, GlobalFileNames.uiMessages)
		const fileExists = await fileExistsAtPath(apiConversationHistoryFilePath)

		let apiConversationHistory: Anthropic.MessageParam[] = []

		if (fileExists) {
			try {
				apiConversationHistory = JSON.parse(await fs.readFile(apiConversationHistoryFilePath, "utf8"))
			} catch (error) {
				console.warn(
					`[getTaskWithId] api_conversation_history.json corrupted for task ${id}, returning empty history: ${error instanceof Error ? error.message : String(error)}`,
				)
			}
		} else {
			console.warn(
				`[getTaskWithId] api_conversation_history.json missing for task ${id}, returning empty history`,
			)
		}

		return {
			historyItem,
			taskDirPath,
			apiConversationHistoryFilePath,
			uiMessagesFilePath,
			apiConversationHistory,
		}
	}

	async getTaskWithAggregatedCosts(taskId: string): Promise<{
		historyItem: HistoryItem
		aggregatedCosts: AggregatedCosts
	}> {
		const { historyItem } = await this.getTaskWithId(taskId)

		const aggregatedCosts = await aggregateTaskCostsRecursive(taskId, async (id: string) => {
			const result = await this.getTaskWithId(id)
			return result.historyItem
		})

		return { historyItem, aggregatedCosts }
	}

	async showTaskWithId(id: string) {
		if (id !== this.getCurrentTask()?.taskId) {
			// Non-current task.
			const { historyItem } = await this.getTaskWithId(id)
			await this.createTaskWithHistoryItem(historyItem) // Clears existing task.
		}

		await this.postMessageToWebview({ type: "action", action: "chatButtonClicked" })
	}

	async exportTaskWithId(id: string) {
		const { historyItem, apiConversationHistory } = await this.getTaskWithId(id)
		const fileName = getTaskFileName(historyItem.ts)
		const defaultUri = await resolveDefaultSaveUri(this.contextProxy, "lastTaskExportPath", fileName, {
			useWorkspace: false,
			fallbackDir: path.join(os.homedir(), "Downloads"),
		})
		const saveUri = await downloadTask(historyItem.ts, apiConversationHistory, defaultUri)

		if (saveUri) {
			await saveLastExportPath(this.contextProxy, "lastTaskExportPath", saveUri)
		}
	}

	/* Condenses a task's message history to use fewer tokens. */
	async condenseTaskContext(taskId?: string) {
		let task: Task | undefined
		for (let i = this.clineStack.length - 1; i >= 0; i--) {
			if (this.clineStack[i].taskId === taskId) {
				task = this.clineStack[i]
				break
			}
		}
		// The button always targets the visible task; fall back to it if the id is stale/missing.
		task ??= this.getCurrentTask()

		try {
			if (!task) {
				throw new Error(`Task with id ${taskId} not found in stack`)
			}
			await task.condenseContext()
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error)
			this.log(`[condenseTaskContext] Manual condense failed for ${taskId}: ${message}`)
			vscode.window.showErrorMessage(`${t("common:errors.condense_failed")}: ${message}`)
		} finally {
			// Always answer the webview: it locks the condense button (isCondensing) until this
			// response arrives, so a missing response left the button dead for the whole task.
			await this.postMessageToWebview({ type: "condenseTaskContextResponse", text: task?.taskId ?? taskId ?? "" })
		}
	}

	// this function deletes a task from task history, and deletes its checkpoints and delete the task folder
	// If the task has subtasks (childIds), they will also be deleted recursively
	async deleteTaskWithId(id: string, cascadeSubtasks: boolean = true) {
		try {
			// get the task directory full path and history item
			const { taskDirPath, historyItem } = await this.getTaskWithId(id)

			// Collect all task IDs to delete (parent + all subtasks)
			const allIdsToDelete: string[] = [id]

			if (cascadeSubtasks) {
				// Recursively collect all child IDs
				const collectChildIds = async (taskId: string): Promise<void> => {
					try {
						const { historyItem: item } = await this.getTaskWithId(taskId)
						if (item.childIds && item.childIds.length > 0) {
							for (const childId of item.childIds) {
								allIdsToDelete.push(childId)
								await collectChildIds(childId)
							}
						}
					} catch (error) {
						// Child task may already be deleted or not found, continue
						console.log(`[deleteTaskWithId] child task ${taskId} not found, skipping`)
					}
				}

				await collectChildIds(id)
			}

			// Remove from stack if any of the tasks to delete are in the current task stack
			for (const taskId of allIdsToDelete) {
				if (taskId === this.getCurrentTask()?.taskId) {
					// Close the current task instance; delegation flows will be handled via metadata if applicable.
					await this.removeClineFromStack()
					break
				}
			}

			// Delete all tasks from state in one batch
			await this.taskHistoryStore.deleteMany(allIdsToDelete)
			this.recentTasksCache = undefined

			// Delete associated shadow repositories or branches and task directories
			const globalStorageDir = this.contextProxy.globalStorageUri.fsPath
			const workspaceDir = this.cwd
			const { getTaskDirectoryPath } = await import("../../utils/storage")
			const globalStoragePath = this.contextProxy.globalStorageUri.fsPath

			for (const taskId of allIdsToDelete) {
				try {
					await ShadowCheckpointService.deleteTask({ taskId, globalStorageDir, workspaceDir })
				} catch (error) {
					console.error(
						`[deleteTaskWithId${taskId}] failed to delete associated shadow repository or branch: ${error instanceof Error ? error.message : String(error)}`,
					)
				}

				// Delete the task directory
				try {
					const dirPath = await getTaskDirectoryPath(globalStoragePath, taskId)
					await fs.rm(dirPath, { recursive: true, force: true })
					console.log(`[deleteTaskWithId${taskId}] removed task directory`)
				} catch (error) {
					console.error(
						`[deleteTaskWithId${taskId}] failed to remove task directory: ${error instanceof Error ? error.message : String(error)}`,
					)
				}
			}

			await this.postStateToWebview()
		} catch (error) {
			// If task is not found, just remove it from state
			if (error instanceof Error && error.message === "Task not found") {
				await this.deleteTaskFromState(id)
				return
			}
			throw error
		}
	}

	async deleteTaskFromState(id: string) {
		await this.taskHistoryStore.delete(id)
		this.recentTasksCache = undefined

		await this.postStateToWebview()
	}

	async refreshWorkspace() {
		this.currentWorkspacePath = getWorkspacePath()
		await this.postStateToWebview()
	}

	async postStateToWebview() {
		if (!this.pendingStatePost) {
			this.pendingStatePost = new Promise<void>((resolve, reject) => {
				setTimeout(() => {
					this.pendingStatePost = undefined
					this.sendStateToWebview().then(resolve, reject)
				}, ClineProvider.STATE_POST_DEBOUNCE_MS)
			})
		}

		return this.pendingStatePost
	}

	private async sendStateToWebview() {
		const state = await this.getStateToPostToWebview()
		this.clineMessagesSeq++
		state.clineMessagesSeq = this.clineMessagesSeq
		this.postMessageToWebview({ type: "state", state })
	}

	/**
	 * Like postStateToWebview but intentionally omits taskHistory.
	 *
	 * Rationale:
	 * - taskHistory can be large and was being resent on every chat message update.
	 * - The webview maintains taskHistory in-memory and receives updates via
	 *   `taskHistoryUpdated` / `taskHistoryItemUpdated`.
	 */
	async postStateToWebviewWithoutTaskHistory(): Promise<void> {
		const state = await this.getStateToPostToWebview({ includeTaskHistory: false })
		this.clineMessagesSeq++
		state.clineMessagesSeq = this.clineMessagesSeq
		const { taskHistory: _omit, ...rest } = state
		this.postMessageToWebview({ type: "state", state: rest })
	}

	/**
	 * Like postStateToWebview but intentionally omits both clineMessages and taskHistory.
	 *
	 * Rationale:
	 * - Settings and mode changes trigger state pushes
	 *   that have nothing to do with chat messages. Including clineMessages in these pushes
	 *   creates race conditions where a stale snapshot of clineMessages (captured during async
	 *   getStateToPostToWebview) overwrites newer messages the task has streamed in the meantime.
	 * - This method ensures non-message events only push the state fields they actually affect
	 *   without interfering with task message streaming.
	 */
	async postStateToWebviewWithoutClineMessages(): Promise<void> {
		const state = await this.getStateToPostToWebview({ includeTaskHistory: false, includeClineMessages: false })
		const { clineMessages: _omitMessages, taskHistory: _omitHistory, ...rest } = state
		this.postMessageToWebview({ type: "state", state: rest })
	}

	/**
	 * Merges allowed commands from global state and workspace configuration
	 * with proper validation and deduplication
	 */
	private mergeAllowedCommands(globalStateCommands?: string[]): string[] {
		return this.mergeCommandLists("allowedCommands", "allowed", globalStateCommands)
	}

	/**
	 * Merges denied commands from global state and workspace configuration
	 * with proper validation and deduplication
	 */
	private mergeDeniedCommands(globalStateCommands?: string[]): string[] {
		return this.mergeCommandLists("deniedCommands", "denied", globalStateCommands)
	}

	/**
	 * Common utility for merging command lists from global state and workspace configuration.
	 * Implements the Command Denylist feature's merging strategy with proper validation.
	 *
	 * @param configKey - VSCode workspace configuration key
	 * @param commandType - Type of commands for error logging
	 * @param globalStateCommands - Commands from global state
	 * @returns Merged and deduplicated command list
	 */
	private mergeCommandLists(
		configKey: "allowedCommands" | "deniedCommands",
		commandType: "allowed" | "denied",
		globalStateCommands?: string[],
	): string[] {
		try {
			// Validate and sanitize global state commands
			const validGlobalCommands = Array.isArray(globalStateCommands)
				? globalStateCommands.filter((cmd) => typeof cmd === "string" && cmd.trim().length > 0)
				: []

			// Get workspace configuration commands
			const workspaceCommands = vscode.workspace.getConfiguration(Package.name).get<string[]>(configKey) || []

			// Validate and sanitize workspace commands
			const validWorkspaceCommands = Array.isArray(workspaceCommands)
				? workspaceCommands.filter((cmd) => typeof cmd === "string" && cmd.trim().length > 0)
				: []

			// Combine and deduplicate commands
			// Global state takes precedence over workspace configuration
			const mergedCommands = [...new Set([...validGlobalCommands, ...validWorkspaceCommands])]

			return mergedCommands
		} catch (error) {
			console.error(`Error merging ${commandType} commands:`, error)
			// Return empty array as fallback to prevent crashes
			return []
		}
	}

	async getStateToPostToWebview({
		includeTaskHistory = true,
		includeClineMessages = true,
	}: { includeTaskHistory?: boolean; includeClineMessages?: boolean } = {}): Promise<ExtensionState> {
		// Avoid initializing/reading the history store for incremental state pushes.
		if (includeTaskHistory) {
			await this.taskHistoryStore.initialized
		}

		const {
			apiConfiguration,
			lastShownAnnouncementId,
			customInstructions,
			alwaysAllowReadOnly,
			alwaysAllowReadOnlyOutsideWorkspace,
			alwaysAllowWrite,
			alwaysAllowWriteOutsideWorkspace,
			alwaysAllowWriteProtected,
			alwaysAllowExecute,
			allowedCommands,
			deniedCommands,
			alwaysAllowMcp,
			alwaysAllowModeSwitch,
			alwaysAllowSubtasks,
			allowedMaxRequests,
			allowedMaxCost,
			autoCondenseContext,
			autoCondenseContextPercent,
			soundEnabled,
			ttsEnabled,
			ttsSpeed,
			enableCheckpoints,
			checkpointTimeout,
			soundVolume,
			writeDelayMs,
			terminalShellIntegrationTimeout,
			terminalShellIntegrationDisabled,
			terminalCommandDelay,
			terminalPowershellCounter,
			terminalZshClearEolMark,
			terminalZshOhMy,
			terminalZshP10k,
			terminalZdotdir,
			mcpEnabled,
			currentApiConfigName,
			listApiConfigMeta,
			pinnedApiConfigs,
			mode,
			customModePrompts,
			customSupportPrompts,
			enhancementApiConfigId,
			autoApprovalEnabled,
			customModes,
			experiments,
			maxOpenTabsContext,
			maxWorkspaceFiles,
			disabledTools,
			showAicoIgnoredFiles,
			enableSubfolderRules,
			language,
			maxImageFileSize,
			maxTotalImageSize,
			historyPreviewCollapsed,
			reasoningBlockCollapsed,
			enterBehavior,
			organizationAllowList,
			customCondensingPrompt,
			codebaseIndexConfig,
			codebaseIndexModels,
			profileThresholds,
			alwaysAllowFollowupQuestions,
			followupAutoApproveTimeoutMs,
			includeDiagnosticMessages,
			maxDiagnosticMessages,
			includeTaskHistoryInEnhance,
			includeCurrentTime,
			includeCurrentCost,
			maxGitStatusFiles,
			roleAssignments,
			imageGenerationProvider,
			openRouterImageApiKey,
			openRouterImageGenerationSelectedModel,
			lockApiConfigAcrossModes,
		} = await this.getState()

		const mergedAllowedCommands = this.mergeAllowedCommands(allowedCommands)
		const mergedDeniedCommands = this.mergeDeniedCommands(deniedCommands)
		const cwd = this.cwd
		const currentTask = this.getChatTask()

		// Settings always shows the global profile. Task routing remains available through
		// currentTaskItem/task history for chat-specific model indicators.
		return {
			version: this.context.extension?.packageJSON?.version ?? "",
			apiConfiguration,
			customInstructions,
			alwaysAllowReadOnly: alwaysAllowReadOnly ?? false,
			alwaysAllowReadOnlyOutsideWorkspace: alwaysAllowReadOnlyOutsideWorkspace ?? false,
			alwaysAllowWrite: alwaysAllowWrite ?? false,
			alwaysAllowWriteOutsideWorkspace: alwaysAllowWriteOutsideWorkspace ?? false,
			alwaysAllowWriteProtected: alwaysAllowWriteProtected ?? false,
			alwaysAllowExecute: alwaysAllowExecute ?? false,
			alwaysAllowMcp: alwaysAllowMcp ?? false,
			alwaysAllowModeSwitch: alwaysAllowModeSwitch ?? false,
			alwaysAllowSubtasks: alwaysAllowSubtasks ?? false,
			allowedMaxRequests,
			allowedMaxCost,
			autoCondenseContext: autoCondenseContext ?? true,
			autoCondenseContextPercent: autoCondenseContextPercent ?? 100,
			uriScheme: vscode.env.uriScheme,
			currentTaskId: currentTask?.taskId,
			workerOverview: this.getWorkerOverview(),
			currentTaskInstanceId: currentTask?.instanceId,
			currentTaskItem:
				includeTaskHistory && currentTask?.taskId ? this.taskHistoryStore.get(currentTask.taskId) : undefined,
			clineMessages: includeClineMessages ? currentTask?.clineMessages || [] : [],
			currentTaskTodos: currentTask?.todoList || [],
			messageQueue: currentTask?.messageQueueService?.messages,
			taskHistory: includeTaskHistory
				? this.taskHistoryStore.getAll().filter((item: HistoryItem) => item.ts && item.task)
				: [],
			soundEnabled: soundEnabled ?? false,
			ttsEnabled: ttsEnabled ?? false,
			ttsSpeed: ttsSpeed ?? 1.0,
			enableCheckpoints: enableCheckpoints ?? true,
			checkpointTimeout: checkpointTimeout ?? DEFAULT_CHECKPOINT_TIMEOUT_SECONDS,
			shouldShowAnnouncement: lastShownAnnouncementId !== this.latestAnnouncementId,
			allowedCommands: mergedAllowedCommands,
			deniedCommands: mergedDeniedCommands,
			soundVolume: soundVolume ?? 0.5,
			writeDelayMs: writeDelayMs ?? DEFAULT_WRITE_DELAY_MS,
			terminalShellIntegrationTimeout: terminalShellIntegrationTimeout ?? Terminal.defaultShellIntegrationTimeout,
			terminalShellIntegrationDisabled: terminalShellIntegrationDisabled ?? true,
			terminalCommandDelay: terminalCommandDelay ?? 0,
			terminalPowershellCounter: terminalPowershellCounter ?? false,
			terminalZshClearEolMark: terminalZshClearEolMark ?? true,
			terminalZshOhMy: terminalZshOhMy ?? false,
			terminalZshP10k: terminalZshP10k ?? false,
			terminalZdotdir: terminalZdotdir ?? false,
			mcpEnabled: mcpEnabled ?? true,
			currentApiConfigName: currentApiConfigName ?? "default",
			runtimeApiConfigName: currentTask?.taskApiConfigName ?? currentApiConfigName ?? "default",
			listApiConfigMeta: listApiConfigMeta ?? [],
			pinnedApiConfigs: pinnedApiConfigs ?? {},
			defaultMode: mode ?? defaultModeSlug,
			mode: mode ?? defaultModeSlug,
			runtimeMode: currentTask?.taskMode ?? mode ?? defaultModeSlug,
			customModePrompts: customModePrompts ?? {},
			customSupportPrompts: customSupportPrompts ?? {},
			enhancementApiConfigId,
			autoApprovalEnabled: autoApprovalEnabled ?? false,
			customModes,
			experiments: experiments ?? experimentDefault,
			mcpServers: this.mcpHub?.getAllServers() ?? [],
			maxOpenTabsContext: maxOpenTabsContext ?? 20,
			maxWorkspaceFiles: maxWorkspaceFiles ?? 200,
			cwd,
			disabledTools,
			showAicoIgnoredFiles: showAicoIgnoredFiles ?? false,
			enableSubfolderRules: enableSubfolderRules ?? false,
			language: language ?? formatLanguage(vscode.env.language),
			renderContext: this.renderContext,
			maxImageFileSize: maxImageFileSize ?? 5,
			maxTotalImageSize: maxTotalImageSize ?? 20,
			settingsImportedAt: this.settingsImportedAt,
			historyPreviewCollapsed: historyPreviewCollapsed ?? false,
			reasoningBlockCollapsed: reasoningBlockCollapsed ?? true,
			enterBehavior: enterBehavior ?? "send",
			organizationAllowList,
			customCondensingPrompt,
			codebaseIndexModels: codebaseIndexModels ?? EMBEDDING_MODEL_PROFILES,
			codebaseIndexConfig: {
				codebaseIndexEnabled: codebaseIndexConfig?.codebaseIndexEnabled ?? false,
				codebaseIndexQdrantUrl: codebaseIndexConfig?.codebaseIndexQdrantUrl ?? "http://localhost:6333",
				codebaseIndexEmbedderProvider: codebaseIndexConfig?.codebaseIndexEmbedderProvider ?? "openai",
				codebaseIndexEmbedderBaseUrl: codebaseIndexConfig?.codebaseIndexEmbedderBaseUrl ?? "",
				codebaseIndexEmbedderModelId: codebaseIndexConfig?.codebaseIndexEmbedderModelId ?? "",
				codebaseIndexEmbedderModelDimension: codebaseIndexConfig?.codebaseIndexEmbedderModelDimension ?? 1536,
				codebaseIndexOpenAiCompatibleBaseUrl: codebaseIndexConfig?.codebaseIndexOpenAiCompatibleBaseUrl,
				codebaseIndexOpenAiCompatibleUseFloatEncoding:
					codebaseIndexConfig?.codebaseIndexOpenAiCompatibleUseFloatEncoding ?? false,
				codebaseIndexSearchMaxResults: codebaseIndexConfig?.codebaseIndexSearchMaxResults,
				codebaseIndexSearchMinScore: codebaseIndexConfig?.codebaseIndexSearchMinScore,
				codebaseIndexBedrockRegion: codebaseIndexConfig?.codebaseIndexBedrockRegion,
				codebaseIndexBedrockProfile: codebaseIndexConfig?.codebaseIndexBedrockProfile,
				codebaseIndexOpenRouterSpecificProvider: codebaseIndexConfig?.codebaseIndexOpenRouterSpecificProvider,
			},
			profileThresholds: profileThresholds ?? {},
			orchestrationSettings:
				(await this.contextProxy.getValue("orchestrationSettings")) ??
				(await import("@ai-code-orchestrator/types")).DEFAULT_ORCHESTRATION_SETTINGS,
			hasOpenedModeSelector: this.getGlobalState("hasOpenedModeSelector") ?? false,
			lockApiConfigAcrossModes: lockApiConfigAcrossModes ?? false,
			alwaysAllowFollowupQuestions: alwaysAllowFollowupQuestions ?? false,
			followupAutoApproveTimeoutMs: followupAutoApproveTimeoutMs ?? 60000,
			includeDiagnosticMessages: includeDiagnosticMessages ?? true,
			maxDiagnosticMessages: maxDiagnosticMessages ?? 50,
			includeTaskHistoryInEnhance: includeTaskHistoryInEnhance ?? true,
			includeCurrentTime: includeCurrentTime ?? true,
			includeCurrentCost: includeCurrentCost ?? true,
			maxGitStatusFiles: maxGitStatusFiles ?? 0,
			roleAssignments,
			imageGenerationProvider,
			openRouterImageApiKey,
			openRouterImageGenerationSelectedModel,
			openAiCodexIsAuthenticated: await (async () => {
				try {
					const { openAiCodexOAuthManager } = await import("../../integrations/openai-codex/oauth")
					return await openAiCodexOAuthManager.isAuthenticated()
				} catch {
					return false
				}
			})(),
			debug: vscode.workspace.getConfiguration(Package.name).get<boolean>("debug", false),
		}
	}

	/**
	 * Storage
	 * https://dev.to/kompotkot/how-to-use-secretstorage-in-your-vscode-extensions-2hco
	 * https://www.eliostruyf.com/devhack-code-extension-storage-options/
	 */

	async getState(): Promise<
		Omit<
			ExtensionState,
			"clineMessages" | "renderContext" | "hasOpenedModeSelector" | "version" | "shouldShowAnnouncement"
		>
	> {
		const stateValues = this.contextProxy.getValues()
		const customModes = await this.customModesManager.getCustomModes()

		// A persisted mode may name a project mode that no longer exists.
		// History restore already falls back in createTaskWithHistoryItem; do the
		// same for the saved global mode so the UI does not keep a deleted slug.
		const savedMode = stateValues.mode
		const mode = savedMode && getModeBySlug(savedMode, customModes) ? savedMode : defaultModeSlug

		// Determine apiProvider with the same logic as before, while filtering retired providers.
		const apiProvider: ProviderName =
			stateValues.apiProvider && !isRetiredProvider(stateValues.apiProvider)
				? stateValues.apiProvider
				: "openrouter"

		// Build the apiConfiguration object combining state values and secrets.
		const providerSettings = this.contextProxy.getProviderSettings()

		// Ensure apiProvider is set properly if not already in state
		if (!providerSettings.apiProvider) {
			providerSettings.apiProvider = apiProvider
		}
		if (providerSettings.apiProvider === "openrouter" && !providerSettings.openRouterModelId) {
			providerSettings.openRouterModelId = openRouterDefaultModelId
		}

		const organizationAllowList = ORGANIZATION_ALLOW_ALL

		// Return the same structure as before.
		return {
			apiConfiguration: providerSettings,
			lastShownAnnouncementId: stateValues.lastShownAnnouncementId,
			customInstructions: stateValues.customInstructions,
			apiModelId: stateValues.apiModelId,
			alwaysAllowReadOnly: stateValues.alwaysAllowReadOnly ?? false,
			alwaysAllowReadOnlyOutsideWorkspace: stateValues.alwaysAllowReadOnlyOutsideWorkspace ?? false,
			alwaysAllowWrite: stateValues.alwaysAllowWrite ?? false,
			alwaysAllowWriteOutsideWorkspace: stateValues.alwaysAllowWriteOutsideWorkspace ?? false,
			alwaysAllowWriteProtected: stateValues.alwaysAllowWriteProtected ?? false,
			alwaysAllowExecute: stateValues.alwaysAllowExecute ?? false,
			alwaysAllowMcp: stateValues.alwaysAllowMcp ?? false,
			alwaysAllowModeSwitch: stateValues.alwaysAllowModeSwitch ?? false,
			alwaysAllowSubtasks: stateValues.alwaysAllowSubtasks ?? false,
			alwaysAllowFollowupQuestions: stateValues.alwaysAllowFollowupQuestions ?? false,
			followupAutoApproveTimeoutMs: stateValues.followupAutoApproveTimeoutMs ?? 60000,
			diagnosticsEnabled: stateValues.diagnosticsEnabled ?? true,
			allowedMaxRequests: stateValues.allowedMaxRequests,
			allowedMaxCost: stateValues.allowedMaxCost,
			autoCondenseContext: stateValues.autoCondenseContext ?? true,
			autoCondenseContextPercent: stateValues.autoCondenseContextPercent ?? 100,
			taskHistory: this.taskHistoryStore.getAll(),
			allowedCommands: stateValues.allowedCommands,
			deniedCommands: stateValues.deniedCommands,
			soundEnabled: stateValues.soundEnabled ?? false,
			ttsEnabled: stateValues.ttsEnabled ?? false,
			ttsSpeed: stateValues.ttsSpeed ?? 1.0,
			enableCheckpoints: stateValues.enableCheckpoints ?? true,
			checkpointTimeout: stateValues.checkpointTimeout ?? DEFAULT_CHECKPOINT_TIMEOUT_SECONDS,
			soundVolume: stateValues.soundVolume,
			writeDelayMs: stateValues.writeDelayMs ?? DEFAULT_WRITE_DELAY_MS,
			terminalShellIntegrationTimeout:
				stateValues.terminalShellIntegrationTimeout ?? Terminal.defaultShellIntegrationTimeout,
			terminalShellIntegrationDisabled: stateValues.terminalShellIntegrationDisabled ?? true,
			terminalCommandDelay: stateValues.terminalCommandDelay ?? 0,
			terminalPowershellCounter: stateValues.terminalPowershellCounter ?? false,
			terminalZshClearEolMark: stateValues.terminalZshClearEolMark ?? true,
			terminalZshOhMy: stateValues.terminalZshOhMy ?? false,
			terminalZshP10k: stateValues.terminalZshP10k ?? false,
			terminalZdotdir: stateValues.terminalZdotdir ?? false,
			mode,
			language: stateValues.language ?? formatLanguage(vscode.env.language),
			mcpEnabled: stateValues.mcpEnabled ?? true,
			mcpServers: this.mcpHub?.getAllServers() ?? [],
			currentApiConfigName: stateValues.currentApiConfigName ?? "default",
			listApiConfigMeta: stateValues.listApiConfigMeta ?? [],
			pinnedApiConfigs: stateValues.pinnedApiConfigs ?? {},
			modeApiConfigs: stateValues.modeApiConfigs ?? ({} as Record<Mode, string>),
			customModePrompts: stateValues.customModePrompts ?? {},
			customSupportPrompts: stateValues.customSupportPrompts ?? {},
			enhancementApiConfigId: stateValues.enhancementApiConfigId,
			experiments: stateValues.experiments ?? experimentDefault,
			autoApprovalEnabled: stateValues.autoApprovalEnabled ?? false,
			customModes,
			maxOpenTabsContext: stateValues.maxOpenTabsContext ?? 20,
			maxWorkspaceFiles: stateValues.maxWorkspaceFiles ?? 200,
			disabledTools: stateValues.disabledTools,
			showAicoIgnoredFiles: stateValues.showAicoIgnoredFiles ?? false,
			enableSubfolderRules: stateValues.enableSubfolderRules ?? false,
			maxImageFileSize: stateValues.maxImageFileSize ?? 5,
			maxTotalImageSize: stateValues.maxTotalImageSize ?? 20,
			historyPreviewCollapsed: stateValues.historyPreviewCollapsed ?? false,
			reasoningBlockCollapsed: stateValues.reasoningBlockCollapsed ?? true,
			enterBehavior: stateValues.enterBehavior ?? "send",
			organizationAllowList,
			customCondensingPrompt: stateValues.customCondensingPrompt,
			codebaseIndexModels: stateValues.codebaseIndexModels ?? EMBEDDING_MODEL_PROFILES,
			codebaseIndexConfig: {
				codebaseIndexEnabled: stateValues.codebaseIndexConfig?.codebaseIndexEnabled ?? false,
				codebaseIndexQdrantUrl:
					stateValues.codebaseIndexConfig?.codebaseIndexQdrantUrl ?? "http://localhost:6333",
				codebaseIndexEmbedderProvider:
					stateValues.codebaseIndexConfig?.codebaseIndexEmbedderProvider ?? "openai",
				codebaseIndexEmbedderBaseUrl: stateValues.codebaseIndexConfig?.codebaseIndexEmbedderBaseUrl ?? "",
				codebaseIndexEmbedderModelId: stateValues.codebaseIndexConfig?.codebaseIndexEmbedderModelId ?? "",
				codebaseIndexEmbedderModelDimension:
					stateValues.codebaseIndexConfig?.codebaseIndexEmbedderModelDimension,
				codebaseIndexOpenAiCompatibleBaseUrl:
					stateValues.codebaseIndexConfig?.codebaseIndexOpenAiCompatibleBaseUrl,
				codebaseIndexOpenAiCompatibleUseFloatEncoding:
					stateValues.codebaseIndexConfig?.codebaseIndexOpenAiCompatibleUseFloatEncoding ?? false,
				codebaseIndexSearchMaxResults: stateValues.codebaseIndexConfig?.codebaseIndexSearchMaxResults,
				codebaseIndexSearchMinScore: stateValues.codebaseIndexConfig?.codebaseIndexSearchMinScore,
				codebaseIndexBedrockRegion: stateValues.codebaseIndexConfig?.codebaseIndexBedrockRegion,
				codebaseIndexBedrockProfile: stateValues.codebaseIndexConfig?.codebaseIndexBedrockProfile,
				codebaseIndexOpenRouterSpecificProvider:
					stateValues.codebaseIndexConfig?.codebaseIndexOpenRouterSpecificProvider,
			},
			profileThresholds: stateValues.profileThresholds ?? {},
			lockApiConfigAcrossModes: this.context.workspaceState.get("lockApiConfigAcrossModes", false),
			roleAssignments: stateValues.roleAssignments,
			includeDiagnosticMessages: stateValues.includeDiagnosticMessages ?? true,
			maxDiagnosticMessages: stateValues.maxDiagnosticMessages ?? 50,
			includeTaskHistoryInEnhance: stateValues.includeTaskHistoryInEnhance ?? true,
			includeCurrentTime: stateValues.includeCurrentTime ?? true,
			includeCurrentCost: stateValues.includeCurrentCost ?? true,
			maxGitStatusFiles: stateValues.maxGitStatusFiles ?? 0,
			imageGenerationProvider: stateValues.imageGenerationProvider,
			openRouterImageApiKey: stateValues.openRouterImageApiKey,
			openRouterImageGenerationSelectedModel: stateValues.openRouterImageGenerationSelectedModel,
		}
	}

	/**
	 * Updates a task in the task history and optionally broadcasts the updated history to the webview.
	 * Now delegates to TaskHistoryStore for per-task file persistence.
	 *
	 * @param item The history item to update or add
	 * @param options.broadcast Whether to broadcast the updated history to the webview (default: true)
	 * @returns The updated task history array
	 */
	async updateTaskHistory(item: HistoryItem, options: { broadcast?: boolean } = {}): Promise<HistoryItem[]> {
		const { broadcast = true } = options

		const history = await this.taskHistoryStore.upsert(item)
		this.recentTasksCache = undefined

		// Broadcast the updated history to the webview if requested.
		// Prefer per-item updates to avoid repeatedly cloning/sending the full history.
		if (broadcast && this.isViewLaunched) {
			const updatedItem = this.taskHistoryStore.get(item.id) ?? item
			await this.postMessageToWebview({ type: "taskHistoryItemUpdated", taskHistoryItem: updatedItem })
		}

		return history
	}

	/**
	 * Schedule a debounced write-through of task history to globalState.
	 * Only used for backward compatibility during the transition period.
	 * Per-task files are authoritative; globalState is the downgrade fallback.
	 */
	private scheduleGlobalStateWriteThrough(): void {
		if (this.globalStateWriteThroughTimer) {
			clearTimeout(this.globalStateWriteThroughTimer)
		}

		this.globalStateWriteThroughTimer = setTimeout(async () => {
			this.globalStateWriteThroughTimer = null
			try {
				const items = this.taskHistoryStore.getAll()
				await this.updateGlobalState("taskHistory", items)
			} catch (err) {
				this.log(
					`[scheduleGlobalStateWriteThrough] Failed: ${err instanceof Error ? err.message : String(err)}`,
				)
			}
		}, ClineProvider.GLOBAL_STATE_WRITE_THROUGH_DEBOUNCE_MS)
	}

	/**
	 * Flush any pending debounced globalState write-through immediately.
	 */
	private flushGlobalStateWriteThrough(): void {
		if (this.globalStateWriteThroughTimer) {
			clearTimeout(this.globalStateWriteThroughTimer)
			this.globalStateWriteThroughTimer = null
		}

		const items = this.taskHistoryStore.getAll()
		this.updateGlobalState("taskHistory", items).catch((err) => {
			this.log(`[flushGlobalStateWriteThrough] Failed: ${err instanceof Error ? err.message : String(err)}`)
		})
	}

	/**
	 * Broadcasts a task history update to the webview.
	 * This sends a lightweight message with just the task history, rather than the full state.
	 * @param history The task history to broadcast (if not provided, reads from the store)
	 */
	public async broadcastTaskHistoryUpdate(history?: HistoryItem[]): Promise<void> {
		if (!this.isViewLaunched) {
			return
		}

		const taskHistory = history ?? this.taskHistoryStore.getAll()

		// Sort and filter the history the same way as getStateToPostToWebview
		const sortedHistory = taskHistory
			.filter((item: HistoryItem) => item.ts && item.task)
			.sort((a: HistoryItem, b: HistoryItem) => b.ts - a.ts)

		await this.postMessageToWebview({
			type: "taskHistoryUpdated",
			taskHistory: sortedHistory,
		})
	}

	// ContextProxy

	// @deprecated - Use `ContextProxy#setValue` instead.
	private async updateGlobalState<K extends keyof GlobalState>(key: K, value: GlobalState[K]) {
		await this.contextProxy.setValue(key, value)
	}

	// @deprecated - Use `ContextProxy#getValue` instead.
	private getGlobalState<K extends keyof GlobalState>(key: K) {
		return this.contextProxy.getValue(key)
	}

	public async setValue<K extends keyof AiCodeOrchestratorSettings>(key: K, value: AiCodeOrchestratorSettings[K]) {
		await this.contextProxy.setValue(key, value)
	}

	public getValue<K extends keyof AiCodeOrchestratorSettings>(key: K) {
		return this.contextProxy.getValue(key)
	}

	public getValues() {
		return this.contextProxy.getValues()
	}

	public async setValues(values: AiCodeOrchestratorSettings) {
		await this.contextProxy.setValues(values)
	}

	// dev

	async resetState() {
		const answer = await vscode.window.showInformationMessage(
			t("common:confirmation.reset_state"),
			{ modal: true },
			t("common:answers.yes"),
		)

		if (answer !== t("common:answers.yes")) {
			return
		}

		await this.contextProxy.resetAllState()
		await this.providerSettingsManager.resetAllConfigs()
		await this.customModesManager.resetCustomModes()
		await this.removeClineFromStack()
		await this.postStateToWebview()
		await this.postMessageToWebview({ type: "action", action: "chatButtonClicked" })
	}

	// logging

	public log(message: string) {
		this.outputChannel.appendLine(message)
	}

	// getters

	public get workspaceTracker(): WorkspaceTracker | undefined {
		return this._workspaceTracker
	}

	get viewLaunched() {
		return this.isViewLaunched
	}

	get messages() {
		return this.getCurrentTask()?.clineMessages || []
	}

	public getMcpHub(): McpHub | undefined {
		return this.mcpHub
	}

	public getSkillsManager(): SkillsManager | undefined {
		return this.skillsManager
	}

	/**
	 * Gets the CodeIndexManager for the current active workspace
	 * @returns CodeIndexManager instance for the current workspace or the default one
	 */
	public getCurrentWorkspaceCodeIndexManager(): CodeIndexManager | undefined {
		return CodeIndexManager.getInstance(this.context)
	}

	/**
	 * Updates the code index status subscription to listen to the current workspace manager
	 */
	private updateCodeIndexStatusSubscription(): void {
		// Get the current workspace manager
		const currentManager = this.getCurrentWorkspaceCodeIndexManager()

		// If the manager hasn't changed, no need to update subscription
		if (currentManager === this.codeIndexManager) {
			return
		}

		// Dispose the old subscription if it exists
		if (this.codeIndexStatusSubscription) {
			this.codeIndexStatusSubscription.dispose()
			this.codeIndexStatusSubscription = undefined
		}

		// Update the current workspace manager reference
		this.codeIndexManager = currentManager

		// Subscribe to the new manager's progress updates if it exists
		if (currentManager) {
			this.codeIndexStatusSubscription = currentManager.onProgressUpdate((update: IndexProgressUpdate) => {
				// Only send updates if this manager is still the current one
				if (currentManager === this.getCurrentWorkspaceCodeIndexManager()) {
					// Get the full status from the manager to ensure we have all fields correctly formatted
					const fullStatus = currentManager.getCurrentStatus()
					this.postMessageToWebview({
						type: "indexingStatusUpdate",
						values: fullStatus,
					})
				}
			})

			if (this.view) {
				this.webviewDisposables.push(this.codeIndexStatusSubscription)
			}

			// Send initial status for the current workspace
			this.postMessageToWebview({
				type: "indexingStatusUpdate",
				values: currentManager.getCurrentStatus(),
			})
		}
	}

	/**
	 * TaskProviderLike
	 */

	public getCurrentTask(): Task | undefined {
		if (this.clineStack.length === 0) {
			return undefined
		}

		return this.clineStack[this.clineStack.length - 1]
	}

	public getRecentTasks(): string[] {
		if (this.recentTasksCache) {
			return this.recentTasksCache
		}

		const history = this.taskHistoryStore.getAll()
		const workspaceTasks: HistoryItem[] = []

		for (const item of history) {
			if (!item.ts || !item.task || item.workspace !== this.cwd) {
				continue
			}

			workspaceTasks.push(item)
		}

		if (workspaceTasks.length === 0) {
			this.recentTasksCache = []
			return this.recentTasksCache
		}

		workspaceTasks.sort((a, b) => b.ts - a.ts)
		let recentTaskIds: string[] = []

		if (workspaceTasks.length >= 100) {
			// If we have at least 100 tasks, return tasks from the last 7 days.
			const sevenDaysAgo = Date.now() - 7 * 24 * 60 * 60 * 1000

			for (const item of workspaceTasks) {
				// Stop when we hit tasks older than 7 days.
				if (item.ts < sevenDaysAgo) {
					break
				}

				recentTaskIds.push(item.id)
			}
		} else {
			// Otherwise, return the most recent 100 tasks (or all if less than 100).
			recentTaskIds = workspaceTasks.slice(0, Math.min(100, workspaceTasks.length)).map((item) => item.id)
		}

		this.recentTasksCache = recentTaskIds
		return this.recentTasksCache
	}

	private async resolveEffectiveApiConfiguration({
		mode,
		baseApiConfiguration,
		state,
		providedConfiguration = {},
		explicitRole,
	}: {
		mode?: string
		baseApiConfiguration: ProviderSettings
		state?: Awaited<ReturnType<ClineProvider["getState"]>>
		providedConfiguration?: AiCodeOrchestratorSettings
		explicitRole?: string
	}): Promise<{ effectiveApiConfiguration: ProviderSettings; isRoleSpecificConfig: boolean }> {
		const snapshot = structuredClone(baseApiConfiguration)
		const hasProvidedModelConfiguration = modelIdKeys.some((key) => providedConfiguration[key] != null)
		if (explicitRole && hasProvidedModelConfiguration) {
			for (const key of modelIdKeys) delete snapshot[key]
			return {
				effectiveApiConfiguration: { ...snapshot, ...structuredClone(providedConfiguration) },
				isRoleSpecificConfig: true,
			}
		}

		const currentState = state ?? (await this.getState())
		const assignments = currentState.roleAssignments?.roles
		const requestedRole = explicitRole ?? mode ?? defaultModeSlug
		const fallbackRole = requestedRole === "orchestrator" ? "orchestrator" : "worker"
		const roleToUse = assignments?.[requestedRole] ? requestedRole : fallbackRole
		const assignment = assignments?.[roleToUse]
		if (!assignment) return { effectiveApiConfiguration: snapshot, isRoleSpecificConfig: false }

		let profile: ProviderSettings & { id?: string; name?: string }
		if (assignment.profileName) {
			try {
				profile = await this.resolveAssignedProfile({
					profileName: assignment.profileName,
					activeProfileName: currentState.currentApiConfigName ?? "default",
					role: roleToUse,
				})
			} catch {
				return { effectiveApiConfiguration: snapshot, isRoleSpecificConfig: false }
			}
		} else {
			profile = baseApiConfiguration
		}
		if (!profile?.apiProvider) return { effectiveApiConfiguration: snapshot, isRoleSpecificConfig: false }

		const route = (await import("@ai-code-orchestrator/types")).resolveModelRoute({
			profileId:
				profile.id ??
				(assignment.profileName ? this.getProviderProfileEntry(assignment.profileName)?.id : undefined) ??
				assignment.profileName ??
				currentState.currentApiConfigName ??
				"default",
			provider: profile.apiProvider,
			primaryModelId: getModelId(profile) ?? "",
			role: roleToUse,
			explicitModelId: assignment.modelId,
			roleModels: profile.profileRoleModelSettings,
		})
		const modelKey =
			profile.apiProvider === "openai"
				? "openAiModelId"
				: modelIdKeysByProvider[profile.apiProvider as keyof typeof modelIdKeysByProvider] || "apiModelId"
		const effectiveApiConfiguration = structuredClone(profile)
		for (const key of modelIdKeys) delete effectiveApiConfiguration[key]
		effectiveApiConfiguration[modelKey] = route.modelId
		return { effectiveApiConfiguration, isRoleSpecificConfig: true }
	}

	// When initializing a new task, (not from history but from a tool command
	// new_task) there is no need to remove the previous task since the new
	// task is a subtask of the previous one, and when it finishes it is removed
	// from the stack and the caller is resumed in this way we can have a chain
	// of tasks, each one being a sub task of the previous one until the main
	// task is finished.
	public async createTask(
		text?: string,
		images?: string[],
		parentTask?: Task,
		options: CreateTaskOptions & {
			workerPermissions?: Task["workerPermissions"]
			orchestrationRoot?: boolean
		} = {},
		configuration: AiCodeOrchestratorSettings = {},
		explicitRole?: string,
	): Promise<Task> {
		if (configuration) {
			await this.setValues(configuration)

			if (configuration.allowedCommands) {
				await vscode.workspace
					.getConfiguration(Package.name)
					.update("allowedCommands", configuration.allowedCommands, vscode.ConfigurationTarget.Global)
			}

			if (configuration.deniedCommands) {
				await vscode.workspace
					.getConfiguration(Package.name)
					.update("deniedCommands", configuration.deniedCommands, vscode.ConfigurationTarget.Global)
			}

			if (configuration.commandExecutionTimeout !== undefined) {
				await vscode.workspace
					.getConfiguration(Package.name)
					.update(
						"commandExecutionTimeout",
						configuration.commandExecutionTimeout,
						vscode.ConfigurationTarget.Global,
					)
			}

			if (configuration.currentApiConfigName) {
				await this.setProviderProfile(configuration.currentApiConfigName)
			}

			// Register custom modes so the CustomModesManager knows about them.
			// setValues writes to global state, but the manager overwrites that
			// when it merges .agent-modes + global settings on refresh.  Persisting
			// via updateCustomMode ensures modes survive the merge cycle.
			if (configuration.customModes?.length) {
				for (const mode of configuration.customModes) {
					await this.customModesManager.updateCustomMode(mode.slug, mode)
				}
			}
		}

		const state = await this.getState()
		const { apiConfiguration, organizationAllowList, enableCheckpoints, checkpointTimeout, experiments } = state
		// Delegated tasks use their explicit role instead of inheriting provider state.
		// The worker fallback prevents an orchestrator parent from recursively spawning itself.
		const requestedTaskMode = parentTask ? (explicitRole ?? configuration.mode) : configuration.mode
		const taskMode =
			parentTask && (!requestedTaskMode || requestedTaskMode === "orchestrator")
				? "worker"
				: (requestedTaskMode ?? state.mode)
		const { effectiveApiConfiguration, isRoleSpecificConfig } = await this.resolveEffectiveApiConfiguration({
			mode: taskMode,
			baseApiConfiguration: apiConfiguration,
			state,
			providedConfiguration: configuration,
			explicitRole,
		})

		// Single-open-task invariant: always enforce for user-initiated top-level tasks
		if (!parentTask) {
			try {
				await this.removeClineFromStack()
			} catch {
				// Non-fatal
			}
		}

		if (!ProfileValidator.isProfileAllowed(effectiveApiConfiguration, organizationAllowList)) {
			throw new OrganizationAllowListViolationError(t("common:errors.violated_organization_allowlist"))
		}

		const willBeOrchestrator = taskMode === "orchestrator"
		console.log("[createTask] Creating task with:", {
			explicitRole,
			taskMode,
			parentTaskId: parentTask?.taskId,
			willBeOrchestrator,
		})

		const task = new Task({
			provider: this,
			apiConfiguration: effectiveApiConfiguration,
			enableCheckpoints,
			checkpointTimeout,
			consecutiveMistakeLimit: apiConfiguration.consecutiveMistakeLimit,
			task: text,
			images,
			experiments,
			rootTask: this.clineStack.length > 0 ? this.clineStack[0] : undefined,
			parentTask,
			taskNumber: this.clineStack.length + 1,
			onCreated: this.taskCreationCallback,
			initialTodos: options.initialTodos,
			// Ensure this task is present in clineStack before startTask() emits
			// its initial state update, so state.currentTaskId is available ASAP.
			startTask: false,
			taskMode,
			orchestrationRoot:
				!parentTask && taskMode === (state.orchestrationSettings?.orchestratorModeSlug ?? "orchestrator"),
			isRoleSpecificConfig,
			...options,
		})

		await this.addClineToStack(task)
		if (options.startTask !== false) {
			task.start().catch((error) => {
				console.error(`[ClineProvider] Unhandled rejection from task.start():`, error)
			})
		}

		this.log(
			`[createTask] ${task.parentTask ? "child" : "parent"} task ${task.taskId}.${task.instanceId} instantiated`,
		)

		return task
	}

	public async cancelTask(
		taskId?: string,
		instanceId?: string,
		bypassValidation = false,
		executionId?: string,
	): Promise<void> {
		const task = this.getChatTask()

		console.log("[cancelTask] received:", {
			messageTaskId: taskId,
			messageInstanceId: instanceId,
			messageExecutionId: executionId,
			currentTaskId: task?.taskId,
			currentInstanceId: task?.instanceId,
			currentExecutionId: task?.lastMessageTs?.toString(),
		})
		console.log("[cancelTask] stack trace:", new Error().stack)

		// STOP-004A: Strict validation - reject if task identity is incomplete or mismatched
		if (!bypassValidation) {
			if (!taskId || !instanceId) {
				console.log("[cancelTask] Rejecting cancel - missing taskId or instanceId", {
					provided: { taskId, instanceId, executionId },
				})
				return
			}

			if (!task) {
				console.log("[cancelTask] Rejecting cancel - no current task", {
					provided: { taskId, instanceId, executionId },
				})
				return
			}

			if (taskId !== task.taskId || instanceId !== task.instanceId) {
				console.log("[cancelTask] Rejecting cancel - task identity mismatch", {
					provided: { taskId, instanceId, executionId },
					current: {
						currentTaskId: task.taskId,
						currentInstanceId: task.instanceId,
						currentExecutionId: task.lastMessageTs?.toString(),
					},
				})
				return
			}

			// The executionId is informational only. taskId + instanceId already
			// uniquely identify the running task instance (a rehydrated or
			// delegated task always gets a new instanceId), whereas
			// task.lastMessageTs changes with every say/ask. Comparing the two
			// silently dropped legitimate Stop clicks as soon as the model emitted
			// anything after the request started.
			const currentExecutionId = task.lastMessageTs?.toString()
			if (executionId !== undefined && currentExecutionId !== undefined && executionId !== currentExecutionId) {
				console.log("[cancelTask] executionId differs from lastMessageTs; cancelling anyway", {
					provided: { taskId, instanceId, executionId },
					current: { currentTaskId: task.taskId, currentInstanceId: task.instanceId, currentExecutionId },
				})
			}
		}

		if (!task) {
			return
		}

		const overview = this.getWorkerOverview()
		if (overview && !["completed", "failed", "canceled"].includes(overview.status)) {
			await this.orchestrationService?.cancel(overview.runId, task.taskId)
			return
		}

		// Stop must work at any point of the task loop: while waiting for the
		// first chunk, while streaming, while executing tools/commands, or between
		// API requests. Previously cancels were ignored when no HTTP request was
		// in flight, which made the Stop button unreliable during tool execution.
		console.log(
			`[cancelTask] state: isStreaming=${task.isStreaming}, ` +
				`isWaitingForFirstChunk=${task.isWaitingForFirstChunk}, ` +
				`hasAbortController=${task.currentRequestAbortController !== undefined}`,
		)

		console.log(`[cancelTask] cancelling task ${task.taskId}.${task.instanceId}`)

		let historyItem: HistoryItem | undefined
		try {
			const history = await this.getTaskWithId(task.taskId)
			historyItem = history.historyItem
		} catch (error) {
			// During task startup there is a short window where currentTask exists
			// but task history has not been persisted yet. Cancelling should still
			// abort safely; we just skip post-cancel rehydration in that case.
			if (error instanceof Error && error.message === "Task not found") {
				this.log(`[cancelTask] task history missing for ${task.taskId}; skipping rehydrate`)
			} else {
				throw error
			}
		}

		// Preserve parent and root task information for history item.
		const rootTask = task.rootTask
		const parentTask = task.parentTask

		// Mark this as a user-initiated cancellation so provider-only rehydration can occur
		task.abortReason = "user_cancelled"

		// Capture the current instance to detect if rehydrate already occurred elsewhere
		const originalInstanceId = task.instanceId

		// Immediately cancel the underlying HTTP request if one is in progress
		// This ensures the stream fails quickly rather than waiting for network timeout
		task.cancelCurrentRequest()

		// Begin abort with abandoned flag (non-blocking)
		// IMPORTANT: Use abortTask(true) instead of setting abandoned directly
		// to ensure proper flag management and avoid silent errors in catch blocks
		task.abortTask(true)

		await pWaitFor(
			() =>
				this.getCurrentTask()! === undefined ||
				this.getCurrentTask()!.isStreaming === false ||
				this.getCurrentTask()!.didFinishAbortingStream ||
				// If only the first chunk is processed, then there's no
				// need to wait for graceful abort (closes edits, browser,
				// etc).
				this.getCurrentTask()!.isWaitingForFirstChunk,
			{
				timeout: 3_000,
			},
		).catch(() => {
			console.error("Failed to abort task")
		})

		// Defensive safeguard: if current instance already changed, skip rehydrate
		const current = this.getCurrentTask()
		if (current && current.instanceId !== originalInstanceId) {
			this.log(
				`[cancelTask] Skipping rehydrate: current instance ${current.instanceId} != original ${originalInstanceId}`,
			)
			return
		}

		// Final race check before rehydrate to avoid duplicate rehydration
		{
			const currentAfterCheck = this.getCurrentTask()
			if (currentAfterCheck && currentAfterCheck.instanceId !== originalInstanceId) {
				this.log(
					`[cancelTask] Skipping rehydrate after final check: current instance ${currentAfterCheck.instanceId} != original ${originalInstanceId}`,
				)
				return
			}
		}

		if (!historyItem) {
			return
		}

		// Clears task again, so we need to abortTask manually above.
		await this.createTaskWithHistoryItem({ ...historyItem, rootTask, parentTask })
	}

	// Clear the current task without treating it as a subtask.
	// This is used when the user cancels a task that is not a subtask.
	// Drains the entire clineStack (LIFO), not just the top entry, so a single
	// "New Task"/"+" click always lands on the home screen instead of peeling
	// off one stack level per click. In-flight deduplication mirrors the
	// pattern used by reopenParentFromDelegation().
	public clearTask(): Promise<void> {
		if (this.clearTaskInFlight) {
			return this.clearTaskInFlight
		}

		const promise = this.clearTaskImpl().finally(() => {
			this.clearTaskInFlight = undefined
		})
		this.clearTaskInFlight = promise
		return promise
	}

	private async clearTaskImpl(): Promise<void> {
		// TODO: The `length + 1` cap prevents an infinite loop but does not guarantee
		// an empty stack. If a task is pushed back during the drain (re-entrant
		// rehydrate from onTaskAborted, or a concurrent delegation), the stack can
		// still be non-empty when the loop exits. Consider asserting
		// `clineStack.length === 0` after the loop and logging the invariant
		// violation, plus an `isClearingTaskStack` flag to suppress rehydrate while
		// draining.
		// Snapshot the length as an iteration limit so a concurrent push (e.g. a
		// racing delegation) cannot turn this into an infinite loop.
		const limit = this.clineStack.length + 1

		for (let i = 0; i < limit && this.clineStack.length > 0; i++) {
			const task = this.clineStack[this.clineStack.length - 1]
			this.log(`[clearTask] clearing task ${task.taskId}.${task.instanceId}`)
			await this.removeClineFromStack()
		}
	}

	public resumeTask(taskId: string): void {
		// Use the existing showTaskWithId method which handles both current and
		// historical tasks.
		this.showTaskWithId(taskId).catch((error) => {
			this.log(`Failed to resume task ${taskId}: ${error.message}`)
		})
	}

	// Modes

	public async getModes(): Promise<{ slug: string; name: string }[]> {
		try {
			const customModes = await this.customModesManager.getCustomModes()
			return [...DEFAULT_MODES, ...customModes].map(({ slug, name }) => ({ slug, name }))
		} catch (error) {
			return DEFAULT_MODES.map(({ slug, name }) => ({ slug, name }))
		}
	}

	public async getMode(): Promise<string> {
		const { mode } = await this.getState()
		return mode
	}

	public async setMode(mode: string): Promise<void> {
		await this.setValues({ mode })
	}

	// Provider Profiles

	public async getProviderProfiles(): Promise<{ name: string; provider?: string }[]> {
		const { listApiConfigMeta = [] } = await this.getState()
		return listApiConfigMeta.map((profile) => ({ name: profile.name, provider: profile.apiProvider }))
	}

	public async getProviderProfile(): Promise<string> {
		const { currentApiConfigName = "default" } = await this.getState()
		return currentApiConfigName
	}

	public async setProviderProfile(name: string): Promise<void> {
		await this.activateProviderProfile({ name }, { syncGlobalProviderState: true })
	}

	public get cwd() {
		return this.currentWorkspacePath || getWorkspacePath()
	}

	/**
	 * Delegate parent task and open child task.
	 *
	 * - Enforce single-open invariant
	 * - Persist parent delegation metadata
	 * - Emit TaskDelegated (task-level; API forwards to provider/bridge)
	 * - Pause parent in place (isPaused = true, stays in clineStack) and push child
	 *   so the resulting stack is [parent(paused), child]; switch mode to child's mode
	 */
	public async delegateParentAndOpenChild(params: {
		parentTaskId: string
		message: string
		initialTodos: TodoItem[]
		mode: string
		workspacePath?: string
		configuration?: AiCodeOrchestratorSettings
		explicitRole?: string
		workerPermissions?: Task["workerPermissions"]
	}): Promise<Task> {
		const { parentTaskId, message, initialTodos, mode, workspacePath, configuration, explicitRole } = params
		// Check that parent is not already in the delegation process
		if (this.delegationInProgress.has(parentTaskId)) {
			throw new Error(`[delegateParentAndOpenChild] Parent ${parentTaskId} is already delegating`)
		}
		this.delegationInProgress.add(parentTaskId)

		try {
			// Metadata-driven delegation is always enabled

			// 1) Get parent (must be current task) and capture authoritative snapshot
			const parent = this.getCurrentTask()
			if (!parent) {
				throw new Error("[delegateParentAndOpenChild] No current task")
			}
			if (parent.taskId !== parentTaskId) {
				throw new Error(
					`[delegateParentAndOpenChild] Parent mismatch: expected ${parentTaskId}, current ${parent.taskId}`,
				)
			}

			// Normalize legacy/re-hydrated providers before taking the snapshot. A current task
			// without a stack entry cannot safely transition to a child while preserving the
			// single-open-task invariant.
			if (!Array.isArray(this.clineStack)) {
				this.clineStack = [parent]
			}

			// Capture authoritative parent state and the exact stack topology before any mutation.
			// A failed remove may have popped the task or partially changed provider state.
			const parentRuntimeState = {
				abort: parent.abort,
				abandoned: parent.abandoned,
				abortReason: parent.abortReason,
				didFinishAbortingStream: parent.didFinishAbortingStream,
			}
			const parentStack = this.clineStack.slice()
			const parentStackIndex = parentStack.lastIndexOf(parent)
			const parentConfiguration = parent.apiConfiguration ? structuredClone(parent.apiConfiguration) : undefined
			const state = await this.getState()
			const parentSnapshot = {
				mode: state.mode,
				apiConfigName: state.currentApiConfigName,
				modelId: parentConfiguration ? getModelId(parentConfiguration) : undefined,
				capturedAt: Date.now(),
			}
			this.log(
				`[delegateParentAndOpenChild] Captured parent snapshot: mode=${parentSnapshot.mode}, ` +
					`apiConfigName=${parentSnapshot.apiConfigName}, modelId=${parentSnapshot.modelId}`,
			)
			// 2) Flush pending tool results to API history BEFORE disposing the parent.
			//    This is critical: when tools are called before new_task,
			//    their tool_result blocks are in userMessageContent but not yet saved to API history.
			//    If we don't flush them, the parent's API conversation will be incomplete and
			//    cause 400 errors when resumed (missing tool_result for tool_use blocks).
			//
			//    NOTE: We do NOT pass the assistant message here because the assistant message
			//    is already added to apiConversationHistory by the normal flow in
			//    recursivelyMakeClineRequests BEFORE tools start executing. We only need to
			//    flush the pending user message with tool_results.
			try {
				const flushSuccess = await parent.flushPendingToolResultsToHistory()

				if (!flushSuccess) {
					console.warn(`[delegateParentAndOpenChild] Flush failed for parent ${parentTaskId}, retrying...`)
					const retrySuccess = await parent.retrySaveApiConversationHistory()

					if (!retrySuccess) {
						console.error(
							`[delegateParentAndOpenChild] CRITICAL: Parent ${parentTaskId} API history not persisted to disk. Child return may produce stale state.`,
						)
						vscode.window.showWarningMessage(
							"Warning: Parent task state could not be saved. The parent task may lose recent context when resumed.",
						)
					}
				}
			} catch (error) {
				this.log(
					`[delegateParentAndOpenChild] Error flushing pending tool results (non-fatal): ${
						error instanceof Error ? error.message : String(error)
					}`,
				)
			}

			// 3) CRITICAL FIX: Pause parent instead of disposing to preserve instance identity
			//    During delegation, the parent should remain in clineStack with isPaused=true.
			//    This prevents creating a new instance when resuming, which would lose all flags
			//    (userMessageContentReady, completionStatus, etc.) and cause task resurrection.
			console.log(
				`[DELEGATION_PAUSE] Pausing parent task ${parentTaskId}.${parent.instanceId} instead of disposing`,
			)
			parent.isPaused = true

			// NOTE: We do NOT call removeClineFromStack here because:
			// 1. It would dispose the parent and set abort=true, abandoned=true
			// 2. recursivelyMakeClineRequests would still be running in background
			// 3. When child completes, provider would create NEW instance (different instanceId)
			// 4. New instance doesn't have userMessageContentReady=true → resurrection

			// Parent remains in clineStack with isPaused=true, preserving all state.
			// The stack is now [parent(paused)]; the child pushed below yields [parent(paused), child].

			// 4) Create child (parent reference preserved for lineage)
			// Pass initialStatus: "active" to ensure the child task's historyItem is created
			// with status from the start, avoiding race conditions where the task might
			// call attempt_completion before status is persisted separately.
			//
			// Pass startTask: false to prevent the child from beginning its task loop
			// (and writing to globalState via saveClineMessages → updateTaskHistory)
			// before we persist the parent's delegation metadata in step 5.
			// Without this, the child's fire-and-forget startTask() races with step 5,
			// and the last writer to globalState overwrites the other's changes—
			// causing the parent's delegation fields to be lost.
			let child: Task
			try {
				child = await this.createTask(
					message,
					undefined,
					parent as any,
					{
						initialTodos,
						initialStatus: "active",
						startTask: false,
						workspacePath,
						...(params.workerPermissions && { workerPermissions: params.workerPermissions }),
					},
					configuration,
					explicitRole,
				)
			} catch (error) {
				// Restore the parent when child creation fails so delegation is atomic.
				;(parent as any).abort = parentRuntimeState.abort
				;(parent as any).abandoned = parentRuntimeState.abandoned
				;(parent as any).abortReason = parentRuntimeState.abortReason
				;(parent as any).didFinishAbortingStream = parentRuntimeState.didFinishAbortingStream
				if (this.clineStack.length === 0) {
					this.clineStack.push(parent)
				}
				try {
					await this.updateGlobalState("mode", parentSnapshot.mode)
				} catch {
					this.log(`[delegateParentAndOpenChild] Failed to restore parent mode after child creation failure`)
				}
				throw error
			}

			// 4) Add child to stack BEFORE mode switch to ensure getCurrentTask() returns child
			//    This is critical: handleModeSwitch → setDefaultMode → getCurrentTask() must see the child
			//    so that switchRuntimeMode can be called on the child task.
			this.clineStack.push(child)

			// 5) Switch provider mode to child's requested mode NOW that child is in stack
			//    This ensures getCurrentTask() returns child, allowing switchRuntimeMode to work correctly.
			try {
				await this.handleModeSwitch(mode as any)
			} catch (e) {
				const errorMsg = `Failed to switch to child mode '${mode}': ${(e as Error)?.message ?? String(e)}`
				this.log(`[delegateParentAndOpenChild] ${errorMsg}`)

				// Remove child from stack since mode switch failed
				const childIndex = this.clineStack.indexOf(child)
				if (childIndex >= 0) {
					this.clineStack.splice(childIndex, 1)
				}

				// Restore parent
				;(parent as any).abort = parentRuntimeState.abort
				;(parent as any).abandoned = parentRuntimeState.abandoned
				;(parent as any).abortReason = parentRuntimeState.abortReason
				;(parent as any).didFinishAbortingStream = parentRuntimeState.didFinishAbortingStream
				if (this.clineStack.length === 0) this.clineStack.push(parent)

				// Abort child
				try {
					await child.abortTask(true)
				} catch (abortErr) {
					this.log(
						`[delegateParentAndOpenChild] Failed to abort child after mode switch failure: ${
							(abortErr as Error)?.message ?? String(abortErr)
						}`,
					)
				}

				throw new Error(`[delegateParentAndOpenChild] ${errorMsg}`)
			}

			// 6) Persist parent delegation metadata WITH snapshot BEFORE the child starts writing.
			//    Snapshot persistence is CRITICAL: child must not start if this fails.
			//    Use atomic parent-child link update to ensure consistency.
			try {
				const { historyItem: parentHistory } = await this.getTaskWithId(parentTaskId)
				// The child is intentionally unstarted, so it has not saved its first chat row yet.

				const childIds = Array.from(new Set([...(parentHistory.childIds ?? []), child.taskId]))

				await this.taskHistoryStore.updateParentChildLinks({
					parentId: parentTaskId,
					parentUpdate: {
						status: "delegated",
						delegatedToId: child.taskId,
						awaitingChildId: child.taskId,
						childIds,
						parentSnapshot,
					},
					childId: child.taskId,
					initialChild: {
						id: child.taskId,
						number: child.taskNumber,
						task: message,
						ts: Date.now(),
						rootTaskId: child.rootTaskId,
						parentTaskId,
						status: "active",
						mode,
						workspace: child.cwd,
						tokensIn: 0,
						tokensOut: 0,
						totalCost: 0,
					},
					childUpdate: {
						parentTaskId,
					},
				})
			} catch (err) {
				const errorMsg = `Failed to persist parent delegation metadata with snapshot: ${
					(err as Error)?.message ?? String(err)
				}`
				this.log(`[delegateParentAndOpenChild] CRITICAL: ${errorMsg}`)

				// CRITICAL: Child cannot start if snapshot persistence failed.
				// Abort the child and restore the parent to maintain consistency.
				try {
					await child.abortTask(true)
				} catch (abortErr) {
					this.log(
						`[delegateParentAndOpenChild] Failed to abort child after metadata failure: ${
							(abortErr as Error)?.message ?? String(abortErr)
						}`,
					)
				}

				// Restore the parent so delegation is atomic.
				;(parent as any).abort = parentRuntimeState.abort
				;(parent as any).abandoned = parentRuntimeState.abandoned
				;(parent as any).abortReason = parentRuntimeState.abortReason
				;(parent as any).didFinishAbortingStream = parentRuntimeState.didFinishAbortingStream
				if (this.clineStack.length === 0) {
					this.clineStack.push(parent)
				}
				try {
					await this.updateGlobalState("mode", parentSnapshot.mode)
					const originalHistory = await this.getTaskWithId(parentTaskId)
					await this.updateTaskHistory({
						...originalHistory.historyItem,
						status: parentRuntimeState.abandoned ? "active" : originalHistory.historyItem.status,
						delegatedToId: undefined,
						awaitingChildId: undefined,
						parentSnapshot: undefined,
					})
				} catch (rollbackError) {
					this.log(`[delegateParentAndOpenChild] Failed to persist rollback: ${String(rollbackError)}`)
				}

				throw new Error(`[delegateParentAndOpenChild] ${errorMsg}`)
			}

			// 7) Start the child task now that parent metadata WITH SNAPSHOT is safely persisted,
			//    child is in the stack, and mode has been switched.
			try {
				await child.start()

				// Critical: explicitly synchronize frontend with new active subtask
				// so that messageUpdated works correctly
				await this.postStateToWebview()
			} catch (startErr) {
				const errorMsg = `Failed to start child task: ${(startErr as Error)?.message ?? String(startErr)}`
				this.log(`[delegateParentAndOpenChild] CRITICAL: ${errorMsg}`)

				// CRITICAL: Rollback parent delegation metadata if child start fails.
				try {
					await child.abortTask(true)
				} catch (abortErr) {
					this.log(
						`[delegateParentAndOpenChild] Failed to abort child after start failure: ${
							(abortErr as Error)?.message ?? String(abortErr)
						}`,
					)
				}

				// Remove child from stack (it was added before start() call)
				const childIndex = this.clineStack.indexOf(child)
				if (childIndex >= 0) {
					this.clineStack.splice(childIndex, 1)
				}

				// Restore the parent so delegation is atomic.
				;(parent as any).abort = parentRuntimeState.abort
				;(parent as any).abandoned = parentRuntimeState.abandoned
				;(parent as any).abortReason = parentRuntimeState.abortReason
				;(parent as any).didFinishAbortingStream = parentRuntimeState.didFinishAbortingStream
				// Parent was never removed from clineStack (pause-based delegation keeps it
				// there with isPaused=true). Only push it back if it is somehow absent, so
				// restoration is idempotent and never duplicates the parent entry.
				if (!this.clineStack.includes(parent)) {
					this.clineStack.push(parent)
				}
				// Symmetric with the pause set at delegation start (see isPaused = true above):
				// unpause the parent so it becomes active again after the failed delegation.
				parent.isPaused = false
				try {
					await this.updateGlobalState("mode", parentSnapshot.mode)
					const originalHistory = await this.getTaskWithId(parentTaskId)
					await this.updateTaskHistory({
						...originalHistory.historyItem,
						status: parentRuntimeState.abandoned ? "active" : originalHistory.historyItem.status,
						delegatedToId: undefined,
						awaitingChildId: undefined,
						parentSnapshot: undefined,
					})

					// Explicitly notify UI about returning to parent task after error
					await parent.resumeAfterDelegation()
					await this.postStateToWebview()
				} catch (rollbackError) {
					this.log(
						`[delegateParentAndOpenChild] Failed to persist rollback after start failure: ${String(rollbackError)}`,
					)
				}

				throw new Error(`[delegateParentAndOpenChild] ${errorMsg}`)
			}

			// Note: child.start() is now awaited. The child task will handle
			// its own errors internally via its own .catch() handler in start().

			// 7) Emit TaskDelegated (provider-level)
			try {
				this.log(`[delegateParentAndOpenChild] About to emit TaskDelegated event`)
				this.log(`[delegateParentAndOpenChild] Parent: ${parentTaskId}, Child: ${child.taskId}`)
				this.emit(AiCodeOrchestratorEventName.TaskDelegated, parentTaskId, child.taskId)
				this.log(`[delegateParentAndOpenChild] TaskDelegated event emitted`)
			} catch {
				// non-fatal
			}

			return child
		} finally {
			this.delegationInProgress.delete(parentTaskId)
		}
	}

	/** Reopen a delegated parent at most once, even if completion signals race. */
	public reopenParentFromDelegation(params: {
		parentTaskId: string
		childTaskId: string
		completionResultSummary: string
	}): Promise<void> {
		const inFlight =
			this.delegationResumeInFlight ?? new Map<string, { childTaskId: string; promise: Promise<void> }>()
		;(this as any).delegationResumeInFlight = inFlight
		const existing = inFlight.get(params.parentTaskId)
		if (existing) {
			if (existing.childTaskId === params.childTaskId) return existing.promise

			// A parent can be delegated again immediately after the first child resumes it.
			// Do not turn that legitimate hand-off into a hard failure: serialize the
			// second completion, then re-read durable markers in the implementation.
			return existing.promise.then(() => this.reopenParentFromDelegation(params))
		}
		const promise = ClineProvider.prototype.reopenParentFromDelegationImpl.call(this, params).finally(() => {
			if (inFlight.get(params.parentTaskId)?.promise === promise) inFlight.delete(params.parentTaskId)
		})
		inFlight.set(params.parentTaskId, { childTaskId: params.childTaskId, promise })
		return promise
	}

	private async reopenParentFromDelegationImpl(params: {
		parentTaskId: string
		childTaskId: string
		completionResultSummary: string
	}): Promise<void> {
		const { parentTaskId, childTaskId, completionResultSummary } = params
		const globalStoragePath = this.contextProxy.globalStorageUri.fsPath

		console.log(
			`[DELEGATION_RESUME] reopenParentFromDelegationImpl called: parentTaskId=${parentTaskId}, childTaskId=${childTaskId}`,
		)

		// Re-check persisted markers before any message, task, or event mutation.
		const { historyItem } = await this.getTaskWithId(parentTaskId)
		if (historyItem.awaitingChildId !== undefined && historyItem.awaitingChildId !== childTaskId) {
			throw new Error(
				`[reopenParentFromDelegation] Parent ${parentTaskId} awaits child ${historyItem.awaitingChildId}; received ${childTaskId}`,
			)
		}
		const isConfirmedDuplicate =
			historyItem.awaitingChildId === undefined &&
			historyItem.delegatedToId === undefined &&
			historyItem.completedByChildId === childTaskId &&
			historyItem.delegationResumePhase === "resumed"
		if (isConfirmedDuplicate) return
		if (
			historyItem.awaitingChildId === undefined &&
			historyItem.delegatedToId === undefined &&
			historyItem.completedByChildId !== undefined &&
			historyItem.delegationResumePhase === undefined
		) {
			throw new Error(
				`[reopenParentFromDelegation] Parent ${parentTaskId} has already completed child ${historyItem.completedByChildId}; received ${childTaskId}`,
			)
		}

		// 1a) Extract authoritative parent snapshot if present.
		//     This snapshot was captured at delegation time and takes priority over
		//     stale global state or history fields that may have changed since delegation.
		const parentSnapshot = historyItem.parentSnapshot
		if (parentSnapshot) {
			this.log(
				`[reopenParentFromDelegation] Using authoritative parent snapshot: mode=${parentSnapshot.mode}, ` +
					`apiConfigName=${parentSnapshot.apiConfigName}, modelId=${parentSnapshot.modelId}, ` +
					`capturedAt=${new Date(parentSnapshot.capturedAt).toISOString()}`,
			)
		} else {
			this.log?.(
				`[reopenParentFromDelegation] No parent snapshot found for ${parentTaskId}. ` +
					`Falling back to legacy history fields (mode=${historyItem.mode}, apiConfigName=${historyItem.apiConfigName}).`,
			)
		}

		// Strict delegation preflight must complete before any transcript write or
		// task replacement. Ordinary history restoration keeps its legacy fallback.
		if (parentSnapshot) {
			try {
				const customModes = await this.customModesManager.getCustomModes()
				if (getModeBySlug(parentSnapshot.mode, customModes) === undefined) {
					throw new Error(`Mode '${parentSnapshot.mode}' from snapshot no longer exists`)
				}
				if (parentSnapshot.apiConfigName) {
					const profiles = await this.providerSettingsManager.listConfig()
					if (!profiles.some(({ name }) => name === parentSnapshot.apiConfigName)) {
						throw new Error(
							`Provider profile '${parentSnapshot.apiConfigName}' from snapshot no longer exists`,
						)
					}
					const profile = await this.providerSettingsManager.getProfile({
						name: parentSnapshot.apiConfigName,
					})
					if (!profile?.apiProvider)
						throw new Error(`Provider profile '${parentSnapshot.apiConfigName}' is incomplete`)
				}
			} catch (err) {
				throw new Error(
					`Failed to restore parent state from snapshot: ${(err as Error)?.message ?? String(err)}`,
				)
			}
		}

		const recoveryPhase = historyItem.delegationResumePhase
		const hasDurableResult = historyItem.completedByChildId === childTaskId && recoveryPhase !== undefined
		let parentClineMessages: ClineMessage[] = []
		try {
			parentClineMessages = await readTaskMessages({
				taskId: parentTaskId,
				globalStoragePath,
			})
		} catch {
			parentClineMessages = []
		}

		let parentApiMessages: any[] = []
		try {
			parentApiMessages = (await readApiMessages({
				taskId: parentTaskId,
				globalStoragePath,
			})) as any[]
		} catch {
			parentApiMessages = []
		}

		// 2) Inject synthetic records: UI subtask_result and update API tool_result
		const ts = Date.now()

		// Defensive: ensure arrays
		if (!Array.isArray(parentClineMessages)) parentClineMessages = []
		if (!Array.isArray(parentApiMessages)) parentApiMessages = []

		const subtaskUiMessage: ClineMessage = {
			type: "say",
			say: "subtask_result",
			text: completionResultSummary,
			ts,
			childTaskId,
		}
		if (!hasDurableResult) {
			// Link the newTask ask that spawned this child (the latest one since the
			// previous subtask result) so the UI can open the exact child task.
			for (let i = parentClineMessages.length - 1; i >= 0; i--) {
				const candidate = parentClineMessages[i]
				if (candidate.say === "subtask_result") break
				if (candidate.type === "ask" && candidate.ask === "tool" && !candidate.childTaskId) {
					const tool = safeJsonParse<{ tool?: string }>(candidate.text)
					if (tool?.tool === "newTask") {
						candidate.childTaskId = childTaskId
						break
					}
				}
			}
			parentClineMessages.push(subtaskUiMessage)
			await saveTaskMessages({ messages: parentClineMessages, taskId: parentTaskId, globalStoragePath })
		}

		// Find the tool_use_id from the last assistant message's new_task tool_use
		let toolUseId: string | undefined
		for (let i = parentApiMessages.length - 1; i >= 0; i--) {
			const msg = parentApiMessages[i]
			if (msg.role === "assistant" && Array.isArray(msg.content)) {
				for (const block of msg.content) {
					if (block.type === "tool_use" && block.name === "new_task") {
						toolUseId = block.id
						break
					}
				}
				if (toolUseId) break
			}
		}

		// Preferred: if the parent history contains the native tool_use for new_task,
		// inject a matching tool_result for the Anthropic message contract:
		// user → assistant (tool_use) → user (tool_result)
		if (toolUseId) {
			// Check if the last message is already a user message with a tool_result for this tool_use_id
			// (in case this is a retry or the history was already updated)
			const lastMsg = parentApiMessages[parentApiMessages.length - 1]
			let alreadyHasToolResult = false
			if (lastMsg?.role === "user" && Array.isArray(lastMsg.content)) {
				for (const block of lastMsg.content) {
					if (block.type === "tool_result" && block.tool_use_id === toolUseId) {
						// Update the existing tool_result content
						block.content = `Subtask ${childTaskId} completed.\n\nResult:\n${completionResultSummary}`
						alreadyHasToolResult = true
						break
					}
				}
			}

			// If no existing tool_result found, create a NEW user message with the tool_result
			if (!alreadyHasToolResult) {
				parentApiMessages.push({
					role: "user",
					content: [
						{
							type: "tool_result" as const,
							tool_use_id: toolUseId,
							content: `Subtask ${childTaskId} completed.\n\nResult:\n${completionResultSummary}`,
						},
					],
					ts,
				})
			}

			// Validate the newly injected tool_result against the preceding assistant message.
			// This ensures the tool_result's tool_use_id matches a tool_use in the immediately
			// preceding assistant message (Anthropic API requirement).
			const lastMessage = parentApiMessages[parentApiMessages.length - 1]
			if (lastMessage?.role === "user") {
				const validatedMessage = validateAndFixToolResultIds(lastMessage, parentApiMessages.slice(0, -1))
				parentApiMessages[parentApiMessages.length - 1] = validatedMessage
			}
		} else {
			// If there is no corresponding tool_use in the parent API history, we cannot emit a
			// tool_result. Fall back to a plain user text note so the parent can still resume.
			parentApiMessages.push({
				role: "user",
				content: [
					{
						type: "text" as const,
						text: `Subtask ${childTaskId} completed.\n\nResult:\n${completionResultSummary}`,
					},
				],
				ts,
			})
		}

		if (!hasDurableResult)
			await saveApiMessages({ messages: parentApiMessages as any, taskId: parentTaskId, globalStoragePath })

		// 3) Prepare the complete parent marker set in memory. The snapshot is
		// intentionally preserved for future recovery and auditability.
		const childIds = Array.from(new Set([...(historyItem.childIds ?? []), childTaskId]))
		const updatedHistory: typeof historyItem = {
			...historyItem,
			mode: parentSnapshot?.mode ?? historyItem.mode,
			apiConfigName: parentSnapshot?.apiConfigName ?? historyItem.apiConfigName,
			status: "active",
			modelId: parentSnapshot?.modelId ?? historyItem.modelId,
			completedByChildId: childTaskId,
			completionResultSummary,
			delegationResumePhase: hasDurableResult ? recoveryPhase : "pending",
			awaitingChildId: undefined,
			delegatedToId: undefined,
			childIds,
		}
		// 6) Apply the already-validated runtime selection, then build a stopped
		// replacement. No task loop can start before the durable marker commit.
		if (parentSnapshot) {
			await this.updateGlobalState("mode", parentSnapshot.mode)
			if (parentSnapshot.apiConfigName) {
				await this.activateProviderProfile(
					{ name: parentSnapshot.apiConfigName },
					{
						persistModeConfig: false,
						persistTaskHistory: false,
						syncGlobalProviderState: false,
					},
				)
			}
		}

		// Commit the durable result before replacing the live child. Retries reuse this
		// marker and therefore do not append transcript records again.
		try {
			if (!hasDurableResult) await this.updateTaskHistory(updatedHistory)
		} catch (err) {
			this.log(
				`[reopenParentFromDelegation] Parent commit failed; delegated state remains recoverable: ${(err as Error)?.message ?? String(err)}`,
			)
			throw err
		}

		// A failed resume must not start a second loop in this process. Keep the
		// already-created runtime task available for the next retry.
		const resumeTasks =
			this.delegationResumeTasks ??
			new Map<string, { childTaskId: string; task: Task; runtimeResumed: boolean }>()
		;(this as any).delegationResumeTasks = resumeTasks
		let runtimeResume = resumeTasks.get(parentTaskId)
		if (runtimeResume?.childTaskId !== childTaskId) runtimeResume = undefined
		let parentInstance = runtimeResume?.task

		// 6) Reopen the parent from history as the sole active task
		//    IMPORTANT: startTask=false to suppress resume-from-history ask scheduling
		//    The mode/profile have already been restored from snapshot above, so
		//    createTaskWithHistoryItem will use the correct runtime state.
		try {
			if (!parentInstance) {
				parentInstance = await this.createTaskWithHistoryItem(
					{ ...updatedHistory, delegationResumePhase: "pending" },
					{
						startTask: false,
						strictProfileRestore: !!parentSnapshot,
					},
				)
				runtimeResume = { childTaskId, task: parentInstance, runtimeResumed: false }
				resumeTasks.set(parentTaskId, runtimeResume)
			}

			// CRITICAL FIX: Replace paused parent in clineStack with the new resumed instance
			// The old parent was paused during delegation (isPaused=true) and remains in the stack.
			// We must replace it with the new instance to ensure the active task loop operates
			// on the correct instance with proper state restoration.
			const parentStackIndex = this.clineStack.findIndex((t) => t.taskId === parentTaskId)
			if (parentStackIndex !== -1) {
				const oldParent = this.clineStack[parentStackIndex]
				console.log(
					`[DELEGATION_RESUME] Replacing paused parent ${parentTaskId}.${oldParent.instanceId} ` +
						`in stack with resumed instance ${parentInstance.instanceId}`,
				)

				// Clean up old instance
				try {
					const cleanupFunctions = this.taskEventListeners.get(oldParent)
					if (cleanupFunctions) {
						cleanupFunctions.forEach((cleanup) => cleanup())
						this.taskEventListeners.delete(oldParent)
					}
				} catch (err) {
					this.log(
						`[DELEGATION_RESUME] Non-fatal: Failed to cleanup old parent listeners: ${
							(err as Error)?.message ?? String(err)
						}`,
					)
				}

				// Replace in stack
				this.clineStack[parentStackIndex] = parentInstance
				parentInstance.emit(AiCodeOrchestratorEventName.TaskFocused)

				// Set up event listeners for new instance
				await this.performPreparationTasks(parentInstance)
			} else {
				// Parent not in stack - add it (fallback, should not happen normally)
				console.log(`[DELEGATION_RESUME] Parent ${parentTaskId} not found in stack, adding resumed instance`)
				await this.addClineToStack(parentInstance)
			}
		} catch (err) {
			const errorMsg = `Failed to reopen parent task ${parentTaskId}: ${(err as Error)?.message ?? String(err)}`
			this.log(`[reopenParentFromDelegation] CRITICAL: ${errorMsg}`)
			throw new Error(`[reopenParentFromDelegation] ${errorMsg}`)
		}

		// 7) Inject restored histories into the in-memory instance before resuming
		if (parentInstance) {
			try {
				await parentInstance.overwriteClineMessages(parentClineMessages)
			} catch {
				// non-fatal
			}
			try {
				await parentInstance.overwriteApiConversationHistory(parentApiMessages as any)
			} catch {
				// non-fatal
			}
		}

		// Keep the durable marker pending until resume succeeds. The in-memory
		// runtime marker below still prevents a second loop if the first loop
		// started before its promise rejected.
		try {
			if (!runtimeResume?.runtimeResumed) {
				// Set before calling: the loop may have started before its promise rejects.
				if (runtimeResume) runtimeResume.runtimeResumed = true
				await parentInstance?.resumeAfterDelegation()
			}
			await this.updateTaskHistory({ ...updatedHistory, delegationResumePhase: "resumed" })
			resumeTasks.delete(parentTaskId)
		} catch (err) {
			const errorMsg = `Failed to resume parent task ${parentTaskId}: ${(err as Error)?.message ?? String(err)}`
			this.log(`[reopenParentFromDelegation] CRITICAL: ${errorMsg}`)
			throw new Error(`[reopenParentFromDelegation] ${errorMsg}`)
		}

		// The replacement task now owns the single-open-task slot. Mark the child
		// completed after the parent has durably committed and started.
		try {
			const { historyItem: childHistory } = await this.getTaskWithId(childTaskId)
			await this.updateTaskHistory({ ...childHistory, status: "completed" })
		} catch (err) {
			this.log(
				`[reopenParentFromDelegation] Failed to persist child completed status for ${childTaskId}: ${(err as Error)?.message ?? String(err)}`,
			)
		}

		// 9) Emit TaskDelegationCompleted, preserving the existing event contract.
		try {
			this.emit(
				AiCodeOrchestratorEventName.TaskDelegationCompleted,
				parentTaskId,
				childTaskId,
				completionResultSummary,
			)
		} catch {
			// non-fatal
		}

		// 10) Emit TaskDelegationResumed ONLY after successful parent restoration and resume.
		//     This ensures listeners don't receive the event if the parent failed to restore.
		try {
			this.emit(AiCodeOrchestratorEventName.TaskDelegationResumed, parentTaskId, childTaskId)
		} catch {
			// non-fatal
		}
	}

	/**
	 * Convert a file path to a webview-accessible URI
	 * This method safely converts file paths to URIs that can be loaded in the webview
	 *
	 * @param filePath - The absolute file path to convert
	 * @returns The webview URI string, or the original file URI if conversion fails
	 * @throws {Error} When webview is not available
	 * @throws {TypeError} When file path is invalid
	 */
	public convertToWebviewUri(filePath: string): string {
		try {
			const fileUri = vscode.Uri.file(filePath)

			// Check if we have a webview available
			if (this.view?.webview) {
				const webviewUri = this.view.webview.asWebviewUri(fileUri)
				return webviewUri.toString()
			}

			// Specific error for no webview available
			const error = new Error("No webview available for URI conversion")
			console.error(error.message)
			// Fallback to file URI if no webview available
			return fileUri.toString()
		} catch (error) {
			// More specific error handling
			if (error instanceof TypeError) {
				console.error("Invalid file path provided for URI conversion:", error)
			} else {
				console.error("Failed to convert to webview URI:", error)
			}
			// Return file URI as fallback
			return vscode.Uri.file(filePath).toString()
		}
	}
}

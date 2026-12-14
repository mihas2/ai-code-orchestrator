import type OpenAI from "openai"

import { describeModeSlugParameter } from "./mode-slug-description"

const NEW_TASK_DESCRIPTION = `Create a new task instance in the chosen mode using your provided message and initial todo list (if required).

CRITICAL: This tool MUST be called alone. Do NOT call this tool alongside other tools in the same message turn. If you need to gather information before delegating, use other tools in a separate turn first, then call new_task by itself in the next turn.`

const MODE_PARAMETER_DESCRIPTION = describeModeSlugParameter("begin the new task in")

const MESSAGE_PARAMETER_DESCRIPTION = `Initial user instructions or context for the new task`

const TODOS_PARAMETER_DESCRIPTION = `Optional initial todo list written as a markdown checklist; required when the workspace mandates todos`

const newTask = {
	type: "function",
	function: {
		name: "new_task",
		description: NEW_TASK_DESCRIPTION,
		strict: false,
		parameters: {
			type: "object",
			properties: {
				mode: {
					type: "string",
					description: MODE_PARAMETER_DESCRIPTION,
				},
				message: {
					type: "string",
					description: MESSAGE_PARAMETER_DESCRIPTION,
				},
				todos: {
					type: "string",
					description: TODOS_PARAMETER_DESCRIPTION,
				},
			},
			required: ["mode", "message"],
			additionalProperties: false,
		},
	},
} satisfies OpenAI.Chat.ChatCompletionTool

export default newTask

// Only the coordinator has a runtime that can join concurrent assignments.
const assignment = {
	...newTask.function.parameters.properties,
	write: {
		type: "array",
		items: { type: "string" },
		description:
			"Workspace-relative files or directories this worker may modify. For parallel writers specify disjoint paths. Omitted scopes serialize writers.",
	},
}
export const coordinatorTaskTool: OpenAI.Chat.ChatCompletionTool = {
	type: "function",
	function: {
		...newTask.function,
		description: `Delegate one ready assignment, optionally with independent siblings. Call this tool alone. Each assignment runs with a fresh context and the model configured for its mode. Give a self-contained brief, necessary facts, constraints and acceptance criteria only. The tool returns concise reports to YOU. Decide what to do next AFTER reading them. If diagnosis or design determines implementation, request only diagnosis or design now. If evidence is insufficient, clarify with the user. For independent review use reviewer in a subsequent call after implementation. Never schedule speculative fixes, dependent work or review in parallel with its prerequisite.`,
		parameters: {
			...newTask.function.parameters,
			properties: {
				...assignment,
				parallel: {
					type: "array",
					maxItems: 31,
					description:
						"Additional assignments ready NOW, independent of the primary assignment and each other. Do not repeat the primary assignment.",
					items: { ...newTask.function.parameters, properties: assignment },
				},
			},
		},
	},
}

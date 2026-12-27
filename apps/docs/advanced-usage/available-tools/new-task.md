# new_task

`new_task` delegates work to a role with its own conversation, provider profile and model. The parent keeps its mode and receives a report when the work finishes.

## Parameters

| Field | Type | Use |
| --- | --- | --- |
| `mode` | string | Required. The target role’s slug, such as `code`, `architect` or `reviewer`. |
| `message` | string | Required. Instructions, relevant context and the expected result. |
| `todos` | string | A Markdown checklist. Required for each assignment when **New Task Require Todos** is enabled. |
| `write` | string[] | Orchestrator only. Workspace-relative files or directories that the agent may change. |
| `parallel` | object[] | Orchestrator only. Up to 31 additional independent assignments, each with its own `mode`, `message` and optional `todos` and `write`. |

## Usage examples

### Single assignment

```json
{
	"mode": "reviewer",
	"message": "Review the staged API changes and report any compatibility issues.",
	"todos": "- [ ] Inspect the staged diff\n- [ ] Report findings with file paths"
}
```

### Parallel assignments

The orchestrator calls `new_task` once for a group. The top-level fields describe the first assignment. The `parallel` array holds the other assignments.

```json
{
	"mode": "code",
	"message": "Add tests for invalid session tokens in the authentication suite.",
	"write": ["tests/auth"],
	"parallel": [
		{
			"mode": "code",
			"message": "Document the existing pagination parameters in the API guide.",
			"write": ["docs/pagination.md"]
		}
	]
}
```

## How it works

The orchestrator calls this tool on its own turn. After approval, each agent starts from its brief. **Settings → Roles → Max parallel workers** controls concurrency. Workers with overlapping write scopes run in sequence. A writer with an unspecified scope reserves the whole workspace by default.

The orchestrator receives the group’s reports and can use them to delegate follow-up work. For a review of a new implementation, the orchestrator starts the reviewer after the implementation has been integrated.

See [Parallel subtasks](../../features/boomerang-tasks.md#parallel-subtasks) for agent controls and [Worker worktrees](../../features/worktrees.md#worker-worktrees) for patch approval.

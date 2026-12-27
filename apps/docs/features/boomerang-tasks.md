# Boomerang Tasks: Orchestrate Complex Workflows

The [Orchestrator](../basic-usage/using-modes.md#orchestrator-mode-aka-boomerang-mode) delegates work to agents and collects their reports in the main chat. Each agent starts with its own instructions, conversation and role. In **Settings → Roles**, you can assign a provider profile and model to each role.

## Parallel subtasks

1. Open a task in Orchestrator mode and describe the result you need. Identify independent parts of the work and any files that each agent should edit.
2. Review the assignments when prompted. The orchestrator can send several independent assignments in a single [`new_task` call](../advanced-usage/available-tools/new-task.md).
3. Follow the **Subtasks** panel in the main chat. It shows how many agents are running, how many have finished and which ones need your input.
4. After the group finishes, the orchestrator uses the reports to respond or delegate the next step.

**Settings → Roles → Max parallel workers** limits concurrent agents to between 1 and 32. The default is 4. Agents with overlapping write scopes take turns. A dependent task starts after its prerequisites have been integrated.

## Work with an agent

Expand a card to see activity, the model and the profile. Use the card to answer a question, approve or reject a tool request, send guidance or condense the agent’s context.

- **Pause** and **Resume** control one agent. **New subtask** restarts its assignment with a fresh conversation and keeps existing file edits.
- **Stop** ends one agent’s task. **Stop all** ends the active group.
- The main input queues a message for the orchestrator. Use the agent’s card for a reply intended for that agent.
- **Earlier subtasks** shows previous groups.

## Review changes

By default, agents edit files directly in the open folder. Parallel tasks also work in folders outside Git repositories.

Enable [worker worktrees](worktrees.md#worker-worktrees) to give each agent a separate working copy. When **Require integration approval** is enabled, use **View Diff** under **Ready to apply**, then **Approve** to apply and stage the changes.

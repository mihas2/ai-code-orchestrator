<p align="center">
  <a href="https://marketplace.visualstudio.com/items?itemName=mihas2.ai-code-orchestrator"><img src="https://img.shields.io/badge/VS_Code_Marketplace-007ACC?style=flat&logo=visualstudiocode&logoColor=white" alt="VS Code Marketplace"></a>
  <a href="https://open-vsx.org/extension/mihas2/ai-code-orchestrator"><img src="https://img.shields.io/badge/Open_VSX-A60EE5?style=flat&logo=openvsx&logoColor=white" alt="Open VSX"></a>
</p>

# AI Code Orchestrator

> Your AI-powered development team, right in your editor.

AI Code Orchestrator is a VS Code extension and CLI for planning, implementing, reviewing, and explaining software with configurable AI agents. It combines chat, code actions, terminal workflows, custom roles, MCP integrations, and multi-agent orchestration in one workspace.

## Capabilities

- Generate and modify code from natural-language requirements
- Plan architecture and break work into coordinated tasks
- Orchestrate work as a dependency-aware DAG with parallel executors, review stages, budgets, and controlled integration
- **Context optimization** - intelligent context management reduces token usage and costs while maintaining effectiveness
- Review changes, diagnose failures, and improve existing code
- Work with files, terminals, images, and external MCP tools
- Configure providers including Vercel AI Gateway and Unbound, models, permissions, and custom roles
- Assign a provider profile and model to individual roles; a role without its own model uses its profile's model, and a role without a profile uses the default profile
- Continue tasks from the editor or the command line

## Roles

AI Code Orchestrator adapts to the work at hand:

- **Code** - implement changes and operate on project files
- **Architect** - design systems, specifications, and migrations
- **Ask** - answer questions and explain code
- **Debug** - isolate root causes and validate fixes
- **Reviewer** - validate changes, identify issues, and ensure quality
- **Orchestrator** (default) - coordinate dependency-aware task graphs and parallel agents
- **Translate** - translate and manage localization files
- **Custom** (optional) - create specialized workflows for a team

Each role can use its own provider profile and model, set in Settings → Roles independently of the default profile selected in Settings → Providers. A role without its own model uses the model of its profile, and a role without a profile uses the default profile, making it easy to balance capability, speed, and cost across a workflow.

## Parallel workers

The orchestrator uses its normal chat loop to answer directly, ask a question or delegate ready work. A single `new_task` call can include a `parallel` array of additional independent assignments. The runtime limits concurrency using **Max parallel workers**. Each assignment starts with its own brief, conversation, role, profile and model. The orchestrator receives compact reports after the group settles and decides what to do next. There is no mandatory sequence of roles.

The parent chat stays visible. Expand a worker card to inspect its activity, answer a question, approve or reject a tool, send guidance, condense its context or stop it. Messages in the main input during delegation are queued for the parent. Previous batches are grouped below the current cards. Closing the root task cancels active workers.

Dependencies must finish integration before their successors start. Writers with overlapping declared paths wait for one another. A missing write scope falls back to the included paths, then to the whole workspace. Scope scheduling does not sandbox file operations or shell commands. Parallel execution works without Git.

## Optional Git worktrees

Enable **Settings → Roles → Isolate workers with Git worktrees** to run each orchestration worker in a temporary detached Git worktree. This option is off by default, independently of conflict handling. With the option off, workers edit the open folder directly.

- Open the repository root with Git installed and at least one commit. No remote or GitHub account is required.
- The worker starts from the Git index. Stage any local changes it should see first. Unstaged edits, untracked files and ignored dependencies such as `node_modules` stay in the original folder.
- With integration approval enabled, choose **View Diff** in the chat or **View patch** in the VS Code notification. Select **Approve** in the chat or **Apply** in the notification to apply and stage the changes. With approval off, eligible patches are applied automatically. You control the commit and push.
- Patches are stored under `aico-artifacts` in the repository's Git directory. They can contain source code. Keep them while runs are pending and remove obsolete patches manually when no longer needed.

If Git is missing, the folder is outside Git, the repository has no commits or only a subdirectory is open, the extension warns and uses direct editing. Direct edits are immediately visible and have no patch approval step. Errors creating a worktree in an eligible repository stop that worker instead of silently switching to direct editing.

Worktrees isolate ordinary file edits and share Git metadata. Terminal commands and external tools retain their usual system access.

## Documentation

See [Parallel subtasks](./apps/docs/features/boomerang-tasks.md), [Worker worktrees](./apps/docs/features/worktrees.md#worker-worktrees) and the [1.4.0 release notes](./apps/docs/update-notes/v1.4.0.md).

## Installation

Install the **AI Code Orchestrator** extension from the [VS Code Marketplace](https://marketplace.visualstudio.com/items?itemName=mihas2.ai-code-orchestrator) or [Open VSX](https://open-vsx.org/extension/mihas2/ai-code-orchestrator), or rebuild a fresh VSIX locally:

```bash
pnpm install
pnpm rebuild:vsix
```

To rebuild and then install it interactively, run `pnpm install:vsix`. This explicitly rebuilds the webview before bundling and packaging the extension. A normal `pnpm install` only installs dependencies.

The CLI is available from the monorepo during development:

```bash
pnpm --filter @ai-code-orchestrator/cli dev
```

The package scope and legacy command identifiers are retained for compatibility with existing integrations.

## Attribution

AI Code Orchestrator is based on [Roo Code](https://github.com/RooCodeInc/Roo-Code). The implementation retains selected compatible APIs and identifiers so existing integrations can continue to work.

## License

[Apache 2.0](./LICENSE)

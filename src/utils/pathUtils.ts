import * as fs from "node:fs"
import * as vscode from "vscode"
import * as path from "path"

function contains(root: string, file: string): boolean {
	const relative = path.relative(root, file)
	return relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative)
}

// Worktrees live outside VS Code's open folders. Only the checkout assigned by
// the executor is local to this task. Never infer trust from cwd or a temp prefix.
function inWorktree(root: string, filePath: string): boolean {
	if (!filePath || !path.isAbsolute(root)) return false
	let current = path.resolve(root, filePath)
	if (!contains(root, current)) return false
	try {
		const realRoot = fs.realpathSync.native(root)
		// New files may not exist yet. Check their closest existing ancestor,
		// including dangling symlinks, and fail closed on resolution errors.
		while (current !== root && !fs.lstatSync(current, { throwIfNoEntry: false })) {
			const parent = path.dirname(current)
			if (parent === current) return false
			current = parent
		}
		return contains(realRoot, fs.realpathSync.native(current))
	} catch {
		return false
	}
}

export function isPathOutsideWorkspace(filePath: string, worktreeRoot?: string): boolean {
	if (worktreeRoot) return !inWorktree(worktreeRoot, filePath)
	// If there are no workspace folders, consider everything outside workspace for safety
	if (!vscode.workspace.workspaceFolders || vscode.workspace.workspaceFolders.length === 0) {
		return true
	}

	// Normalize and resolve the path to handle .. and . components correctly
	const absolutePath = path.resolve(filePath)

	// Check if the path is within any workspace folder
	return !vscode.workspace.workspaceFolders.some((folder) => {
		const folderPath = folder.uri.fsPath
		// Path is inside a workspace if it equals the workspace path or is a subfolder
		return absolutePath === folderPath || absolutePath.startsWith(folderPath + path.sep)
	})
}

import * as path from 'node:path';

import * as vscode from 'vscode';

export interface SpecRoot {
	readonly workspaceFolder: vscode.WorkspaceFolder;
	readonly uri: vscode.Uri;
}

export class WorkspaceSpecLocator {
	public async locate(): Promise<readonly SpecRoot[]> {
		const roots: SpecRoot[] = [];
		const discoveredUris = new Set<string>();

		for (const workspaceFolder of vscode.workspace.workspaceFolders ?? []) {
			const configuration = vscode.workspace.getConfiguration('speckitBoard', workspaceFolder.uri);
			const configuredRoots = configuration.get<readonly string[]>('specRoots', ['specs']);

			for (const configuredRoot of configuredRoots) {
				const uri = vscode.Uri.joinPath(workspaceFolder.uri, configuredRoot);
				if (!discoveredUris.has(uri.toString()) && await isDirectory(uri)) {
					roots.push({ workspaceFolder, uri });
					discoveredUris.add(uri.toString());
				}
			}
		}

		const defaultSpecRoot = vscode.workspace
			.getConfiguration('speckitBoard')
			.get<string>('defaultSpecRoot', '')
			.trim();
		if (defaultSpecRoot !== '' && path.isAbsolute(defaultSpecRoot)) {
			const uri = vscode.Uri.file(defaultSpecRoot);
			if (!discoveredUris.has(uri.toString()) && await isDirectory(uri)) {
				roots.push({
					workspaceFolder: {
						index: -1,
						name: path.basename(defaultSpecRoot),
						uri,
					},
					uri,
				});
			}
		}

		return roots;
	}
}

async function isDirectory(uri: vscode.Uri): Promise<boolean> {
	try {
		const stat = await vscode.workspace.fs.stat(uri);
		return (stat.type & vscode.FileType.Directory) !== 0;
	} catch {
		return false;
	}
}
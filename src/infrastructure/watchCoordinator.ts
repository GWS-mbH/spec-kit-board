import * as vscode from 'vscode';

import { defaultGlossaryFiles, defaultLintReportFiles, normalizeProjectFilePath } from './projectFilePaths';
import { WorkspaceSpecLocator } from './workspaceSpecLocator';

const fixedProjectFiles = ['.specify/memory/constitution.md', '.specify/feature.json'];

export class WatchCoordinator implements vscode.Disposable {
	private readonly watchers: vscode.FileSystemWatcher[] = [];
	private refreshTimer: NodeJS.Timeout | undefined;

	public constructor(
		private readonly locator: WorkspaceSpecLocator,
		private readonly onArtifactsChanged: () => Promise<void>,
		private readonly output: vscode.LogOutputChannel,
	) {}

	public async rebuild(): Promise<void> {
		this.disposeWatchers();
		const roots = await this.locator.locate();

		for (const root of roots) {
			this.addWatcher(new vscode.RelativePattern(root.uri, '**/*'));
		}

		for (const workspaceFolder of vscode.workspace.workspaceFolders ?? []) {
			const configuration = vscode.workspace.getConfiguration('speckitBoard', workspaceFolder.uri);
			const projectFiles = [
				...fixedProjectFiles,
				...configuration.get<readonly string[]>('glossaryFiles', defaultGlossaryFiles),
				...configuration.get<readonly string[]>('lintReportFiles', defaultLintReportFiles),
			];
			for (const relativePath of new Set(projectFiles.map(normalizeProjectFilePath).filter(path => path !== undefined))) {
				this.addWatcher(new vscode.RelativePattern(workspaceFolder, relativePath));
			}
		}

		this.output.debug(`Watching ${roots.length} Spec Kit roots and ${this.watchers.length - roots.length} project files.`);
	}

	public dispose(): void {
		if (this.refreshTimer !== undefined) {
			clearTimeout(this.refreshTimer);
			this.refreshTimer = undefined;
		}
		this.disposeWatchers();
	}

	private scheduleRefresh(uri: vscode.Uri): void {
		if (this.refreshTimer !== undefined) {
			clearTimeout(this.refreshTimer);
		}

		const debounceMs = vscode.workspace
			.getConfiguration('speckitBoard', uri)
			.get<number>('watchDebounceMs', 250);
		this.refreshTimer = setTimeout(() => {
			this.refreshTimer = undefined;
			void this.onArtifactsChanged().catch(error => {
				this.output.error('Unable to refresh after a Spec Kit artifact change.', error);
			});
		}, debounceMs);
	}

	private addWatcher(pattern: vscode.GlobPattern): void {
		const watcher = vscode.workspace.createFileSystemWatcher(pattern);
		watcher.onDidCreate(uri => this.scheduleRefresh(uri));
		watcher.onDidChange(uri => this.scheduleRefresh(uri));
		watcher.onDidDelete(uri => this.scheduleRefresh(uri));
		this.watchers.push(watcher);
	}

	private disposeWatchers(): void {
		for (const watcher of this.watchers.splice(0)) {
			watcher.dispose();
		}
	}
}
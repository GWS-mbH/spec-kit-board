import * as vscode from 'vscode';

import { SpecRepository } from './infrastructure/specRepository';
import { ProjectDashboardRepository } from './infrastructure/projectDashboardRepository';
import { WatchCoordinator } from './infrastructure/watchCoordinator';
import { WorkspaceSpecLocator } from './infrastructure/workspaceSpecLocator';
import { FeatureStore } from './store/featureStore';
import { BoardPanel } from './views/boardPanel';
import { SpecTreeDataProvider, type FeatureNode } from './views/specTreeDataProvider';

export interface ExtensionApi {
	readonly refresh: () => Promise<void>;
	readonly getFeatureIds: () => readonly string[];
}

export function activate(context: vscode.ExtensionContext): ExtensionApi {
	const output = vscode.window.createOutputChannel('Spec Kit Board', { log: true });
	const locator = new WorkspaceSpecLocator();
	const repository = new SpecRepository(locator, output);
	const projectRepository = new ProjectDashboardRepository(output);
	const store = new FeatureStore(repository, projectRepository);
	const treeDataProvider = new SpecTreeDataProvider();
	const treeView = vscode.window.createTreeView('speckitBoard.features', {
		treeDataProvider,
		showCollapseAll: true,
	});
	const boardPanel = new BoardPanel(context);
	const storeSubscription = store.onDidChange(dashboard => {
		const { features } = dashboard;
		treeDataProvider.setFeatures(features);
		boardPanel.update(dashboard);
	});
	const watchCoordinator = new WatchCoordinator(
		locator,
		() => refreshStore(store, output),
		output,
	);

	context.subscriptions.push(
		output,
		store,
		storeSubscription,
		watchCoordinator,
		treeView,
		boardPanel,
		vscode.commands.registerCommand('speckitBoard.openBoard', async (featureKey?: unknown) => {
			await promptForDefaultSpecRootOnce(context, watchCoordinator, store, output);
			boardPanel.show(typeof featureKey === 'string' ? featureKey : undefined);
		}),
		vscode.commands.registerCommand('speckitBoard.selectDefaultSpecRoot', async () => {
			if (await selectDefaultSpecRoot(context)) {
				await watchCoordinator.rebuild();
				await refreshStore(store, output);
			}
		}),
		vscode.commands.registerCommand('speckitBoard.refresh', async () => {
			output.info('Manual refresh requested.');
			await refreshStore(store, output);
		}),
		vscode.commands.registerCommand('speckitBoard.createFeature', async () => {
			await createFeature(locator, store, output);
		}),
		vscode.commands.registerCommand('speckitBoard.deleteFeature', async (node?: FeatureNode) => {
			if (node?.type === 'feature') {
				await deleteFeature(node, store, output);
			}
		}),
		vscode.workspace.onDidChangeWorkspaceFolders(async () => {
			await watchCoordinator.rebuild();
			await refreshStore(store, output);
		}),
		vscode.workspace.onDidChangeConfiguration(async event => {
			if (event.affectsConfiguration('speckitBoard')) {
				await watchCoordinator.rebuild();
				await refreshStore(store, output);
			}
		}),
	);

	output.info('Spec Kit Board activated.');
	void refreshStore(store, output);
	void watchCoordinator.rebuild();

	return {
		refresh: () => refreshStore(store, output),
		getFeatureIds: () => store.snapshot.map(feature => feature.id),
	};
}

async function promptForDefaultSpecRootOnce(
	context: vscode.ExtensionContext,
	watchCoordinator: WatchCoordinator,
	store: FeatureStore,
	output: vscode.LogOutputChannel,
): Promise<void> {
	const configuration = vscode.workspace.getConfiguration('speckitBoard');
	const configuredRoot = configuration.get<string>('defaultSpecRoot', '').trim();
	const promptStateKey = 'speckitBoard.defaultSpecRootPrompted';
	if (configuredRoot !== '' || context.globalState.get<boolean>(promptStateKey, false)) {
		return;
	}

	const changed = await selectDefaultSpecRoot(context);
	await context.globalState.update(promptStateKey, true);
	if (changed) {
		await watchCoordinator.rebuild();
		await refreshStore(store, output);
	}
}

async function selectDefaultSpecRoot(context: vscode.ExtensionContext): Promise<boolean> {
	const configuredRoot = vscode.workspace
		.getConfiguration('speckitBoard')
		.get<string>('defaultSpecRoot', '')
		.trim();
	const selection = await vscode.window.showOpenDialog({
		canSelectFiles: false,
		canSelectFolders: true,
		canSelectMany: false,
		defaultUri: configuredRoot === '' ? undefined : vscode.Uri.file(configuredRoot),
		openLabel: 'Use as default Spec folder',
		title: 'Select the folder containing your Spec Kit features',
	});
	const selectedRoot = selection?.[0];
	if (selectedRoot === undefined) {
		return false;
	}

	await vscode.workspace
		.getConfiguration('speckitBoard')
		.update('defaultSpecRoot', selectedRoot.fsPath, vscode.ConfigurationTarget.Global);
	await context.globalState.update('speckitBoard.defaultSpecRootPrompted', true);
	return true;
}

async function refreshStore(store: FeatureStore, output: vscode.LogOutputChannel): Promise<void> {
	try {
		await store.refresh();
		output.info(`Loaded ${store.snapshot.length} Spec Kit features.`);
	} catch (error) {
		output.error('Unable to refresh Spec Kit features.', error);
	}
}

async function createFeature(locator: WorkspaceSpecLocator, store: FeatureStore, output: vscode.LogOutputChannel): Promise<void> {
	const roots = await locator.locate();
	if (roots.length === 0) {
		await vscode.window.showErrorMessage('No configured Spec Kit root was found in the workspace.');
		return;
	}

	const selectedRoot = roots.length === 1
		? roots[0]
		: await vscode.window.showQuickPick(
			roots.map(root => ({
				label: vscode.workspace.asRelativePath(root.uri, false),
				description: root.workspaceFolder.name,
				root,
			})),
			{ placeHolder: 'Select the Spec Kit root for the new feature' },
		).then(selection => selection?.root);
	if (selectedRoot === undefined) {
		return;
	}

	const patternText = vscode.workspace
		.getConfiguration('speckitBoard', selectedRoot.workspaceFolder.uri)
		.get<string>('featureFolderPattern', '^[0-9]+-.+$');
	let featurePattern: RegExp;
	try {
		featurePattern = new RegExp(patternText, 'u');
	} catch {
		await vscode.window.showErrorMessage(`The configured feature folder pattern is invalid: ${patternText}`);
		return;
	}

	const folderName = await vscode.window.showInputBox({
		prompt: 'Enter the feature folder name',
		placeHolder: '170300-mein-feature',
		validateInput: async value => validateFeatureFolderName(value, featurePattern, selectedRoot.uri),
	});
	if (folderName === undefined) {
		return;
	}

	const featureUri = vscode.Uri.joinPath(selectedRoot.uri, folderName.trim());
	const title = toFeatureTitle(folderName.trim());
	const spec = `# Feature Specification: ${title}\n\n**Feature**: \`${folderName.trim()}\`\n`;
	try {
		await vscode.workspace.fs.createDirectory(featureUri);
		await vscode.workspace.fs.writeFile(vscode.Uri.joinPath(featureUri, 'spec.md'), new TextEncoder().encode(spec));
		await refreshStore(store, output);
		await vscode.commands.executeCommand('speckitBoard.openBoard', store.snapshot.find(feature => feature.rootUri === featureUri.toString())?.key);
	} catch (error) {
		output.error(`Unable to create feature ${folderName}.`, error);
		await vscode.window.showErrorMessage(`Feature ${folderName} could not be created.`);
	}
}

async function deleteFeature(node: FeatureNode, store: FeatureStore, output: vscode.LogOutputChannel): Promise<void> {
	const { feature } = node;
	const confirmation = await vscode.window.showWarningMessage(
		`Delete feature ${feature.id} - ${feature.title}?`,
		{ modal: true, detail: `The complete folder ${vscode.Uri.parse(feature.rootUri).fsPath} will be moved to the trash.` },
		'Delete Feature',
	);
	if (confirmation !== 'Delete Feature') {
		return;
	}

	try {
		await vscode.workspace.fs.delete(vscode.Uri.parse(feature.rootUri), { recursive: true, useTrash: true });
		await refreshStore(store, output);
	} catch (error) {
		output.error(`Unable to delete feature ${feature.id}.`, error);
		await vscode.window.showErrorMessage(`Feature ${feature.id} could not be deleted.`);
	}
}

async function validateFeatureFolderName(value: string, pattern: RegExp, rootUri: vscode.Uri): Promise<string | undefined> {
	const folderName = value.trim();
	if (folderName === '') {
		return 'Enter a feature folder name.';
	}
	if (folderName !== value || folderName.includes('/') || folderName.includes('\\') || !pattern.test(folderName)) {
		return 'Use a valid feature folder name such as 170300-mein-feature.';
	}
	try {
		await vscode.workspace.fs.stat(vscode.Uri.joinPath(rootUri, folderName));
		return 'A feature with this folder name already exists.';
	} catch (error) {
		return error instanceof vscode.FileSystemError && error.code === 'FileNotFound'
			? undefined
			: 'The feature folder could not be checked.';
	}
}

function toFeatureTitle(folderName: string): string {
	const separatorIndex = folderName.indexOf('-');
	const slug = separatorIndex === -1 ? folderName : folderName.slice(separatorIndex + 1);
	return slug
		.split('-')
		.filter(Boolean)
		.map(word => word.charAt(0).toUpperCase() + word.slice(1))
		.join(' ');
}

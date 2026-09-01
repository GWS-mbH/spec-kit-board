import * as vscode from 'vscode';

import { SpecRepository } from './infrastructure/specRepository';
import { ProjectDashboardRepository } from './infrastructure/projectDashboardRepository';
import { WatchCoordinator } from './infrastructure/watchCoordinator';
import { WorkspaceSpecLocator } from './infrastructure/workspaceSpecLocator';
import { getUiLanguage, localize } from './localization';
import { FeatureStore } from './store/featureStore';
import { BoardPanel } from './views/boardPanel';
import { SpecificationsViewProvider, type FeatureNode } from './views/specTreeDataProvider';

export interface ExtensionApi {
	readonly refresh: () => Promise<void>;
	readonly getFeatureIds: () => readonly string[];
}

export function activate(context: vscode.ExtensionContext): ExtensionApi {
	const output = vscode.window.createOutputChannel('Spec Kit Dashboard', { log: true });
	const locator = new WorkspaceSpecLocator();
	const repository = new SpecRepository(locator, output);
	const projectRepository = new ProjectDashboardRepository(output);
	const store = new FeatureStore(repository, projectRepository);
	const specificationsViewProvider = new SpecificationsViewProvider();
	const specificationsView = vscode.window.registerWebviewViewProvider('speckitBoard.features', specificationsViewProvider);
	const boardPanel = new BoardPanel(context);
	const storeSubscription = store.onDidChange(dashboard => {
		const { features } = dashboard;
		specificationsViewProvider.setFeatures(features);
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
		specificationsView,
		boardPanel,
		vscode.commands.registerCommand('speckitBoard.openBoard', async (featureKey?: unknown) => {
			if (!await ensureInitialSetup(context, watchCoordinator, store, output)) {
				return;
			}
			boardPanel.show(typeof featureKey === 'string' ? featureKey : undefined);
		}),
		vscode.commands.registerCommand('speckitBoard.configure', async () => {
			await runInitialSetup(context, watchCoordinator, store, output);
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

	output.info('Spec Kit Dashboard activated.');
	void refreshStore(store, output);
	void watchCoordinator.rebuild();
	void ensureInitialSetup(context, watchCoordinator, store, output);

	return {
		refresh: () => refreshStore(store, output),
		getFeatureIds: () => store.snapshot.map(feature => feature.id),
	};
}

async function ensureInitialSetup(
	context: vscode.ExtensionContext,
	watchCoordinator: WatchCoordinator,
	store: FeatureStore,
	output: vscode.LogOutputChannel,
): Promise<boolean> {
	if (vscode.workspace.getConfiguration('speckitBoard').get<boolean>('setupCompleted', false)) {
		return true;
	}
	return runInitialSetup(context, watchCoordinator, store, output);
}

async function runInitialSetup(
	context: vscode.ExtensionContext,
	watchCoordinator: WatchCoordinator,
	store: FeatureStore,
	output: vscode.LogOutputChannel,
): Promise<boolean> {
	const configuration = vscode.workspace.getConfiguration('speckitBoard');
	const start = await vscode.window.showInformationMessage(
		'Spec Kit Dashboard needs a short initial setup before it can be used. You will choose the interface language, work item integration, and specification folder.',
		{ modal: true },
		'Start setup',
	);
	if (start !== 'Start setup') {
		return false;
	}

	const language = await vscode.window.showQuickPick([
		{ label: 'English', value: 'en' as const, description: 'Use the extension in English' },
		{ label: 'Deutsch', value: 'de' as const, description: 'Erweiterung auf Deutsch verwenden' },
	], { title: 'Spec Kit Dashboard Setup (1/3)', placeHolder: 'Choose the interface language', ignoreFocusOut: true });
	if (language === undefined) {
		return false;
	}
	await configuration.update('language', language.value, vscode.ConfigurationTarget.Global);

	const azureDevOps = await vscode.window.showQuickPick([
		{ label: language.value === 'de' ? 'Nein, lokale Specifications verwenden' : 'No, use local specifications', value: false, description: language.value === 'de' ? 'Keine Verbindung mit Azure DevOps herstellen' : 'Do not connect to Azure DevOps' },
		{ label: language.value === 'de' ? 'Ja, Azure DevOps verwenden' : 'Yes, use Azure DevOps', value: true, description: language.value === 'de' ? 'Workitems und Backlog aus Azure DevOps laden' : 'Load work items and backlog from Azure DevOps' },
	], { title: `Spec Kit Dashboard Setup (2/3)`, placeHolder: language.value === 'de' ? 'Verwenden Sie Azure DevOps?' : 'Do you use Azure DevOps?', ignoreFocusOut: true });
	if (azureDevOps === undefined) {
		return false;
	}
	await configuration.update('azureDevOps.enabled', azureDevOps.value, vscode.ConfigurationTarget.Global);

	const folderAction = await vscode.window.showInformationMessage(
		language.value === 'de'
			? 'Wählen Sie optional einen Standardordner, der Ihre Spec-Kit-Specifications enthält. Dieser Ordner steht in allen VS-Code-Workspaces zur Verfügung. Ohne Standardordner werden die konfigurierten Ordner des aktuellen Workspaces verwendet.'
			: 'Optionally choose a default folder containing your Spec Kit specifications. This folder is available in every VS Code workspace. Without one, the configured folders in the current workspace are used.',
		{ modal: true },
		language.value === 'de' ? 'Ordner auswählen' : 'Select folder',
		language.value === 'de' ? 'Workspace verwenden' : 'Use workspace',
	);
	if (folderAction === undefined) {
		return false;
	}
	if (folderAction === 'Select folder' || folderAction === 'Ordner auswählen') {
		if (!await selectDefaultSpecRoot(context)) {
			return false;
		}
	}

	await configuration.update('setupCompleted', true, vscode.ConfigurationTarget.Global);
	await watchCoordinator.rebuild();
	await refreshStore(store, output);
	await vscode.window.showInformationMessage(language.value === 'de' ? 'Spec Kit Dashboard ist eingerichtet.' : 'Spec Kit Dashboard setup is complete.');
	return true;
}

async function selectDefaultSpecRoot(context: vscode.ExtensionContext): Promise<boolean> {
	const language = getUiLanguage();
	const configuredRoot = vscode.workspace
		.getConfiguration('speckitBoard')
		.get<string>('defaultSpecRoot', '')
		.trim();
	const selection = await vscode.window.showOpenDialog({
		canSelectFiles: false,
		canSelectFolders: true,
		canSelectMany: false,
		defaultUri: configuredRoot === '' ? undefined : vscode.Uri.file(configuredRoot),
		openLabel: localize(language, 'Use as default Spec folder'),
		title: localize(language, 'Select the folder containing your Spec Kit features'),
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
	const language = getUiLanguage();
	const roots = await locator.locate();
	if (roots.length === 0) {
		await vscode.window.showErrorMessage(localize(language, 'No configured Spec Kit root was found in the workspace.'));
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
			{ placeHolder: localize(language, 'Select the Spec Kit root for the new feature') },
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
		await vscode.window.showErrorMessage(`${localize(language, 'The configured feature folder pattern is invalid:')} ${patternText}`);
		return;
	}

	const folderName = await vscode.window.showInputBox({
		prompt: localize(language, 'Enter the feature folder name'),
		placeHolder: '170300-my-feature',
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
		await vscode.window.showErrorMessage(`${localize(language, 'Feature')} ${folderName} ${localize(language, 'could not be created.')}`);
	}
}

async function deleteFeature(node: FeatureNode, store: FeatureStore, output: vscode.LogOutputChannel): Promise<void> {
	const language = getUiLanguage();
	const { feature } = node;
	const deleteLabel = localize(language, 'Delete Feature');
	const confirmation = await vscode.window.showWarningMessage(
		`${localize(language, 'Delete feature')} ${feature.id} - ${feature.title}?`,
		{ modal: true, detail: `${localize(language, 'The complete folder')} ${vscode.Uri.parse(feature.rootUri).fsPath} ${localize(language, 'will be moved to the trash.')}` },
		deleteLabel,
	);
	if (confirmation !== deleteLabel) {
		return;
	}

	try {
		await vscode.workspace.fs.delete(vscode.Uri.parse(feature.rootUri), { recursive: true, useTrash: true });
		await refreshStore(store, output);
	} catch (error) {
		output.error(`Unable to delete feature ${feature.id}.`, error);
		await vscode.window.showErrorMessage(`${localize(language, 'Feature')} ${feature.id} ${localize(language, 'could not be deleted.')}`);
	}
}

async function validateFeatureFolderName(value: string, pattern: RegExp, rootUri: vscode.Uri): Promise<string | undefined> {
	const language = getUiLanguage();
	const folderName = value.trim();
	if (folderName === '') {
		return localize(language, 'Enter a feature folder name.');
	}
	if (folderName !== value || folderName.includes('/') || folderName.includes('\\') || !pattern.test(folderName)) {
		return localize(language, 'Use a valid feature folder name such as 170300-my-feature.');
	}
	try {
		await vscode.workspace.fs.stat(vscode.Uri.joinPath(rootUri, folderName));
		return localize(language, 'A feature with this folder name already exists.');
	} catch (error) {
		return error instanceof vscode.FileSystemError && error.code === 'FileNotFound'
			? undefined
			: localize(language, 'The feature folder could not be checked.');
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

import { randomBytes } from 'node:crypto';
import { posix as pathPosix } from 'node:path';

import { parse as parseCsv } from 'csv-parse/sync';
import { marked } from 'marked';
import sanitizeHtml from 'sanitize-html';
import * as vscode from 'vscode';

import type { ArtifactKind, ArtifactModel, DashboardModel, FeatureModel, FeatureStatus, ProjectDashboardModel, SourceLocation, TaskModel } from '../domain/models';
import { canNavigateWorkflowStep, createClarifyChanges, initialWorkflowWorkspaceState, isWorkflowEffort, normalizeWorkflowModels, resetWorkflowStepState, suggestSpecBranchName, workflowEfforts, workflowSteps, type AzureDevOpsWorkItem, type ClarifyChange, type WorkflowModelOption, type WorkflowStep, type WorkflowTimelineEntry, type WorkflowWorkspaceState } from '../domain/workflowModels';
import { configureAzureDevOpsIfMissing } from '../infrastructure/azureDevOpsConfiguration';
import { AzureDevOpsRepository } from '../infrastructure/azureDevOpsRepository';
import { SpeechSynthesisService } from '../infrastructure/speechSynthesisService';
import { WorkflowGitRepository } from '../infrastructure/workflowGitRepository';
import { workflowSkills, WorkflowRunner } from '../infrastructure/workflowRunner';
import { germanTranslations, getUiLanguage, type UiLanguage } from '../localization';

const dashboardViews = [
	'overview', 'workitem', 'workspace',
	'spec', 'plan', 'tasks', 'implement', 'research',
	'contracts', 'checklists', 'quickstart', 'dataModel', 'testResults',
	'constitution', 'glossary', 'diagnostics',
] as const;

type DashboardView = typeof dashboardViews[number];

function isSystemView(view: DashboardView): boolean {
	return view === 'constitution' || view === 'glossary' || view === 'diagnostics';
}

function isGlobalView(view: DashboardView): boolean {
	return view === 'workitem' || view === 'workspace' || isSystemView(view);
}

interface NavigationItem {
	readonly view: DashboardView;
	readonly label: string;
	readonly icon: string;
	readonly section: 'top' | 'workflow' | 'workflowArtifacts' | 'supportingArtifacts' | 'system';
}

interface BoardCard {
	readonly id: string;
	readonly title: string;
	readonly detail?: string;
	readonly badge?: string;
	readonly location?: SourceLocation;
	readonly task?: TaskModel;
}

interface BoardColumn {
	readonly title: string;
	readonly tone: string;
	readonly cards: readonly BoardCard[];
}

interface WebviewMessage {
	readonly type?: unknown;
	readonly featureKey?: unknown;
	readonly view?: unknown;
	readonly uri?: unknown;
	readonly line?: unknown;
	readonly character?: unknown;
	readonly collapsed?: unknown;
	readonly target?: unknown;
	readonly currentPath?: unknown;
	readonly workItemId?: unknown;
	readonly modelId?: unknown;
	readonly effort?: unknown;
	readonly step?: unknown;
	readonly instruction?: unknown;
	readonly answer?: unknown;
	readonly branchName?: unknown;
	readonly requestId?: unknown;
	readonly speechText?: unknown;
	readonly hidden?: unknown;
	readonly status?: unknown;
}

const navigationItems: readonly NavigationItem[] = [
	{ view: 'overview', label: 'Overview', icon: 'OV', section: 'top' },
	{ view: 'workitem', label: 'Work item', icon: 'WI', section: 'workflow' },
	{ view: 'workspace', label: 'Workspace', icon: 'AI', section: 'workflow' },
	{ view: 'spec', label: 'Specify', icon: 'SP', section: 'workflowArtifacts' },
	{ view: 'plan', label: 'Plan', icon: 'PL', section: 'workflowArtifacts' },
	{ view: 'tasks', label: 'Tasks', icon: 'TS', section: 'workflowArtifacts' },
	{ view: 'implement', label: 'Implement', icon: 'IM', section: 'workflowArtifacts' },
	{ view: 'research', label: 'Research', icon: 'RE', section: 'supportingArtifacts' },
	{ view: 'contracts', label: 'Contracts', icon: 'CO', section: 'supportingArtifacts' },
	{ view: 'checklists', label: 'Checklists', icon: 'CH', section: 'supportingArtifacts' },
	{ view: 'quickstart', label: 'Quickstart', icon: 'QS', section: 'supportingArtifacts' },
	{ view: 'dataModel', label: 'Data Model', icon: 'DM', section: 'supportingArtifacts' },
	{ view: 'testResults', label: 'Test Results', icon: 'TR', section: 'supportingArtifacts' },
	{ view: 'constitution', label: 'Constitution', icon: 'CT', section: 'system' },
	{ view: 'glossary', label: 'Glossary', icon: 'GL', section: 'system' },
	{ view: 'diagnostics', label: 'Diagnostics', icon: 'DG', section: 'system' },
];

const artifactLabels: Readonly<Partial<Record<ArtifactKind, string>>> = {
	spec: 'Specification',
	plan: 'Implementation Plan',
	tasks: 'Task List',
	research: 'Research',
	dataModel: 'Data Model',
	quickstart: 'Quickstart Guide',
	testResults: 'Test Results',
	contract: 'Contracts',
	checklist: 'Checklists',
};

marked.use({ gfm: true, breaks: false });

export class BoardPanel implements vscode.Disposable {
	private panel: vscode.WebviewPanel | undefined;
	private features: readonly FeatureModel[] = [];
	private project: ProjectDashboardModel | undefined;
	private selectedFeatureKey: string | undefined;
	private activeView: DashboardView;
	private sidebarCollapsed: boolean;
	private readonly hiddenArtifactViews: Set<DashboardView>;
	private workflowState: WorkflowWorkspaceState;
	private workflowModels: readonly WorkflowModelOption[] = [];
	private workItems: readonly AzureDevOpsWorkItem[] = [];
	private loadingWorkItems = false;
	private cancellation: vscode.CancellationTokenSource | undefined;
	private readonly azureDevOpsRepository = new AzureDevOpsRepository();
	private readonly workflowGitRepository = new WorkflowGitRepository();
	private readonly workflowRunner = new WorkflowRunner();
	private readonly speechSynthesisService: SpeechSynthesisService;
	private readonly modelSubscription: vscode.Disposable;

	public constructor(private readonly context: vscode.ExtensionContext) {
		this.speechSynthesisService = new SpeechSynthesisService(context);
		this.selectedFeatureKey = undefined;
		const storedView = context.workspaceState.get<string>('speckitBoard.activeView');
		this.activeView = storedView !== undefined && isDashboardView(storedView) ? storedView : 'overview';
		this.sidebarCollapsed = context.workspaceState.get<boolean>('speckitBoard.sidebarCollapsed', false);
		this.hiddenArtifactViews = new Set((context.workspaceState.get<string[]>('speckitBoard.hiddenArtifactViews', [])).filter(isOptionalArtifactView));
		const storedWorkflow = context.workspaceState.get<WorkflowWorkspaceState>('speckitBoard.workflowWorkspace');
		this.workflowState = storedWorkflow === undefined ? initialWorkflowWorkspaceState : {
			...storedWorkflow,
			selectedEffort: isWorkflowEffort(storedWorkflow.selectedEffort) ? storedWorkflow.selectedEffort : 'default',
			running: false,
			runningSince: undefined,
			pushingStep: undefined,
		};
		this.modelSubscription = vscode.lm.onDidChangeChatModels(() => { void this.refreshWorkflowModels(); });
	}

	public show(featureKey?: string): void {
		const selectedFeature = featureKey === undefined ? undefined : this.features.find(feature => feature.key === featureKey);
		this.selectedFeatureKey = selectedFeature?.key;

		if (this.panel !== undefined) {
			if (selectedFeature === undefined) {
				this.workflowState = resetWorkflowWorkspace(this.workflowState);
				void this.persistWorkflowState();
			}
			this.render();
			this.panel.reveal(vscode.ViewColumn.One);
			if (selectedFeature !== undefined && this.workflowState.workItem?.id !== Number(selectedFeature.id)) {
				void this.selectWorkItem(Number(selectedFeature.id), this.activeView);
			}
			return;
		}

		this.workflowState = resetWorkflowWorkspace(this.workflowState);

		this.panel = vscode.window.createWebviewPanel(
			'speckitBoard.dashboard',
			'Spec Kit Dashboard',
			vscode.ViewColumn.One,
			{ enableScripts: true, localResourceRoots: [] },
		);
		this.render();
		void this.refreshWorkflowModels();
		this.panel.webview.onDidReceiveMessage(message => {
			void this.handleMessage(message as WebviewMessage);
		});
		this.panel.onDidDispose(() => {
			this.panel = undefined;
		});
		if (selectedFeature !== undefined) {
			void this.selectWorkItem(Number(selectedFeature.id), this.activeView);
		}
	}

	public update(dashboard: DashboardModel): void {
		this.features = dashboard.features;
		this.project = dashboard.project;
		if (!dashboard.features.some(feature => feature.key === this.selectedFeatureKey)) {
			this.selectedFeatureKey = undefined;
		}
		this.render();
		void this.refreshPushState();
	}

	public dispose(): void {
		this.cancellation?.cancel();
		this.cancellation?.dispose();
		this.workflowRunner.dispose();
		this.modelSubscription.dispose();
		this.panel?.dispose();
		this.panel = undefined;
	}

	private render(): void {
		if (this.panel !== undefined) {
			this.panel.webview.html = createDashboardHtml(this.features, this.selectedFeatureKey, this.activeView, this.project, this.sidebarCollapsed, this.hiddenArtifactViews, this.workflowState, this.workflowModels, this.workItems, this.loadingWorkItems, this.usesAzureDevOps(), getUiLanguage());
		}
	}

	private async handleMessage(message: WebviewMessage): Promise<void> {
		if (message.type === 'synthesizeSpeech' && typeof message.requestId === 'string' && typeof message.speechText === 'string') {
			await this.synthesizeSpeech(message.requestId, message.speechText);
			return;
		}

		if (message.type === 'loadWorkItems') {
			await this.loadWorkItems();
			return;
		}

		if (message.type === 'selectWorkItem' && (typeof message.workItemId === 'string' || typeof message.workItemId === 'number')) {
			await this.selectWorkItem(Number(message.workItemId));
			return;
		}

		if (message.type === 'createBranch' && typeof message.branchName === 'string') {
			await this.createBranch(message.branchName);
			return;
		}

		if (message.type === 'pushWorkflowStep' && typeof message.step === 'string' && isWorkflowStep(message.step)) {
			await this.pushWorkflowStep(message.step);
			return;
		}

		if (message.type === 'deleteFeature' && typeof message.featureKey === 'string') {
			await this.deleteFeature(message.featureKey);
			return;
		}

		if (message.type === 'openWorkItem' && this.workflowState.workItem !== undefined) {
			await vscode.env.openExternal(vscode.Uri.parse(this.workflowState.workItem.url));
			return;
		}

		if (message.type === 'changeWorkItem' && !this.workflowState.running) {
			this.workflowState = resetWorkflowWorkspace(this.workflowState);
			this.selectedFeatureKey = undefined;
			await Promise.all([
				this.persistWorkflowState(),
				this.context.workspaceState.update('speckitBoard.selectedFeature', undefined),
			]);
			this.render();
			return;
		}

		if (message.type === 'toggleArtifactView' && typeof message.view === 'string' && isOptionalArtifactView(message.view) && typeof message.hidden === 'boolean') {
			if (message.hidden) {
				this.hiddenArtifactViews.add(message.view);
				if (this.activeView === message.view) {
					this.activeView = 'overview';
					await this.context.workspaceState.update('speckitBoard.activeView', this.activeView);
				}
			} else {
				this.hiddenArtifactViews.delete(message.view);
			}
			await this.context.workspaceState.update('speckitBoard.hiddenArtifactViews', [...this.hiddenArtifactViews]);
			this.render();
			return;
		}

		if (message.type === 'setFeatureStatus' && typeof message.featureKey === 'string' && typeof message.status === 'string' && isFeatureStatus(message.status)) {
			await this.setFeatureStatus(message.featureKey, message.status);
			return;
		}

		if (message.type === 'selectModel' && typeof message.modelId === 'string') {
			this.workflowState = { ...this.workflowState, selectedModelId: message.modelId, error: undefined };
			await this.persistWorkflowState();
			return;
		}

		if (message.type === 'selectEffort' && typeof message.effort === 'string' && isWorkflowEffort(message.effort)) {
			this.workflowState = { ...this.workflowState, selectedEffort: message.effort, error: undefined };
			await this.persistWorkflowState();
			return;
		}

		if (message.type === 'selectWorkflowStep' && typeof message.step === 'string' && isWorkflowStep(message.step)) {
			if (this.workflowState.running) {
				return;
			}
			const feature = this.workflowState.workItem === undefined
				? undefined
				: this.features.find(candidate => candidate.id === String(this.workflowState.workItem?.id));
			if (!canNavigateWorkflowStep(this.workflowState.currentStep, message.step, completedWorkflowSteps(feature))) {
				this.workflowState = { ...this.workflowState, error: workflowStepLockedMessage(message.step) };
				this.render();
				return;
			}
			this.workflowState = { ...this.workflowState, currentStep: message.step, clarification: undefined, error: undefined };
			await this.persistWorkflowState();
			this.render();
			return;
		}

		if (message.type === 'resetWorkflowStep' && typeof message.step === 'string' && isWorkflowStep(message.step)) {
			if (this.workflowState.running) {
				return;
			}
			this.workflowState = resetWorkflowStepState(this.workflowState, message.step);
			await this.persistWorkflowState();
			this.render();
			return;
		}

		if (message.type === 'runWorkflow' && typeof message.instruction === 'string') {
			await this.runWorkflow(message.instruction);
			return;
		}

		if (message.type === 'answerWorkflow' && typeof message.answer === 'string') {
			const question = this.workflowState.clarification?.question;
			if (question !== undefined && message.answer.trim() !== '') {
				this.workflowState = { ...this.workflowState, clarification: undefined };
				await this.runWorkflow(`Answer to the question "${question}": ${message.answer.trim()}\n\nContinue the current step using this decision.`);
			}
			return;
		}

		if (message.type === 'cancelWorkflow') {
			this.cancellation?.cancel();
			return;
		}

		if (message.type === 'sidebar' && typeof message.collapsed === 'boolean') {
			this.sidebarCollapsed = message.collapsed;
			await this.context.workspaceState.update('speckitBoard.sidebarCollapsed', message.collapsed);
			return;
		}

		if (message.type === 'refresh') {
			await vscode.commands.executeCommand('speckitBoard.refresh');
			return;
		}

		if (message.type === 'selectDefaultSpecRoot') {
			await vscode.commands.executeCommand('speckitBoard.selectDefaultSpecRoot');
			return;
		}

		if (message.type === 'openDocs') {
			await vscode.env.openExternal(vscode.Uri.parse('https://github.com/github/spec-kit'));
			return;
		}

		if (message.type === 'exportDossier' && typeof message.featureKey === 'string') {
			await this.exportDossier(message.featureKey);
			return;
		}

		if (message.type === 'navigateLink'
			&& typeof message.featureKey === 'string'
			&& typeof message.target === 'string'
			&& typeof message.currentPath === 'string') {
			await this.navigateLink(message.featureKey, message.currentPath, message.target);
			return;
		}

		if (message.type === 'state'
			&& typeof message.featureKey === 'string'
			&& typeof message.view === 'string'
			&& (this.features.some(feature => feature.key === message.featureKey) || message.featureKey === '')
			&& isDashboardView(message.view)) {
			const nextFeatureKey = message.featureKey === '' ? undefined : message.featureKey;
			const changedFeature = this.selectedFeatureKey !== nextFeatureKey;
			this.selectedFeatureKey = nextFeatureKey;
			this.activeView = message.view;
			await Promise.all([
				this.context.workspaceState.update('speckitBoard.selectedFeature', nextFeatureKey),
				this.context.workspaceState.update('speckitBoard.activeView', message.view),
			]);
			if (changedFeature) {
				const selectedFeature = this.features.find(feature => feature.key === nextFeatureKey);
				if (selectedFeature === undefined) {
					this.workflowState = resetWorkflowWorkspace(this.workflowState);
					await this.persistWorkflowState();
					this.render();
				} else {
					await this.selectWorkItem(Number(selectedFeature.id), message.view);
				}
			}
			return;
		}

		if (message.type !== 'openSource'
			|| typeof message.uri !== 'string'
			|| typeof message.line !== 'number'
			|| typeof message.character !== 'number') {
			return;
		}

		const location = this.findLocation(message.uri, message.line, message.character);
		if (location === undefined) {
			return;
		}

		const document = await vscode.workspace.openTextDocument(vscode.Uri.parse(location.uri));
		const editor = await vscode.window.showTextDocument(document, { preview: true });
		const position = new vscode.Position(location.startLine, location.startCharacter);
		editor.selection = new vscode.Selection(position, position);
		editor.revealRange(new vscode.Range(position, position), vscode.TextEditorRevealType.InCenterIfOutsideViewport);
	}

	private async setFeatureStatus(featureKey: string, status: FeatureStatus): Promise<void> {
		const feature = this.features.find(candidate => candidate.key === featureKey);
		if (feature === undefined) {
			return;
		}
		const fileName = vscode.workspace.getConfiguration('speckitBoard', vscode.Uri.parse(feature.workspaceFolderUri)).get<string>('overrideFileName', '.speckit-board.json');
		const content = JSON.stringify({ version: 1, status, reason: 'Set manually in Spec Kit Dashboard', updatedAt: new Date().toISOString() }, null, 2) + '\n';
		await vscode.workspace.fs.writeFile(vscode.Uri.joinPath(vscode.Uri.parse(feature.rootUri), fileName), new TextEncoder().encode(content));
		await vscode.commands.executeCommand('speckitBoard.refresh');
	}

	private async synthesizeSpeech(requestId: string, text: string): Promise<void> {
		try {
			const audio = await this.speechSynthesisService.synthesize(text);
			await this.panel?.webview.postMessage({ type: 'speechAudio', requestId, audio });
		} catch (error) {
			await this.panel?.webview.postMessage({ type: 'speechError', requestId, message: errorMessage(error) });
		}
	}

	private async refreshWorkflowModels(): Promise<void> {
		const models = await vscode.lm.selectChatModels();
		this.workflowModels = normalizeWorkflowModels(models.map(model => ({ id: model.id, name: model.name, family: model.family, vendor: model.vendor })));
		if (this.workflowModels.length > 0 && !this.workflowModels.some(model => model.id === this.workflowState.selectedModelId)) {
			this.workflowState = { ...this.workflowState, selectedModelId: this.workflowModels[0].id };
			await this.persistWorkflowState();
		}
		this.render();
	}

	private async loadWorkItems(): Promise<void> {
		if (!this.usesAzureDevOps()) {
			this.workflowState = { ...this.workflowState, error: 'Azure DevOps integration is disabled. Select a local specification to start the workspace.' };
			this.render();
			return;
		}
		this.workflowState = { ...this.workflowState, error: undefined };
		this.render();
		if (!await configureAzureDevOpsIfMissing()) {
			return;
		}
		this.loadingWorkItems = true;
		this.render();
		try {
			this.workItems = await this.azureDevOpsRepository.getBacklog();
		} catch (error) {
			this.workflowState = { ...this.workflowState, error: errorMessage(error) };
		} finally {
			this.loadingWorkItems = false;
			await this.persistWorkflowState();
			this.render();
		}
	}

	private async selectWorkItem(id: number, targetView: DashboardView = 'workitem'): Promise<void> {
		if (!Number.isSafeInteger(id) || id <= 0) {
			this.workflowState = { ...this.workflowState, error: 'Enter a valid work item ID.' };
			this.render();
			return;
		}
		this.workflowState = { ...this.workflowState, error: undefined };
		this.render();
		try {
			const localFeature = this.features.find(candidate => candidate.id === String(id));
			let workItem: AzureDevOpsWorkItem;
			if (this.usesAzureDevOps()) {
				if (!await configureAzureDevOpsIfMissing()) {
					return;
				}
				workItem = this.workItems.find(item => item.id === id) ?? await this.azureDevOpsRepository.getWorkItem(id);
			} else if (localFeature !== undefined) {
				workItem = { id, title: localFeature.title, state: featureStatusLabel(localFeature.statusDecision.effective), url: '' };
			} else {
				this.workflowState = { ...this.workflowState, error: 'Select an existing local specification.' };
				this.render();
				return;
			}
			const branchName = suggestSpecBranchName(workItem);
			this.workflowState = {
				...initialWorkflowWorkspaceState,
				workItem,
				branchName,
				branchReady: this.project?.gitBranch === branchName,
				selectedModelId: this.workflowState.selectedModelId,
				selectedEffort: this.workflowState.selectedEffort,
				currentStep: this.inferWorkflowStep(workItem.id),
			};
			const feature = this.features.find(candidate => candidate.id === String(workItem.id));
			if (feature !== undefined) {
				this.selectedFeatureKey = feature.key;
				await this.context.workspaceState.update('speckitBoard.selectedFeature', feature.key);
			}
			this.activeView = targetView;
			await this.context.workspaceState.update('speckitBoard.activeView', this.activeView);
			await this.persistWorkflowState();
			await this.refreshPushState();
		} catch (error) {
			this.workflowState = { ...this.workflowState, error: errorMessage(error) };
		}
		this.render();
	}

	private usesAzureDevOps(): boolean {
		return vscode.workspace.getConfiguration('speckitBoard.azureDevOps').get<boolean>('enabled', false);
	}

	private async createBranch(branchName: string): Promise<void> {
		const workspaceUri = this.project?.workspaceUri;
		if (this.workflowState.workItem === undefined || workspaceUri === undefined || branchName.trim() === '') {
			this.workflowState = { ...this.workflowState, error: 'A work item and branch name must be selected.' };
			this.render();
			return;
		}
		this.workflowState = { ...this.workflowState, branchName: branchName.trim(), branchReady: false, error: undefined };
		this.render();
		try {
			await this.workflowGitRepository.createAndPushBranch(vscode.Uri.parse(workspaceUri), branchName);
			this.workflowState = { ...this.workflowState, branchReady: true };
			await vscode.commands.executeCommand('speckitBoard.refresh');
		} catch (error) {
			this.workflowState = { ...this.workflowState, error: errorMessage(error) };
		} finally {
			await this.persistWorkflowState();
			this.render();
		}
	}

	private async pushWorkflowStep(step: WorkflowStep): Promise<void> {
		const workItem = this.workflowState.workItem;
		const feature = workItem === undefined ? undefined : this.features.find(candidate => candidate.id === String(workItem.id));
		if (feature === undefined || this.workflowState.pushingStep !== undefined) {
			this.workflowState = { ...this.workflowState, error: 'The selected specification must exist before it can be pushed.' };
			this.render();
			return;
		}
		this.workflowState = { ...this.workflowState, pushingStep: step, error: undefined };
		this.render();
		try {
			const result = await this.workflowGitRepository.commitAndPushFeature(
				vscode.Uri.parse(feature.workspaceFolderUri),
				vscode.Uri.parse(feature.rootUri),
				feature.id,
				step,
				this.workflowState.branchReady === true ? this.workflowState.branchName : undefined,
			);
			this.workflowState = {
				...this.workflowState,
				pushedSteps: [...new Set([...(this.workflowState.pushedSteps ?? []), step])],
				timeline: [...this.workflowState.timeline, timelineEntry('status', result, step)],
			};
			await vscode.commands.executeCommand('speckitBoard.refresh');
		} catch (error) {
			this.workflowState = { ...this.workflowState, error: errorMessage(error) };
		} finally {
			this.workflowState = { ...this.workflowState, pushingStep: undefined };
			await this.refreshPushState();
		}
	}

	private async refreshPushState(): Promise<void> {
		const workItem = this.workflowState.workItem;
		const feature = workItem === undefined ? undefined : this.features.find(candidate => candidate.id === String(workItem.id));
		let currentBranch = this.project?.gitBranch;
		let hasPushableChanges = false;
		if (feature !== undefined) {
			try {
				const status = await this.workflowGitRepository.getFeatureStatus(
					vscode.Uri.parse(feature.workspaceFolderUri),
					vscode.Uri.parse(feature.rootUri),
				);
				currentBranch = status.branch;
				hasPushableChanges = status.hasChanges;
			} catch {
				// Git status is supplementary; the workflow remains usable without it.
			}
		}
		this.workflowState = { ...this.workflowState, currentBranch, hasPushableChanges };
		await this.persistWorkflowState();
		this.render();
	}

	private async deleteFeature(featureKey: string): Promise<void> {
		const feature = this.features.find(candidate => candidate.key === featureKey);
		if (feature === undefined) {
			return;
		}
		const confirmation = await vscode.window.showWarningMessage(
			`Delete specification ${feature.id} - ${feature.title}?`,
			{ modal: true, detail: `The complete folder ${vscode.Uri.parse(feature.rootUri).fsPath} will be moved to the trash. Git can still restore it afterwards.` },
			'Delete specification',
		);
		if (confirmation !== 'Delete specification') {
			return;
		}
		await vscode.workspace.fs.delete(vscode.Uri.parse(feature.rootUri), { recursive: true, useTrash: true });
		if (this.workflowState.workItem?.id === Number(feature.id)) {
			this.workflowState = resetWorkflowWorkspace(this.workflowState);
			await this.persistWorkflowState();
		}
		this.selectedFeatureKey = undefined;
		this.activeView = 'overview';
		await vscode.commands.executeCommand('speckitBoard.refresh');
	}

	private inferWorkflowStep(workItemId: number): WorkflowStep {
		const feature = this.features.find(candidate => candidate.id === String(workItemId));
		if (feature === undefined || !feature.artifacts.some(artifact => artifact.kind === 'spec' && artifact.exists)) {
			return 'specify';
		}
		if (!feature.artifacts.some(artifact => artifact.kind === 'plan' && artifact.exists)) {
			return 'plan';
		}
		if (!feature.artifacts.some(artifact => artifact.kind === 'tasks' && artifact.exists)) {
			return 'tasks';
		}
		return 'implement';
	}

	private async runWorkflow(instruction: string): Promise<void> {
		const workItem = this.workflowState.workItem;
		const modelId = this.workflowState.selectedModelId;
		if (workItem === undefined || modelId === undefined || this.workflowState.running) {
			const error = workItem === undefined
				? 'Select a specification or Azure DevOps work item first.'
				: modelId === undefined ? 'Select an AI model first.' : 'The current step is already running.';
			this.workflowState = { ...this.workflowState, error };
			this.render();
			return;
		}
		const step = this.workflowState.currentStep;
		const feature = this.features.find(candidate => candidate.id === String(workItem.id));
		const specBeforeClarify = step === 'clarify'
			? feature?.artifacts.find(artifact => artifact.kind === 'spec' && artifact.exists)?.markdown ?? ''
			: undefined;
		this.workflowState = {
			...this.workflowState,
			running: true,
			runningSince: Date.now(),
			clarification: undefined,
			clarifyChanges: step === 'clarify' ? undefined : this.workflowState.clarifyChanges,
			error: undefined,
			timeline: [...this.workflowState.timeline, timelineEntry('user', instruction.trim() || `Run ${step}`, step)],
		};
		await this.persistWorkflowState();
		this.render();
		this.cancellation = new vscode.CancellationTokenSource();
		try {
			const result = await this.workflowRunner.run({
				modelId,
				effort: this.workflowState.selectedEffort,
				step,
				workItem,
				instruction,
				featureDirectory: feature === undefined ? undefined : vscode.workspace.asRelativePath(vscode.Uri.parse(feature.rootUri), false),
			}, this.cancellation.token);
			await vscode.commands.executeCommand('speckitBoard.refresh');
			const refreshedFeature = this.features.find(candidate => candidate.id === String(workItem.id));
			const specAfterClarify = refreshedFeature?.artifacts.find(artifact => artifact.kind === 'spec' && artifact.exists)?.markdown ?? '';
			const nextStep = result.clarification === undefined ? this.inferWorkflowStep(workItem.id) : step;
			this.workflowState = {
				...this.workflowState,
				running: false,
				runningSince: undefined,
				currentStep: nextStep,
				clarification: result.clarification,
				clarifyChanges: step === 'clarify' && result.clarification === undefined
					? createClarifyChanges(specBeforeClarify ?? '', specAfterClarify)
					: this.workflowState.clarifyChanges,
				timeline: result.text === '' ? this.workflowState.timeline : [...this.workflowState.timeline, timelineEntry('assistant', result.text, step)],
			};
		} catch (error) {
			const cancelled = this.cancellation.token.isCancellationRequested;
			this.workflowState = {
				...this.workflowState,
				running: false,
				runningSince: undefined,
				error: cancelled ? undefined : errorMessage(error),
				timeline: [...this.workflowState.timeline, timelineEntry(cancelled ? 'status' : 'error', cancelled ? 'Execution cancelled.' : errorMessage(error), step)],
			};
		} finally {
			this.cancellation.dispose();
			this.cancellation = undefined;
			await this.refreshPushState();
		}
	}

	private async persistWorkflowState(): Promise<void> {
		await this.context.workspaceState.update('speckitBoard.workflowWorkspace', this.workflowState);
	}

	private async exportDossier(featureKey: string): Promise<void> {
		const feature = this.features.find(candidate => candidate.key === featureKey);
		if (feature === undefined) {
			return;
		}
		const target = await vscode.window.showSaveDialog({
			defaultUri: vscode.Uri.joinPath(vscode.Uri.parse(feature.rootUri), `${feature.id}-dossier.json`),
			filters: { JSON: ['json'] },
			saveLabel: 'Export dossier snapshot',
		});
		if (target === undefined) {
			return;
		}
		const snapshot = {
			exportedAt: new Date().toISOString(),
			project: this.project,
			feature,
		};
		await vscode.workspace.fs.writeFile(target, new TextEncoder().encode(`${JSON.stringify(snapshot, null, 2)}\n`));
		void vscode.window.showInformationMessage(`Spec Kit dossier exported to ${target.fsPath || target.path}.`);
	}

	private async navigateLink(featureKey: string, currentPath: string, target: string): Promise<void> {
		if (/^(?:https?|mailto):/iu.test(target)) {
			await vscode.env.openExternal(vscode.Uri.parse(target));
			return;
		}
		if (target.startsWith('#')) {
			return;
		}
		const feature = this.features.find(candidate => candidate.key === featureKey);
		if (feature === undefined || !feature.artifacts.some(artifact => artifact.relativePath === currentPath)) {
			return;
		}
		let decodedTarget: string;
		try {
			decodedTarget = decodeURIComponent(target.split(/[?#]/u)[0]);
		} catch {
			return;
		}
		const resolvedPath = pathPosix.normalize(pathPosix.join(pathPosix.dirname(currentPath), decodedTarget.replace(/^\.\//u, '')));
		if (resolvedPath.startsWith('../') || pathPosix.isAbsolute(resolvedPath)) {
			return;
		}
		const artifact = feature.artifacts.find(candidate => candidate.relativePath === resolvedPath);
		if (artifact?.exists !== true) {
			return;
		}
		const targetView = artifactView(artifact.kind);
		if (targetView !== undefined) {
			this.activeView = targetView;
			await this.context.workspaceState.update('speckitBoard.activeView', targetView);
			this.render();
			return;
		}
		await this.openLocation(createArtifactLocation(artifact));
	}

	private async openLocation(location: SourceLocation): Promise<void> {
		const document = await vscode.workspace.openTextDocument(vscode.Uri.parse(location.uri));
		const editor = await vscode.window.showTextDocument(document, { preview: true });
		const position = new vscode.Position(location.startLine, location.startCharacter);
		editor.selection = new vscode.Selection(position, position);
		editor.revealRange(new vscode.Range(position, position), vscode.TextEditorRevealType.InCenterIfOutsideViewport);
	}

	private findLocation(uri: string, line: number, character: number): SourceLocation | undefined {
		if (this.project?.constitution !== undefined) {
			const constitutionLocation = createArtifactLocation(this.project.constitution);
			if (matchesLocation(constitutionLocation, uri, line, character)) {
				return constitutionLocation;
			}
		}

		for (const feature of this.features) {
			for (const artifact of feature.artifacts) {
				if (!artifact.exists) {
					continue;
				}

				const locations = [createArtifactLocation(artifact), ...artifact.sections.map(section => section.location)];
				const match = locations.find(location => matchesLocation(location, uri, line, character));
				if (match !== undefined) {
					return match;
				}
			}

			const taskLocation = feature.tasks.map(task => task.location)
				.find(location => matchesLocation(location, uri, line, character));
			if (taskLocation !== undefined) {
				return taskLocation;
			}
		}

		return undefined;
	}
}

function createDashboardHtml(
	features: readonly FeatureModel[],
	selectedFeatureKey: string | undefined,
	activeView: DashboardView,
	project: ProjectDashboardModel | undefined,
	sidebarCollapsed: boolean,
	hiddenArtifactViews: ReadonlySet<DashboardView>,
	workflowState: WorkflowWorkspaceState,
	workflowModels: readonly WorkflowModelOption[],
	workItems: readonly AzureDevOpsWorkItem[],
	loadingWorkItems: boolean,
	azureDevOpsEnabled: boolean,
	language: UiLanguage,
): string {
	const nonce = randomBytes(16).toString('base64');
	const selectedKey = features.some(feature => feature.key === selectedFeatureKey) ? selectedFeatureKey : undefined;
	const workflowFeatureKey = features.find(feature => feature.id === String(workflowState.workItem?.id))?.key ?? '';
	const featureOptions = `<option value=""${selectedKey === undefined ? ' selected' : ''}>No selection</option>${features.map(feature => `<option value="${escapeHtml(feature.key)}"${feature.key === selectedKey ? ' selected' : ''}>${escapeHtml(`${feature.id} - ${feature.title}`)}</option>`).join('')}`;
	const navigation = createNavigation(features, selectedKey, activeView, project, hiddenArtifactViews, workflowState.workItem?.id);
	const featureViews = dashboardViews.filter(view => !isGlobalView(view));
	const views = features.flatMap(feature => featureViews.map(view => createFeatureView(feature, view, feature.key === selectedKey && view === activeView, project))).join('');
	const globalViews = dashboardViews.filter(isGlobalView).map(view => createGlobalView(view, activeView, project, features, workflowState, workflowModels, workItems, loadingWorkItems, azureDevOpsEnabled)).join('');
	const availability = Object.fromEntries(features.map(feature => [
		feature.key,
		Object.fromEntries(dashboardViews.map(view => [view, isViewAvailable(feature, view, project)])),
	]));
	const workflows = Object.fromEntries(features.map(feature => [feature.key, workflowForFeature(feature)]));
	const taskDetails = Object.fromEntries(features.flatMap(feature => feature.tasks.map(task => [taskKey(task), {
		id: task.id,
		title: displayTaskText(task),
		text: task.text,
		phase: task.phase,
		story: task.story,
		tags: task.tags,
		lane: effectiveTaskLane(task, feature),
		laneSource: task.laneSource,
		agent: task.agent,
		agentProfile: task.agentProfile,
		role: task.role,
		model: task.model,
		subtasksDone: task.subtasksDone,
		subtasksTotal: task.subtasksTotal,
		location: task.location,
	}])));
	const emptyState = features.length === 0
		? '<section class="empty"><h1>No Spec Kit features found</h1><p>Select a local folder containing your Spec Kit features.</p><button class="source-button" id="select-spec-root" type="button">Select Spec folder</button></section>'
		: '<section class="empty"><h1>No specification selected</h1><p>Select a specification above to open its artifacts.</p></section>';

	return `<!DOCTYPE html>
<html lang="en">
<head>
	<meta charset="UTF-8">
	<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'; media-src data:;">
	<meta name="viewport" content="width=device-width, initial-scale=1.0">
	<title>Spec Kit Dashboard</title>
	<style nonce="${nonce}">${dashboardStyles}${workflowStyles}</style>
</head>
<body>
	<header class="topbar">
		<div class="brand-mark" aria-hidden="true"><span></span><span></span><span></span></div>
		<div class="brand"><strong>Spec Kit</strong><span title="${escapeHtml(project?.projectPath ?? '')}">${escapeHtml(project?.workspaceName ?? 'Workspace dashboard')}${project?.isWorktree === true ? ' · worktree' : ''}</span></div>
		<div class="feature-field"><label for="feature-select">Specification</label><select id="feature-select"${features.length === 0 ? ' disabled' : ''}>${featureOptions}</select></div>
		<div class="top-actions"><button id="docs-button" type="button" title="Open Spec Kit documentation">Docs</button><button id="refresh-button" type="button" title="Refresh workspace">Refresh</button><div class="updated">${escapeHtml(project?.gitBranch ?? 'Local workspace')}<br><strong>${features.length} feature${features.length === 1 ? '' : 's'}</strong></div></div>
	</header>
	<div class="shell${sidebarCollapsed ? ' sidebar-collapsed' : ''}" id="shell"><nav class="sidebar" aria-label="Feature dashboard"><button class="sidebar-toggle" id="sidebar-toggle" type="button" title="Toggle sidebar">${sidebarCollapsed ? '&gt;' : '&lt;'}</button>${navigation}<p class="sidebar-update">Updated ${project === undefined ? 'now' : formatTimestamp(project.refreshedAt)}</p></nav><main class="content">${views}${globalViews}<div id="welcome-state"${isGlobalView(activeView) ? ' hidden' : ''}>${emptyState}</div></main></div>
	<div class="modal" id="task-modal" hidden><button class="modal-overlay" type="button" aria-label="Close task details"></button><section class="modal-dialog" role="dialog" aria-modal="true" aria-labelledby="task-modal-title"><header><div><p class="eyebrow" id="task-modal-id"></p><h2 id="task-modal-title"></h2></div><button class="modal-close" type="button" aria-label="Close task details">X</button></header><div class="modal-meta" id="task-modal-meta"></div><p class="modal-task-text" id="task-modal-text"></p><footer><button class="source-button" id="task-modal-source" type="button">Open source</button></footer></section></div>
	<script nonce="${nonce}">
		const vscode = acquireVsCodeApi();
		const featureSelect = document.getElementById('feature-select');
		const navItems = Array.from(document.querySelectorAll('.nav-item'));
		const views = Array.from(document.querySelectorAll('.view'));
		const shell = document.getElementById('shell');
		const sidebarToggle = document.getElementById('sidebar-toggle');
		const availability = ${JSON.stringify(availability)};
		const workflows = ${safeJson(workflows)};
		const taskDetails = ${safeJson(taskDetails)};
		const uiLanguage = ${JSON.stringify(language)};
		const germanTranslations = ${safeJson(germanTranslations())};
		const translate = value => uiLanguage === 'de' ? germanTranslations[value] ?? value : value;
		const workflowFeatureKey = ${JSON.stringify(workflowFeatureKey)};
		let activeView = ${JSON.stringify(activeView)};
		let activeSpeechControls;
		let activeAudio;
		let speechBlocks = [];
		let speechBlockIndex = 0;
		let speechPaused = false;
		let speechSession = 0;
		const speechRequests = new Map();
		const speechAudioCache = new Map();
		let speechSelectionTarget;
		let speechSelectionControls;
		const clearSpeechSelection = () => {
			for (const element of speechSelectionTarget?.querySelectorAll('.speech-selectable') ?? []) element.classList.remove('speech-selectable');
			speechSelectionTarget?.classList.remove('speech-selecting');
			speechSelectionControls?.classList.remove('selecting');
			speechSelectionTarget = undefined;
			speechSelectionControls = undefined;
		};
		const updateSpeechControls = () => {
			if (!activeSpeechControls) return;
			const pauseButton = activeSpeechControls.querySelector('[data-speech-action="pause"]');
			const previousButton = activeSpeechControls.querySelector('[data-speech-action="previous"]');
			const nextButton = activeSpeechControls.querySelector('[data-speech-action="next"]');
			pauseButton.textContent = speechPaused ? '\\u25B6' : '\\u23F8';
			pauseButton.title = translate(speechPaused ? 'Resume reading' : 'Pause reading');
			pauseButton.setAttribute('aria-label', pauseButton.title);
			pauseButton.disabled = activeAudio === undefined;
			previousButton.disabled = speechBlockIndex === 0;
			nextButton.disabled = speechBlockIndex >= speechBlocks.length - 1;
		};
		const resetSpeechControls = () => {
			clearSpeechSelection();
			document.querySelector('.speech-current')?.classList.remove('speech-current');
			if (activeSpeechControls) {
				activeSpeechControls.classList.remove('active');
				const startButton = activeSpeechControls.querySelector('[data-speech-action="start"]');
				startButton.innerHTML = '&#128266;';
				startButton.title = translate('Read or stop Markdown');
				for (const control of activeSpeechControls.querySelectorAll('[data-speech-action]:not([data-speech-action="start"]):not([data-speech-action="select"])')) control.disabled = true;
			}
			activeSpeechControls = undefined;
			activeAudio = undefined;
			speechBlocks = [];
			speechBlockIndex = 0;
			speechPaused = false;
			speechSession++;
			speechRequests.clear();
			speechAudioCache.clear();
		};
		const stopSpeech = () => {
			activeAudio?.pause();
			resetSpeechControls();
		};
		const createSpeechBlocks = target => {
			const blockElements = Array.from(target?.querySelectorAll('h1, h2, h3, h4, h5, h6, p, li, pre, th, td, blockquote') ?? [])
				.filter(element => !(element.matches('p') && element.closest('li')) && !(element.matches('blockquote') && element.querySelector('p')));
			const splitText = text => {
				const sentences = typeof Intl.Segmenter === 'function'
					? Array.from(new Intl.Segmenter(navigator.language, { granularity: 'sentence' }).segment(text), part => part.segment.trim())
					: text.match(/[^.!?]+[.!?]+|[^.!?]+$/gu)?.map(part => part.trim()) ?? [];
				return sentences.flatMap(sentence => {
					if (sentence.length <= 450) return [sentence];
					const chunks = [];
					for (const word of sentence.split(/\\s+/u)) {
						const last = chunks.at(-1);
						if (last === undefined || last.length + word.length + 1 > 450) chunks.push(word); else chunks[chunks.length - 1] += ' ' + word;
					}
					return chunks;
				});
			};
			return blockElements.flatMap(element => {
				const clone = element.cloneNode(true);
				if (clone instanceof HTMLElement && clone.matches('li')) for (const nestedList of clone.querySelectorAll('ul, ol')) nestedList.remove();
				const text = clone.textContent?.replace(/\\s+/gu, ' ').trim() ?? '';
				return splitText(text).filter(Boolean).map(segment => ({ text: segment, element }));
			});
		};
		const startSpeech = (controls, target, startElement) => {
			stopSpeech();
			speechBlocks = createSpeechBlocks(target);
			if (speechBlocks.length === 0) return;
			speechBlockIndex = startElement === undefined ? 0 : Math.max(0, speechBlocks.findIndex(block => block.element === startElement));
			activeSpeechControls = controls;
			controls.classList.add('active');
			for (const control of controls.querySelectorAll('[data-speech-action]')) control.disabled = false;
			speakSpeechBlock();
		};
		const requestSpeechAudio = index => {
			if (index < 0 || index >= speechBlocks.length || speechAudioCache.has(index)) return;
			if (Array.from(speechRequests.values()).some(request => request.index === index && request.session === speechSession)) return;
			const requestId = Date.now() + '-' + Math.random().toString(36).slice(2);
			speechRequests.set(requestId, { index, session: speechSession });
			vscode.postMessage({ type: 'synthesizeSpeech', requestId, speechText: speechBlocks[index].text });
		};
		const prefetchSpeechAudio = index => {
			for (let offset = 1; offset <= 3; offset++) requestSpeechAudio(index + offset);
		};
		const playSpeechAudio = index => {
			const audioData = speechAudioCache.get(index);
			if (audioData === undefined || !activeSpeechControls || index !== speechBlockIndex) return;
			if (activeAudio === undefined) {
				activeAudio = new Audio();
				activeAudio.addEventListener('ended', () => {
					if (!activeSpeechControls) return;
					speechBlockIndex++;
					if (speechBlockIndex >= speechBlocks.length) {
						stopSpeech();
						return;
					}
					speakSpeechBlock();
				});
				activeAudio.addEventListener('error', stopSpeech);
			}
			const audio = activeAudio;
			audio.src = 'data:audio/mpeg;base64,' + audioData;
			audio.currentTime = 0;
			const startButton = activeSpeechControls.querySelector('[data-speech-action="start"]');
			startButton.innerHTML = '&#128266;';
			startButton.title = translate('Read or stop Markdown');
			updateSpeechControls();
			prefetchSpeechAudio(index);
			void audio.play().catch(stopSpeech);
		};
		const speakSpeechBlock = () => {
			if (!activeSpeechControls || speechBlockIndex < 0 || speechBlockIndex >= speechBlocks.length) {
				stopSpeech();
				return;
			}
			document.querySelector('.speech-current')?.classList.remove('speech-current');
			const block = speechBlocks[speechBlockIndex];
			block.element.classList.add('speech-current');
			block.element.scrollIntoView({ behavior: 'smooth', block: 'center' });
			speechPaused = false;
			updateSpeechControls();
			const startButton = activeSpeechControls.querySelector('[data-speech-action="start"]');
			if (speechAudioCache.has(speechBlockIndex)) {
				playSpeechAudio(speechBlockIndex);
			} else {
				startButton.textContent = '\\u2026';
				startButton.title = translate('Generating audio');
				requestSpeechAudio(speechBlockIndex);
			}
		};
		const moveSpeechBlock = offset => {
			if (!activeSpeechControls) return;
			activeAudio?.pause();
			activeAudio = undefined;
			speechBlockIndex = Math.max(0, Math.min(speechBlocks.length - 1, speechBlockIndex + offset));
			speakSpeechBlock();
		};
		window.addEventListener('message', event => {
			const message = event.data;
			const request = speechRequests.get(message.requestId);
			if (request === undefined) return;
			speechRequests.delete(message.requestId);
			if (request.session !== speechSession) return;
			if (message.type === 'speechError') {
				if (request.index === speechBlockIndex) {
					if (activeSpeechControls) activeSpeechControls.title = translate('Reading failed:') + ' ' + message.message;
					stopSpeech();
				}
				return;
			}
			if (message.type !== 'speechAudio' || !activeSpeechControls) return;
			speechAudioCache.set(request.index, message.audio);
			if (request.index === speechBlockIndex && activeAudio === undefined) playSpeechAudio(request.index);
		});
		function updateView() {
			stopSpeech();
			const featureKey = featureSelect?.value ?? '';
			for (const navItem of navItems) {
				navItem.classList.toggle('active', navItem.dataset.view === activeView);
				navItem.disabled = availability[featureKey]?.[navItem.dataset.view] === false;
				const status = featureKey === workflowFeatureKey ? workflows[featureKey]?.[navItem.dataset.view] : undefined;
				if (status) {
					const icon = navItem.querySelector('.nav-icon');
					icon.textContent = status === 'complete' ? '✅' : status === 'in-progress' ? '🔄' : '⏳';
					icon.title = translate(status === 'complete' ? 'Completed' : status === 'in-progress' ? 'In progress' : 'Pending');
				}
				if (!status && navItem.dataset.workflowArtifact === 'true') {
					const icon = navItem.querySelector('.nav-icon');
					icon.textContent = navItem.dataset.defaultIcon;
					icon.title = '';
				}
			}
			for (const view of views) view.hidden = (view.dataset.feature !== featureKey && view.dataset.feature !== '__global__') || view.dataset.view !== activeView;
			const welcome = document.getElementById('welcome-state');
			if (welcome) welcome.hidden = activeView === 'workspace' || activeView === 'constitution' || activeView === 'glossary' || activeView === 'diagnostics';
			vscode.postMessage({ type: 'state', featureKey, view: activeView });
		}
		featureSelect?.addEventListener('change', updateView);
		for (const navItem of navItems) navItem.addEventListener('click', () => { if (!navItem.disabled) { activeView = navItem.dataset.view; updateView(); } });
		for (const toggle of document.querySelectorAll('[data-artifact-visibility]')) toggle.addEventListener('change', () => vscode.postMessage({ type: 'toggleArtifactView', view: toggle.dataset.artifactVisibility, hidden: !toggle.checked }));
		document.getElementById('refresh-button')?.addEventListener('click', () => vscode.postMessage({ type: 'refresh' }));
		document.getElementById('select-spec-root')?.addEventListener('click', () => vscode.postMessage({ type: 'selectDefaultSpecRoot' }));
		document.getElementById('docs-button')?.addEventListener('click', () => vscode.postMessage({ type: 'openDocs' }));
		document.getElementById('diagnostics-refresh')?.addEventListener('click', () => vscode.postMessage({ type: 'refresh' }));
		document.getElementById('load-workitems')?.addEventListener('click', () => vscode.postMessage({ type: 'loadWorkItems' }));
		document.getElementById('workitem-form')?.addEventListener('submit', event => {
			event.preventDefault();
			vscode.postMessage({ type: 'selectWorkItem', workItemId: document.getElementById('workitem-id')?.value ?? '' });
		});
		document.getElementById('branch-form')?.addEventListener('submit', event => {
			event.preventDefault();
			vscode.postMessage({ type: 'createBranch', branchName: document.getElementById('branch-name')?.value ?? '' });
		});
		for (const workItem of document.querySelectorAll('[data-workitem-id]')) workItem.addEventListener('click', () => vscode.postMessage({ type: 'selectWorkItem', workItemId: workItem.dataset.workitemId }));
		const backlogSearch = document.getElementById('backlog-search');
		const backlogState = document.getElementById('backlog-state');
		const backlogAssignee = document.getElementById('backlog-assignee');
		const backlogItems = Array.from(document.querySelectorAll('[data-backlog-item]'));
		const filterBacklog = () => {
			const query = (backlogSearch?.value ?? '').trim().toLocaleLowerCase();
			const state = backlogState?.value ?? '';
			const assignee = backlogAssignee?.value ?? '';
			let visible = 0;
			for (const item of backlogItems) {
				const matches = (query === '' || item.dataset.search?.includes(query))
					&& (state === '' || item.dataset.state === state)
					&& (assignee === '' || item.dataset.assignee === assignee);
				item.hidden = !matches;
				if (matches) visible++;
			}
			const count = document.getElementById('backlog-result-count');
			if (count) count.textContent = uiLanguage === 'de' ? visible + ' von ' + backlogItems.length + ' Workitems' : visible + ' of ' + backlogItems.length + ' work items';
			const empty = document.getElementById('backlog-empty');
			if (empty) empty.hidden = visible !== 0;
		};
		backlogSearch?.addEventListener('input', filterBacklog);
		backlogState?.addEventListener('change', filterBacklog);
		backlogAssignee?.addEventListener('change', filterBacklog);
		document.getElementById('backlog-reset')?.addEventListener('click', () => {
			if (backlogSearch) backlogSearch.value = '';
			if (backlogState) backlogState.value = '';
			if (backlogAssignee) backlogAssignee.value = '';
			filterBacklog();
			backlogSearch?.focus();
		});
		document.getElementById('open-workitem')?.addEventListener('click', () => vscode.postMessage({ type: 'openWorkItem' }));
		document.getElementById('change-workitem')?.addEventListener('click', () => vscode.postMessage({ type: 'changeWorkItem' }));
		document.getElementById('workflow-model')?.addEventListener('change', event => vscode.postMessage({ type: 'selectModel', modelId: event.currentTarget.value }));
		document.getElementById('workflow-effort')?.addEventListener('change', event => vscode.postMessage({ type: 'selectEffort', effort: event.currentTarget.value }));
		for (const step of document.querySelectorAll('[data-workflow-step]')) step.addEventListener('click', () => vscode.postMessage({ type: 'selectWorkflowStep', step: step.dataset.workflowStep }));
		for (const reset of document.querySelectorAll('[data-reset-workflow-step]')) reset.addEventListener('click', () => vscode.postMessage({ type: 'resetWorkflowStep', step: reset.dataset.resetWorkflowStep }));
		for (const push of document.querySelectorAll('[data-push-workflow-step]')) push.addEventListener('click', () => vscode.postMessage({ type: 'pushWorkflowStep', step: push.dataset.pushWorkflowStep }));
		for (const remove of document.querySelectorAll('[data-delete-feature]')) remove.addEventListener('click', () => vscode.postMessage({ type: 'deleteFeature', featureKey: remove.dataset.deleteFeature }));
		for (const status of document.querySelectorAll('[data-feature-status]')) status.addEventListener('click', () => vscode.postMessage({ type: 'setFeatureStatus', featureKey: status.dataset.featureKey, status: status.dataset.featureStatus }));
		document.getElementById('workflow-form')?.addEventListener('submit', event => {
			event.preventDefault();
			vscode.postMessage({ type: 'runWorkflow', instruction: document.getElementById('workflow-instruction')?.value ?? '' });
		});
		document.getElementById('workflow-cancel')?.addEventListener('click', () => vscode.postMessage({ type: 'cancelWorkflow' }));
		const timeline = document.querySelector('.timeline');
		if (timeline) timeline.scrollTop = timeline.scrollHeight;
		const elapsed = document.querySelector('[data-agent-elapsed]');
		if (elapsed) {
			const updateElapsed = () => {
				const seconds = Math.max(0, Math.floor((Date.now() - Number(elapsed.dataset.start)) / 1000));
				elapsed.textContent = translate('Running for') + ' ' + Math.floor(seconds / 60) + ':' + String(seconds % 60).padStart(2, '0');
			};
			updateElapsed();
			setInterval(updateElapsed, 1000);
		}
		const answerWorkflow = answer => { if (answer.trim() !== '') vscode.postMessage({ type: 'answerWorkflow', answer }); };
		for (const option of document.querySelectorAll('[data-workflow-answer]')) option.addEventListener('click', () => answerWorkflow(option.dataset.workflowAnswer ?? ''));
		document.getElementById('clarification-form')?.addEventListener('submit', event => {
			event.preventDefault();
			answerWorkflow(document.getElementById('clarification-answer')?.value ?? '');
		});
		for (const link of document.querySelectorAll('[data-open-workitem]')) link.addEventListener('click', () => vscode.postMessage({ type: 'openWorkItem' }));
		for (const link of document.querySelectorAll('[data-navigate-view]')) link.addEventListener('click', () => {
			activeView = link.dataset.navigateView;
			updateView();
		});
		sidebarToggle?.addEventListener('click', () => {
			const collapsed = shell.classList.toggle('sidebar-collapsed');
			sidebarToggle.textContent = collapsed ? '>' : '<';
			vscode.postMessage({ type: 'sidebar', collapsed });
		});
		for (const sourceLink of document.querySelectorAll('[data-uri]')) sourceLink.addEventListener('click', event => {
			event.preventDefault();
			vscode.postMessage({ type: 'openSource', uri: sourceLink.dataset.uri, line: Number(sourceLink.dataset.line), character: Number(sourceLink.dataset.character) });
		});
		for (const artifactLink of document.querySelectorAll('[data-artifact-link]')) artifactLink.addEventListener('click', event => {
			event.preventDefault();
			if (artifactLink.dataset.target?.startsWith('#')) {
				document.getElementById(artifactLink.dataset.target.slice(1))?.scrollIntoView({ behavior: 'smooth', block: 'start' });
				return;
			}
			vscode.postMessage({ type: 'navigateLink', featureKey: featureSelect?.value ?? '', target: artifactLink.dataset.target, currentPath: artifactLink.closest('[data-artifact-path]')?.dataset.artifactPath ?? '' });
		});
		for (const controls of document.querySelectorAll('[data-read-artifact]')) {
			const startButton = controls.querySelector('[data-speech-action="start"]');
			const currentView = controls.closest('.view');
			const target = Array.from(currentView?.querySelectorAll('[data-artifact-path]') ?? []).find(candidate => candidate.dataset.artifactPath === controls.dataset.readArtifact);
			startButton.addEventListener('click', () => {
				if (activeSpeechControls === controls) {
					stopSpeech();
					return;
				}
				startSpeech(controls, target);
			});
			controls.querySelector('[data-speech-action="select"]').addEventListener('click', () => {
				const selectingThisDocument = speechSelectionControls === controls;
				stopSpeech();
				if (selectingThisDocument || !target) return;
				for (const block of createSpeechBlocks(target)) block.element.classList.add('speech-selectable');
				speechSelectionTarget = target;
				speechSelectionControls = controls;
				target.classList.add('speech-selecting');
				controls.classList.add('selecting');
			});
			target?.addEventListener('click', event => {
				if (speechSelectionControls !== controls || event.target.closest('button, a')) return;
				const selectedElement = event.target.closest('.speech-selectable');
				if (!selectedElement || !target.contains(selectedElement)) return;
				event.preventDefault();
				startSpeech(controls, target, selectedElement);
			});
			controls.querySelector('[data-speech-action="pause"]').addEventListener('click', () => {
				if (activeSpeechControls !== controls || !activeAudio) return;
				if (speechPaused) void activeAudio.play().catch(stopSpeech); else activeAudio.pause();
				speechPaused = !speechPaused;
				updateSpeechControls();
			});
			controls.querySelector('[data-speech-action="previous"]').addEventListener('click', () => moveSpeechBlock(-1));
			controls.querySelector('[data-speech-action="next"]').addEventListener('click', () => moveSpeechBlock(1));
		}
		const modal = document.getElementById('task-modal');
		const closeModal = () => { modal.hidden = true; };
		for (const close of modal.querySelectorAll('.modal-overlay, .modal-close')) close.addEventListener('click', closeModal);
		for (const card of document.querySelectorAll('[data-task-key]')) card.addEventListener('click', () => {
			const task = taskDetails[card.dataset.taskKey];
			if (!task) return;
			document.getElementById('task-modal-id').textContent = task.id;
			document.getElementById('task-modal-title').textContent = task.title;
			document.getElementById('task-modal-text').textContent = task.text;
			const meta = [task.lane ? translate('Lane:') + ' ' + task.lane + ' (' + task.laneSource + ')' : '', task.phase ? translate('Phase:') + ' ' + task.phase : '', task.story ? translate('Story:') + ' ' + task.story : '', task.agent ? translate('Agent:') + ' ' + task.agent : translate('Agent metadata unavailable'), task.agentProfile ? translate('Profile:') + ' ' + task.agentProfile : '', task.role ? translate('Role:') + ' ' + task.role : '', task.model ? translate('Model:') + ' ' + task.model : '', task.subtasksTotal > 0 ? task.subtasksDone + '/' + task.subtasksTotal + ' ' + translate('subtasks') : ''].filter(Boolean);
			document.getElementById('task-modal-meta').replaceChildren(...meta.map(value => { const span = document.createElement('span'); span.textContent = value; return span; }));
			const source = document.getElementById('task-modal-source');
			source.dataset.uri = task.location.uri;
			source.dataset.line = String(task.location.startLine);
			source.dataset.character = String(task.location.startCharacter);
			modal.hidden = false;
		});
		document.getElementById('task-modal-source')?.addEventListener('click', event => {
			const source = event.currentTarget;
			vscode.postMessage({ type: 'openSource', uri: source.dataset.uri, line: Number(source.dataset.line), character: Number(source.dataset.character) });
			closeModal();
		});
		document.addEventListener('keydown', event => { if (event.key === 'Escape' && !modal.hidden) closeModal(); });
		for (const toolbar of document.querySelectorAll('.dossier-toolbar')) {
			const view = toolbar.closest('.view');
			const panel = toolbar.closest('.panel');
			const search = toolbar.querySelector('.dossier-search');
			const artifactClass = toolbar.querySelector('.dossier-class');
			const required = toolbar.querySelector('.dossier-required');
			const filterDossier = () => {
				const query = (search?.value ?? '').trim().toLocaleLowerCase();
				for (const tile of panel.querySelectorAll('.artifact-tile')) {
					const visible = (query === '' || tile.dataset.search.includes(query)) && (artifactClass?.value === 'all' || tile.dataset.class === artifactClass?.value) && (!required?.checked || tile.dataset.required === 'true');
					tile.hidden = !visible;
				}
			};
			for (const control of [search, artifactClass, required]) control?.addEventListener('input', filterDossier);
			toolbar.querySelector('.dossier-export')?.addEventListener('click', () => vscode.postMessage({ type: 'exportDossier', featureKey: view?.dataset.feature ?? '' }));
		}
		if (uiLanguage === 'de') {
			const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
			while (walker.nextNode()) {
				const node = walker.currentNode;
				if (node.parentElement?.closest('[data-preserve-language]')) continue;
				const value = node.textContent?.trim();
				if (value && germanTranslations[value]) node.textContent = node.textContent.replace(value, germanTranslations[value]);
			}
			for (const element of document.querySelectorAll('[title], [aria-label], [placeholder]')) {
				for (const attribute of ['title', 'aria-label', 'placeholder']) {
					const value = element.getAttribute(attribute);
					if (value && germanTranslations[value]) element.setAttribute(attribute, germanTranslations[value]);
				}
			}
		}
		const glossarySearch = document.getElementById('glossary-search');
		const glossaryTabs = Array.from(document.querySelectorAll('.glossary-tab'));
		let glossaryFilter = 'all';
		function filterGlossary() {
			const query = (glossarySearch?.value ?? '').trim().toLocaleLowerCase();
			let visible = 0;
			for (const card of document.querySelectorAll('.glossary-card')) {
				const matchesStatus = glossaryFilter === 'all' || card.dataset.status === glossaryFilter;
				const matchesQuery = query === '' || card.dataset.search.includes(query);
				card.hidden = !matchesStatus || !matchesQuery;
				if (!card.hidden) visible++;
			}
			const count = document.getElementById('glossary-result-count');
			if (count) count.textContent = visible + ' ' + translate('terms');
		}
		glossarySearch?.addEventListener('input', filterGlossary);
		for (const tab of glossaryTabs) tab.addEventListener('click', () => {
			glossaryFilter = tab.dataset.filter;
			for (const candidate of glossaryTabs) candidate.classList.toggle('active', candidate === tab);
			filterGlossary();
		});
		for (const letter of document.querySelectorAll('.alpha-button')) letter.addEventListener('click', () => {
			document.querySelector('.glossary-card[data-letter="' + letter.dataset.letter + '"]')?.scrollIntoView({ behavior: 'smooth', block: 'center' });
		});
	</script>
</body>
</html>`;
}

function createNavigation(features: readonly FeatureModel[], selectedKey: string | undefined, activeView: DashboardView, project: ProjectDashboardModel | undefined, hiddenArtifactViews: ReadonlySet<DashboardView>, workItemId: number | undefined): string {
	const selectedFeature = features.find(feature => feature.key === selectedKey);
	const createItems = (section: NavigationItem['section']): string => navigationItems.filter(item => item.section === section).map(item => {
		if (isOptionalArtifactView(item.view) && hiddenArtifactViews.has(item.view)) {
			return '';
		}
			const available = selectedFeature === undefined || isViewAvailable(selectedFeature, item.view, project);
		const status = selectedFeature === undefined || selectedFeature.id !== String(workItemId) ? undefined : workflowForFeature(selectedFeature)[item.view];
		const icon = status === 'complete' ? '✅' : status === 'in-progress' ? '🔄' : status === 'pending' ? '⏳' : item.icon;
		const iconTitle = status === 'complete' ? 'Completed' : status === 'in-progress' ? 'In progress' : status === 'pending' ? 'Pending' : '';
		return `<button class="nav-item${item.view === activeView ? ' active' : ''}" type="button" data-view="${item.view}" data-default-icon="${item.icon}"${section === 'workflowArtifacts' ? ' data-workflow-artifact="true" data-preserve-language' : ''}${available ? '' : ' disabled'}><span class="nav-icon"${iconTitle === '' ? '' : ` title="${iconTitle}"`}>${escapeHtml(icon)}</span><span>${escapeHtml(item.label)}</span></button>`;
		}).join('');
	const visibilityOptions = navigationItems.filter(item => item.section === 'workflowArtifacts' || item.section === 'supportingArtifacts' || item.section === 'system').map(item => {
		const fixed = item.section === 'workflowArtifacts';
		const paths = navigationItemPaths(item, selectedFeature, project);
		return `<label class="nav-config-item"${fixed ? ' data-preserve-language' : ''}><input type="checkbox" data-artifact-visibility="${item.view}"${fixed || !hiddenArtifactViews.has(item.view) ? ' checked' : ''}${fixed ? ' disabled' : ''}><span><strong>${escapeHtml(item.label)}</strong><small>${escapeHtml(paths)}</small></span></label>`;
	}).join('');
	const top = `<div class="nav-top">${createItems('top')}</div>`;
	const workflow = `<details class="nav-group" open><summary>Workflow</summary>${createItems('workflow')}</details>`;
	const artifacts = `<details class="nav-group" open><summary>Artifacts</summary><details class="nav-subgroup" open><summary>Workflow artifacts</summary>${createItems('workflowArtifacts')}</details><details class="nav-subgroup" open><summary>Supporting artifacts</summary>${createItems('supportingArtifacts')}</details></details>`;
	const system = `<details class="nav-group" open><summary>System</summary>${createItems('system')}</details>`;
	const configuration = `<details class="nav-config"><summary>Customize view</summary><div>${visibilityOptions}</div></details>`;
	return `${top}${workflow}${artifacts}${system}${configuration}`;
}

function navigationItemPaths(item: NavigationItem, feature: FeatureModel | undefined, project: ProjectDashboardModel | undefined): string {
	if (item.view === 'constitution') {
		return project?.constitution?.relativePath ?? 'constitution.md';
	}
	if (item.view === 'glossary') {
		return project?.glossarySource ?? 'Glossary';
	}
	if (item.view === 'diagnostics') {
		return 'Workspace diagnostics';
	}
	const kind = item.view === 'contracts' ? 'contract' : item.view === 'checklists' ? 'checklist' : item.view;
	const paths = feature?.artifacts.filter(artifact => artifact.kind === kind && artifact.exists).map(artifact => artifact.relativePath) ?? [];
	return paths.length === 0 ? `${item.label} (no file yet)` : paths.join(', ');
}

function createFeatureView(feature: FeatureModel, view: DashboardView, visible: boolean, project: ProjectDashboardModel | undefined): string {
	let content: string;
	if (view === 'overview') {
		content = createOverview(feature, project);
	} else if (view === 'implement') {
		content = createImplementationBoard(feature);
	} else if (view === 'contracts') {
		content = createArtifactCollection(feature, 'contract', 'Contracts');
	} else if (view === 'checklists') {
		content = createArtifactCollection(feature, 'checklist', 'Checklists');
	} else {
		content = createArtifactPage(feature, view);
	}
	return `<section class="view" data-feature="${escapeHtml(feature.key)}" data-view="${view}"${visible ? '' : ' hidden'}>${content}</section>`;
}

function createGlobalView(view: DashboardView, activeView: DashboardView, project: ProjectDashboardModel | undefined, features: readonly FeatureModel[], workflowState: WorkflowWorkspaceState, workflowModels: readonly WorkflowModelOption[], workItems: readonly AzureDevOpsWorkItem[], loadingWorkItems: boolean, azureDevOpsEnabled: boolean): string {
	let content: string;
	if (view === 'workitem') {
		content = createWorkItemSelection(workflowState, workItems, loadingWorkItems, azureDevOpsEnabled);
	} else if (view === 'workspace') {
		content = createWorkflowWorkspace(workflowState, workflowModels, features);
	} else if (view === 'constitution') {
		content = createConstitution(project);
	} else if (view === 'glossary') {
		content = createGlossary(project);
	} else {
		content = createDiagnostics(project, features);
	}
	return `<section class="view" data-feature="__global__" data-view="${view}"${view === activeView ? '' : ' hidden'}>${content}</section>`;
}

function createWorkItemSelection(state: WorkflowWorkspaceState, workItems: readonly AzureDevOpsWorkItem[], loadingWorkItems: boolean, azureDevOpsEnabled: boolean): string {
	const selected = state.workItem === undefined ? '' : `<section class="panel selected-workitem"><div class="selected-workitem-heading"><div><p class="eyebrow">2 · Create branch (optional)</p><h2>#${state.workItem.id} · ${escapeHtml(state.workItem.title)}</h2><p>${escapeHtml(state.workItem.state)}${state.workItem.assignedTo === undefined ? '' : ` · ${escapeHtml(state.workItem.assignedTo)}`}</p></div></div><form id="branch-form" class="branch-form"><label for="branch-name">Suggested branch name</label><div><input id="branch-name" type="text" value="${escapeHtml(state.branchName ?? suggestSpecBranchName(state.workItem))}" spellcheck="false" aria-label="Branch name"><button type="submit">${state.branchReady === true ? 'Push branch again' : 'Create and push branch'}</button></div></form>${state.branchReady === true ? '<p class="branch-ready">The branch is created and connected to origin.</p>' : '<p class="workflow-empty">You can skip this step and continue in the current branch.</p>'}<button type="button" data-navigate-view="workspace">Open workspace</button></section>`;
	const selector = azureDevOpsEnabled ? createWorkItemSelector(loadingWorkItems) : '<section class="workflow-start panel"><div><p class="eyebrow">Local specifications</p><h2>Select a specification</h2><p>Choose a specification from the list above to start the guided workspace. Azure DevOps is disabled and no connection will be made.</p></div></section>';
	return `<header class="view-header workflow-hero"><div><p class="eyebrow">${state.workItem === undefined ? 'Workflow' : `Current work item #${state.workItem.id}`}</p><h1>${state.workItem === undefined ? 'Select work item' : escapeHtml(state.workItem.title)}</h1><p>Select the specification to use in the guided workspace.</p></div></header>${state.error === undefined ? '' : `<p class="workflow-error">${escapeHtml(state.error)}</p>`}<div class="workflow-landing">${selector}${selected}</div>${!azureDevOpsEnabled || workItems.length === 0 ? '' : createWorkflowBacklog(workItems, state.workItem)}`;
}

function createWorkItemSelector(loadingWorkItems: boolean): string {
	return `<section class="workflow-start panel"><div><p class="eyebrow">1 · Azure DevOps</p><h2>Select a work item</h2><p>Enter a work item ID or load the configured Feature backlog.</p></div><form id="workitem-form"><input id="workitem-id" type="number" min="1" inputmode="numeric" placeholder="Work item ID" aria-label="Azure DevOps work item ID"><button type="submit">Select</button></form><button class="source-button" id="load-workitems" type="button"${loadingWorkItems ? ' disabled' : ''}>${loadingWorkItems ? 'Loading backlog...' : 'Load features'}</button></section>`;
}

function createWorkflowWorkspace(state: WorkflowWorkspaceState, models: readonly WorkflowModelOption[], features: readonly FeatureModel[]): string {
	const workItem = state.workItem;
	const matchingFeature = workItem === undefined ? undefined : features.find(feature => feature.id === String(workItem.id));
	const modelOptions = models.map(model => `<option value="${escapeHtml(model.id)}"${model.id === state.selectedModelId ? ' selected' : ''}>${escapeHtml(model.name === 'Auto' ? model.name : `${model.name} · ${model.family}`)}</option>`).join('');
	const effortOptions = workflowEfforts.map(effort => `<option value="${effort}"${effort === state.selectedEffort ? ' selected' : ''}>${escapeHtml(workflowEffortLabel(effort))}</option>`).join('');
	if (workItem === undefined) {
		return `<header class="view-header workflow-hero"><div><p class="eyebrow">Workflow</p><h1>Spec Kit workspace</h1><p>Select a specification or work item to start the guided workflow.</p></div><button class="source-button" type="button" data-navigate-view="workitem">Select work item</button></header>`;
	}

	const completedSteps = completedWorkflowSteps(matchingFeature);
	const steps = workflowSteps.map(step => {
		const canNavigate = canNavigateWorkflowStep(state.currentStep, step, completedSteps);
		const disabled = state.running || !canNavigate;
		const canReset = !state.running && canNavigate;
		const status = step === 'clarify'
			? state.currentStep === 'clarify' ? 'current' : 'optional'
			: state.currentStep === step ? 'current' : completedSteps.has(step) ? 'complete' : 'pending';
		const marker = step === 'clarify' ? '?' : status === 'complete' ? '✓' : workflowStepNumber(step);
		const hint = state.running ? 'Skill is running' : canNavigate ? workflowStepHint(step) : workflowStepLockedHint(step);
		return `<div class="workflow-step-item"><button type="button" class="workflow-step ${status}${canNavigate ? '' : ' locked'}" data-workflow-step="${step}"${disabled ? ' disabled' : ''} title="${escapeHtml(hint)}"><span>${marker}</span><strong>${workflowStepLabel(step)}</strong><small>${escapeHtml(hint)}</small></button><button class="workflow-step-reset" type="button" data-reset-workflow-step="${step}" title="Reset ${escapeHtml(workflowStepLabel(step))}" aria-label="Reset ${escapeHtml(workflowStepLabel(step))}"${canReset ? '' : ' disabled'}>&#8634;</button></div>`;
	}).join('');
	const artifacts = createWorkflowArtifactOverview(matchingFeature);
	const stepTimeline = state.timeline.filter(entry => entry.step === state.currentStep);
	const timeline = stepTimeline.length === 0 && !state.running
		? '<p class="workflow-empty">No interaction yet. Add relevant guidance below and start the current step.</p>'
		: stepTimeline.map(entry => createWorkflowChatEntry(entry)).join('');
	const runningEntry = state.running ? createRunningSkillEntry(state, stepTimeline) : '';
	const clarification = state.clarification === undefined ? '' : `<section class="clarification"><p class="eyebrow">Question</p><h3>${escapeHtml(state.clarification.question)}</h3>${state.clarification.options.length === 0 ? '' : `<div class="clarification-options">${state.clarification.options.map(createClarificationOption).join('')}</div>`}<form id="clarification-form"><textarea id="clarification-answer" rows="3" placeholder="Your answer" aria-label="Answer the question"></textarea><button type="submit">Answer and continue</button></form></section>`;
	const clarifySpec = state.clarifyChanges === undefined ? '' : createClarifyChangesPreview(state.clarifyChanges);

	return `<header class="view-header workflow-header"><div><p class="eyebrow">Work item #${workItem.id}</p><h1>${escapeHtml(workItem.title)}</h1><p>${escapeHtml(workItem.state)}${workItem.assignedTo === undefined ? '' : ` · ${escapeHtml(workItem.assignedTo)}`}</p></div><div class="workflow-header-actions"><span class="workflow-mode">${escapeHtml(workflowStepLabel(state.currentStep))}</span><button class="source-button" type="button" data-navigate-view="workitem">Change work item</button>${workItem.url === '' ? '' : '<button class="source-button" id="open-workitem" type="button">Open in DevOps</button>'}</div></header>
		${state.error === undefined ? '' : `<p class="workflow-error">${escapeHtml(state.error)}</p>`}
		<nav class="workflow-steps" aria-label="Spec Kit steps">${steps}</nav>
		<div class="workflow-layout"><div class="workflow-primary"><section class="panel workflow-conversation"><div class="panel-heading agent-chat-heading"><div><p class="eyebrow"><span>Skill run</span> · <span>${escapeHtml(workflowStepLabel(state.currentStep))}</span></p><h2>${escapeHtml(workflowSkills[state.currentStep])}</h2></div><span class="agent-state ${state.running ? 'running' : ''}">${state.running ? 'Running' : 'Ready'}</span></div><div class="timeline" aria-live="polite">${timeline}${runningEntry}</div>${clarification}<form id="workflow-form" class="workflow-composer"><textarea id="workflow-instruction" rows="4" placeholder="Message ${escapeHtml(workflowSkills[state.currentStep])} ..." aria-label="Message the skill for the current workflow step"${state.running || state.clarification !== undefined ? ' disabled' : ''}></textarea><div><span>${state.running ? 'The skill is processing your message.' : 'Enter inserts a new line · Send starts the skill'}</span>${state.running ? '' : `<button type="submit"${state.clarification !== undefined ? ' disabled' : ''}>${stepTimeline.length === 0 ? 'Start step' : 'Send'}</button>`}</div></form></section>${clarifySpec}</div>
		<aside class="workflow-aside">${createWorkflowPushPanel(state, matchingFeature)}<section class="panel workflow-settings"><p class="eyebrow">Execution</p><label>Skill</label><strong class="workflow-agent">${escapeHtml(workflowSkills[state.currentStep])}</strong><label for="workflow-model">Implementation model</label><select id="workflow-model"${models.length === 0 || state.running ? ' disabled' : ''}>${models.length === 0 ? '<option>No models available</option>' : modelOptions}</select><label for="workflow-effort">Reasoning effort</label><select id="workflow-effort"${state.running ? ' disabled' : ''}>${effortOptions}</select></section>${artifacts}</aside></div>`;
}

function workflowEffortLabel(effort: typeof workflowEfforts[number]): string {
	return ({ default: 'Default', low: 'Low', medium: 'Medium', high: 'High' })[effort];
}

function resetWorkflowWorkspace(state: WorkflowWorkspaceState): WorkflowWorkspaceState {
	return {
		...initialWorkflowWorkspaceState,
		selectedModelId: state.selectedModelId,
		selectedEffort: state.selectedEffort,
	};
}

function createWorkflowBacklog(workItems: readonly AzureDevOpsWorkItem[], selectedWorkItem: AzureDevOpsWorkItem | undefined): string {
	const states = uniqueSorted(workItems.map(item => item.state));
	const assignees = uniqueSorted(workItems.map(item => item.assignedTo ?? 'Unassigned'));
	const items = workItems.map(item => {
		const assignee = item.assignedTo ?? 'Unassigned';
		const search = `${item.id} ${item.title} ${item.state} ${assignee}`.toLocaleLowerCase();
		return `<button type="button" data-workitem-id="${item.id}" data-backlog-item data-search="${escapeHtml(search)}" data-state="${escapeHtml(item.state)}" data-assignee="${escapeHtml(assignee)}"${item.id === selectedWorkItem?.id ? ' class="selected"' : ''}><span>#${item.id}</span><strong>${escapeHtml(item.title)}</strong><small>${escapeHtml(item.state)} · ${escapeHtml(assignee)}</small></button>`;
	}).join('');
	return `<section class="workflow-backlog panel"><div class="panel-heading"><div><p class="eyebrow">Azure DevOps</p><h2>Feature backlog</h2></div><span id="backlog-result-count">${workItems.length} of ${workItems.length} work items</span></div><div class="backlog-filters"><label class="backlog-search"><span>Search</span><input id="backlog-search" type="search" placeholder="ID, title, or assignee" autocomplete="off"></label><label><span>Status</span><select id="backlog-state"><option value="">All statuses</option>${states.map(state => `<option value="${escapeHtml(state)}">${escapeHtml(state)}</option>`).join('')}</select></label><label><span>Assignment</span><select id="backlog-assignee"><option value="">All assignees</option>${assignees.map(assignee => `<option value="${escapeHtml(assignee)}">${escapeHtml(assignee)}</option>`).join('')}</select></label><button id="backlog-reset" type="button">Reset</button></div><div class="workitem-list">${items}<p class="backlog-empty" id="backlog-empty" hidden>No features match the filters.</p></div></section>`;
}

function uniqueSorted(values: readonly string[]): readonly string[] {
	return [...new Set(values)].sort((left, right) => left.localeCompare(right));
}

function createWorkflowArtifactOverview(feature: FeatureModel | undefined): string {
	if (feature === undefined) {
		return '<section class="panel workflow-files"><p class="eyebrow">Files</p><h2>Artifacts</h2><p class="workflow-empty">The file overview appears after Specify creates the feature.</p></section>';
	}
	const groups: readonly { readonly step: WorkflowStep; readonly kinds: readonly ArtifactKind[] }[] = [
		{ step: 'specify', kinds: ['spec', 'checklist'] },
		{ step: 'plan', kinds: ['plan', 'research', 'dataModel', 'quickstart', 'contract'] },
		{ step: 'tasks', kinds: ['tasks'] },
		{ step: 'implement', kinds: ['testResults'] },
	];
	const content = groups.map(group => {
		const artifacts = feature.artifacts.filter(artifact => artifact.exists && group.kinds.includes(artifact.kind));
		return `<div class="workflow-file-group"><strong>${escapeHtml(workflowStepLabel(group.step))}</strong>${artifacts.length === 0 ? '<span>No files yet</span>' : artifacts.map(artifact => `<button type="button"${sourceAttributes(createArtifactLocation(artifact))}><span>${escapeHtml(artifact.title ?? artifact.relativePath.split('/').at(-1) ?? artifact.relativePath)}</span><small>${escapeHtml(artifact.relativePath)}</small></button>`).join('')}</div>`;
	}).join('');
	return `<section class="panel workflow-files"><p class="eyebrow">Feature ${escapeHtml(feature.id)}</p><h2>File overview</h2>${content}</section>`;
}

function workflowStepLabel(step: WorkflowStep): string {
	return ({ specify: 'Specify', clarify: 'Clarify', plan: 'Plan', tasks: 'Tasks', implement: 'Implement' })[step];
}

function workflowStepHint(step: WorkflowStep): string {
	return ({ specify: 'Requirements', clarify: 'Optional · Clarification', plan: 'Solution design', tasks: 'Work packages', implement: 'Implementation' })[step];
}

function workflowStepLockedHint(step: WorkflowStep): string {
	return ({ specify: 'Requirements', clarify: 'Complete Specify first', plan: 'Complete Specify first', tasks: 'Complete Plan first', implement: 'Complete Tasks first' })[step];
}

function workflowStepLockedMessage(step: WorkflowStep): string {
	return `${workflowStepLabel(step)} is locked. ${workflowStepLockedHint(step)}.`;
}

function completedWorkflowSteps(feature: FeatureModel | undefined): ReadonlySet<WorkflowStep> {
	const completed = new Set<WorkflowStep>();
	if (feature?.artifacts.some(artifact => artifact.kind === 'spec' && artifact.exists)) {
		completed.add('specify');
	}
	if (feature?.artifacts.some(artifact => artifact.kind === 'plan' && artifact.exists)) {
		completed.add('plan');
	}
	if (feature?.artifacts.some(artifact => artifact.kind === 'tasks' && artifact.exists)) {
		completed.add('tasks');
	}
	if (feature?.statusDecision.effective === 'done') {
		completed.add('implement');
	}
	return completed;
}

function createWorkflowChatEntry(entry: WorkflowTimelineEntry): string {
	const author = entry.kind === 'user'
		? 'You'
		: entry.kind === 'assistant' ? workflowSkills[entry.step] : entry.kind === 'error' ? 'Error' : 'System';
	const content = entry.kind === 'assistant'
		? `<div class="chat-content markdown">${renderMarkdown(entry.text)}</div>`
		: `<p>${escapeHtml(entry.text)}</p>`;
	return `<article class="timeline-entry ${entry.kind}"><header><strong>${escapeHtml(author)}</strong><span>${formatTimestamp(entry.createdAt)}</span></header>${content}</article>`;
}

function createRunningSkillEntry(state: WorkflowWorkspaceState, timeline: readonly WorkflowTimelineEntry[]): string {
	const instruction = timeline.slice().reverse().find(entry => entry.kind === 'user')?.text ?? `Run ${workflowStepLabel(state.currentStep)}`;
	return `<article class="timeline-entry assistant agent-running"><header><strong>${escapeHtml(workflowSkills[state.currentStep])}</strong><span>Skill running</span></header><div class="agent-activity"><i aria-hidden="true"></i><div><strong>Processing ${escapeHtml(workflowStepLabel(state.currentStep))}</strong><p>${escapeHtml(instruction)}</p></div></div><footer><span data-agent-elapsed data-start="${state.runningSince ?? Date.now()}">Running for 0:00</span><button id="workflow-cancel" class="secondary" type="button">Stop</button></footer></article>`;
}

function workflowStepNumber(step: Exclude<WorkflowStep, 'clarify'>): number {
	return ({ specify: 1, plan: 2, tasks: 3, implement: 4 })[step];
}

function createClarificationOption(option: string, index: number): string {
	const match = /^([A-Z])(?:[).:\-]|\s+-)\s*(.*)$/u.exec(option.trim());
	const key = match?.[1] ?? String.fromCharCode(65 + index);
	const label = match?.[2] || option;
	return `<button type="button" data-workflow-answer="${escapeHtml(option)}"><span class="clarification-key">${escapeHtml(key)}</span><span>${escapeHtml(label)}</span></button>`;
}

function createWorkflowPushPanel(state: WorkflowWorkspaceState, feature: FeatureModel | undefined): string {
	const canPush = feature !== undefined && state.hasPushableChanges === true && !state.running && state.pushingStep === undefined;
	const status = state.hasPushableChanges === true ? 'Changes available to push' : 'No changes to push';
	return `<section class="panel workflow-push"><p class="eyebrow">Branch</p><strong class="workflow-branch">${escapeHtml(state.currentBranch ?? 'Unavailable')}</strong><p>${status}</p><button type="button" data-push-workflow-step="${state.currentStep}"${canPush ? '' : ' disabled'}>${state.pushingStep === undefined ? 'Push changes' : 'Pushing...'}</button></section>`;
}

function createClarifyChangesPreview(changes: readonly ClarifyChange[]): string {
	const content = changes.length === 0
		? '<div class="clarify-no-changes"><strong>No content changes</strong><p>The review did not change the existing specification.</p></div>'
		: `<div class="clarify-changes">${changes.map((change, index) => createClarifyChangeCard(change, index)).join('')}</div>`;
	return `<section class="panel clarify-spec"><div class="panel-heading"><div><p class="eyebrow">Clarification result</p><h2>What changed?</h2></div><span>${changes.length} ${changes.length === 1 ? 'change' : 'changes'}</span></div>${content}</section>`;
}

function createClarifyChangeCard(change: ClarifyChange, index: number): string {
	const isAddition = change.before.length === 0;
	const isRemoval = change.after.length === 0;
	const kind = isAddition ? 'added' : isRemoval ? 'removed' : 'changed';
	const label = isAddition ? 'Newly added' : isRemoval ? 'Removed' : 'Content changed';
	const before = isAddition ? '' : `<div class="change-version before"><span>${isRemoval ? 'Removed content' : 'Previously'}</span>${formatClarifyChangeText(change.before)}</div>`;
	const after = isRemoval ? '' : `<div class="change-version after"><span>${isAddition ? 'New content' : 'Now'}</span>${formatClarifyChangeText(change.after)}</div>`;
	return `<article class="clarify-change ${kind}"><header><span>${index + 1}</span><strong>${label}</strong></header><div class="change-comparison">${before}${after}</div></article>`;
}

function formatClarifyChangeText(lines: readonly string[]): string {
	return `<div>${lines.map(line => `<p>${escapeHtml(line) || '&nbsp;'}</p>`).join('')}</div>`;
}

function createOverview(feature: FeatureModel, project: ProjectDashboardModel | undefined): string {
	const percent = feature.progress.percent ?? 0;
	const artifactKinds: readonly ArtifactKind[] = ['spec', 'plan', 'tasks', 'research', 'dataModel', 'quickstart', 'testResults', 'contract', 'checklist'];
	const artifactTiles = artifactKinds.map(kind => {
		const matching = feature.artifacts.filter(artifact => artifact.kind === kind && artifact.exists);
		const label = artifactLabels[kind] ?? kind;
		const artifact = matching[0];
		const required = kind === 'spec' || kind === 'plan' || kind === 'tasks';
		return `<button type="button" class="artifact-tile ${matching.length > 0 ? 'available' : 'missing'}" data-class="${artifactClass(kind)}" data-required="${required}" data-search="${escapeHtml(`${label} ${artifact?.relativePath ?? ''}`.toLocaleLowerCase())}"${artifact === undefined ? ' disabled' : sourceAttributes(createArtifactLocation(artifact))}><span class="availability">${matching.length > 0 ? 'Available' : 'Missing'}</span><strong>${escapeHtml(label)}</strong><span>${matching.length > 1 ? `${matching.length} files` : escapeHtml(artifact?.relativePath ?? 'Not created')}</span></button>`;
	}).join('');
	const lint = project?.lintReport;
	const lintCounts = lintCategoryCounts(lint?.findings ?? []);
	const lintTile = `<section class="panel overview-tile"><div class="panel-heading"><div><p class="eyebrow">Decay Watch</p><h2>Specification lint</h2></div><span>${lint?.source === undefined ? 'No report' : escapeHtml(lint.source)}</span></div>${lint?.error === undefined ? `<div class="lint-summary"><strong>${lint?.findings.length ?? 0}</strong><span>${lintCounts.orphan} orphan · ${lintCounts.contradiction} contradiction · ${lintCounts.staleness} stale · ${lintCounts.referenceIntegrity} broken refs</span></div>` : `<p class="error-text">${escapeHtml(lint.error)}</p>`}</section>`;
	return `<header class="view-header"><div><p class="eyebrow">Feature ${escapeHtml(feature.id)}</p><h1>${escapeHtml(feature.title)}</h1><p>${escapeHtml(feature.slug)}</p></div><div class="overview-actions"><details class="status-menu"><summary><span class="status-pill">${escapeHtml(featureStatusLabel(feature.statusDecision.effective))}</span></summary><div><button type="button" data-feature-status="in-progress" data-feature-key="${escapeHtml(feature.key)}">In progress</button><button type="button" data-feature-status="validation" data-feature-key="${escapeHtml(feature.key)}">Validation / Review</button><button type="button" data-feature-status="done" data-feature-key="${escapeHtml(feature.key)}">Done</button></div></details><button class="danger-button" type="button" data-delete-feature="${escapeHtml(feature.key)}" title="Delete specification">Delete specification</button></div></header>
		<div class="stats">${createStat('Total tasks', feature.progress.total, `${feature.progress.open} open`, 'blue')}${createStat('In progress', feature.statusDecision.effective === 'in-progress' ? feature.progress.implementationOpen : 0, 'implementation', 'yellow')}${createStat('Validation', feature.progress.validationOpen, 'open gates', 'purple')}${createStat('Blockers', feature.blockers.length, feature.blockers.length === 0 ? 'clear' : 'attention', 'red')}${createStat('Completed', feature.progress.done, `${percent}% done`, 'green', percent)}</div>
		<section class="panel"><div class="panel-heading"><div><p class="eyebrow">Feature dossier</p><h2>Available artifacts</h2></div><span>${formatTimestamp(feature.lastUpdated)}</span></div><div class="dossier-toolbar"><input class="dossier-search" type="search" placeholder="Filter artifacts" aria-label="Filter dossier artifacts"><select class="dossier-class" aria-label="Artifact class"><option value="all">All classes</option><option value="definition">Definition</option><option value="design">Design</option><option value="evidence">Evidence</option></select><label><input class="dossier-required" type="checkbox"> Required only</label><button class="dossier-export" type="button">Export snapshot</button></div><div class="artifact-grid">${artifactTiles}</div></section>${lintTile}`;
}

function createConstitution(project: ProjectDashboardModel | undefined): string {
	const constitution = project?.constitution;
	if (constitution?.markdown === undefined) {
		return createMissingArtifact('Project Constitution');
	}
	return `<header class="view-header compact artifact-header"><div><p class="eyebrow">Project authority</p><h1>Project Constitution</h1><p>${escapeHtml(constitution.relativePath)}</p></div><div class="artifact-actions">${createReadAloudButton(constitution)}${createSourceButton(constitution, 'Open source')}</div></header><article class="markdown panel" data-artifact-path="${escapeHtml(constitution.relativePath)}">${renderMarkdown(constitution.markdown)}</article>`;
}

function createGlossary(project: ProjectDashboardModel | undefined): string {
	const terms = project?.glossaryTerms ?? [];
	const active = terms.filter(term => term.status === 'active').length;
	const draft = terms.filter(term => term.status === 'draft').length;
	const deprecated = terms.filter(term => term.status === 'deprecated').length;
	const letters = Array.from(new Set(terms.map(term => term.surface[0]?.toLocaleUpperCase()).filter(Boolean))).sort();
	const cards = terms.map(term => `<article class="glossary-card" data-letter="${escapeHtml(term.surface[0]?.toLocaleUpperCase() ?? '#')}" data-status="${term.status}" data-search="${escapeHtml(`${term.surface} ${term.definition}`.toLocaleLowerCase())}"><div><strong>${escapeHtml(term.surface)}</strong><span class="term-status">${term.status}</span></div><p>${escapeHtml(term.definition)}</p><footer><i style="width:${Math.round(term.confidence * 100)}%"></i><span>${Math.round(term.confidence * 100)}%</span></footer></article>`).join('');
	const source = project?.glossarySource;
	return `<header class="view-header"><div><p class="eyebrow">Canonical vocabulary</p><h1>Glossary</h1><p>${source === undefined ? 'Configure speckitBoard.glossaryFiles to provide terms.' : escapeHtml(source)}</p></div><span class="progress-summary">${terms.length} total · ${active} active · ${draft} draft · ${deprecated} deprecated</span></header>
		${project?.glossaryError === undefined ? '' : `<p class="diagnostic issue">${escapeHtml(project.glossaryError)}</p>`}
		<div class="glossary-toolbar"><input id="glossary-search" type="search" placeholder="Search terms or definitions" aria-label="Search glossary"><div class="glossary-tabs"><button class="glossary-tab active" data-filter="all" type="button">All</button><button class="glossary-tab" data-filter="active" type="button">Active</button><button class="glossary-tab" data-filter="draft" type="button">Draft</button><button class="glossary-tab" data-filter="deprecated" type="button">Deprecated</button></div><span id="glossary-result-count">${terms.length} terms</span></div>
		${letters.length === 0 ? '' : `<nav class="alpha-nav" aria-label="Glossary alphabet">${letters.map(letter => `<button class="alpha-button" data-letter="${escapeHtml(letter)}" type="button">${escapeHtml(letter)}</button>`).join('')}</nav>`}
		${terms.length === 0 ? '<section class="empty inline"><h2>No glossary terms found</h2><p>The browser is ready and will populate when a configured JSON or YAML glossary exists.</p></section>' : `<div class="glossary-grid">${cards}</div>`}`;
}

function createDiagnostics(project: ProjectDashboardModel | undefined, features: readonly FeatureModel[]): string {
	if (project === undefined) {
		return createMissingArtifact('Environment Diagnostics');
	}
	const diagnostics = project.diagnostics;
	const missing = diagnostics.missingFiles.length === 0 ? '<li>None</li>' : diagnostics.missingFiles.map(file => `<li>${escapeHtml(file)}</li>`).join('');
	const issues = diagnostics.issues.length === 0 ? '<li>None</li>' : diagnostics.issues.map(issue => `<li>${escapeHtml(issue)}</li>`).join('');
	const observations = diagnostics.observations.length === 0 ? '<li>None</li>' : diagnostics.observations.map(observation => `<li>${escapeHtml(observation)}</li>`).join('');
	const worktrees = project.worktrees.length === 0 ? '<li>Unavailable or none</li>' : project.worktrees.map(worktree => `<li><strong>${escapeHtml(worktree.branch ?? 'detached')}</strong> · ${escapeHtml(worktree.path)}${worktree.isCurrent ? ' · current' : ''}</li>`).join('');
	const totalTasks = features.reduce((total, feature) => total + feature.progress.total, 0);
	const doneTasks = features.reduce((total, feature) => total + feature.progress.done, 0);
	const featureRows = features.map(feature => `<tr><td>${escapeHtml(feature.id)}</td><td>${escapeHtml(featureStatusLabel(feature.statusDecision.effective))}</td><td>${feature.progress.done}/${feature.progress.total}</td><td>${feature.blockers.length}</td></tr>`).join('');
	return `<header class="view-header"><div><p class="eyebrow">System</p><h1>Environment Diagnostics</h1><p>${escapeHtml(project.projectPath)}</p></div><button class="source-button" id="diagnostics-refresh" type="button">Refresh</button></header>
		<div class="stats">${createStat('Expected', diagnostics.totalExpected, 'core files', 'blue')}${createStat('Present', diagnostics.totalPresent, 'readable', 'green')}${createStat('Missing', diagnostics.missingFiles.length, 'artifacts', 'red')}${createStat('Worktrees', project.worktrees.length, project.isWorktree ? 'current is worktree' : 'main checkout', 'purple')}${createStat('Tasks', totalTasks, `${doneTasks} done`, 'yellow', totalTasks === 0 ? undefined : Math.round(doneTasks / totalTasks * 100))}</div>
		<div class="diagnostics-grid"><section class="panel"><h2>Current Status</h2><dl><dt>Workspace</dt><dd>${escapeHtml(project.workspaceName)}</dd><dt>Branch</dt><dd>${escapeHtml(project.gitBranch ?? 'unavailable')}</dd><dt>Trusted</dt><dd>${project.trusted ? 'Yes' : 'No'}</dd><dt>Active feature</dt><dd>${escapeHtml(project.activeFeatureDirectory ?? 'not configured')}</dd></dl></section><section class="panel"><h2>Missing Files</h2><ul>${missing}</ul></section><section class="panel"><h2>Issues</h2><ul>${issues}</ul></section><section class="panel"><h2>Observations</h2><ul>${observations}</ul></section><section class="panel wide"><h2>Feature Analysis</h2><div class="table-scroll"><table><thead><tr><th>Feature</th><th>Status</th><th>Tasks</th><th>Blockers</th></tr></thead><tbody>${featureRows}</tbody></table></div></section><section class="panel wide"><h2>Git Worktrees</h2><ul>${worktrees}</ul></section></div>`;
}

function lintCategoryCounts(findings: readonly { readonly category: string }[]): { readonly orphan: number; readonly contradiction: number; readonly staleness: number; readonly referenceIntegrity: number } {
	return {
		orphan: findings.filter(finding => finding.category === 'orphan').length,
		contradiction: findings.filter(finding => finding.category === 'contradiction').length,
		staleness: findings.filter(finding => finding.category === 'staleness').length,
		referenceIntegrity: findings.filter(finding => finding.category === 'reference_integrity').length,
	};
}

function createStat(label: string, value: number, detail: string, tone: string, percent?: number): string {
	return `<div class="stat tone-${tone}"><span>${escapeHtml(label)}</span><strong>${value}</strong><small>${escapeHtml(detail)}</small>${percent === undefined ? '' : `<div class="progress"><i style="width:${percent}%"></i></div>`}</div>`;
}

function createArtifactPage(feature: FeatureModel, view: DashboardView): string {
	const kind = view as ArtifactKind;
	if (kind === 'research') {
		return createArtifactCollection(feature, 'research', 'Research');
	}
	const artifact = feature.artifacts.find(candidate => candidate.kind === kind);
	const label = artifactLabels[kind] ?? view;
	if (artifact?.exists !== true || artifact.content === undefined) {
		return createMissingArtifact(label);
	}
	return `<header class="view-header compact artifact-header"><div><p class="eyebrow">${escapeHtml(feature.id)}</p><h1>${escapeHtml(label)}</h1><p>${escapeHtml(artifact.relativePath)}</p></div><div class="artifact-actions">${createReadAloudButton(artifact)}${createSourceButton(artifact, 'Open source')}</div></header><article class="artifact-content panel" data-artifact-path="${escapeHtml(artifact.relativePath)}">${renderArtifactContent(artifact)}</article>`;
}

function createArtifactCollection(feature: FeatureModel, kind: 'research' | 'contract' | 'checklist', label: string): string {
	const artifacts = feature.artifacts.filter(artifact => artifact.kind === kind && artifact.exists);
	if (artifacts.length === 0) {
		return createMissingArtifact(label);
	}
	const documents = artifacts.map(artifact => `<details class="document"${artifacts.length === 1 ? ' open' : ''}><summary><span>${escapeHtml(artifact.title ?? artifact.relativePath.split('/').at(-1) ?? artifact.relativePath)}</span><small>${escapeHtml(artifact.relativePath)}</small></summary><div class="document-actions">${createReadAloudButton(artifact)}${createSourceButton(artifact, 'Open source')}<span>${escapeHtml(artifact.format)}</span></div><article class="artifact-content" data-artifact-path="${escapeHtml(artifact.relativePath)}">${renderArtifactContent(artifact)}</article></details>`).join('');
	return `<header class="view-header compact"><div><p class="eyebrow">${escapeHtml(feature.id)}</p><h1>${label}</h1><p>${artifacts.length} ${artifacts.length === 1 ? 'file' : 'files'}</p></div></header><div class="document-list">${documents}</div>`;
}

function createImplementationBoard(feature: FeatureModel): string {
	const columns = createImplementationColumns(feature);
	const percent = feature.progress.percent ?? 0;
	return `<header class="view-header"><div><p class="eyebrow">Implementation</p><h1>Kanban Board</h1><p>${escapeHtml(feature.title)}</p></div><span class="progress-summary">${feature.progress.done}/${feature.progress.total} complete · ${percent}%</span></header>
		<div class="stats compact-stats">${createStat('Planned', columns[0].cards.length, 'queued', 'blue')}${createStat('Doing', columns[1].cards.length, 'active', 'yellow')}${createStat('Review', columns[2].cards.length, 'validation', 'purple')}${createStat('Approved', columns[3].cards.length, 'release', 'orange')}${createStat('Done', columns[4].cards.length, `${percent}% complete`, 'green', percent)}</div>
		<div class="board-scroll"><div class="board">${columns.map(createColumn).join('')}</div></div>`;
}

function createImplementationColumns(feature: FeatureModel): readonly BoardColumn[] {
	return [
		createTaskColumn('Planned', 'blue', feature.tasks.filter(task => effectiveTaskLane(task, feature) === 'planned')),
		createTaskColumn('Doing', 'yellow', feature.tasks.filter(task => effectiveTaskLane(task, feature) === 'doing')),
		createTaskColumn('Review', 'purple', feature.tasks.filter(task => effectiveTaskLane(task, feature) === 'for-review')),
		createTaskColumn('Approved', 'orange', feature.tasks.filter(task => effectiveTaskLane(task, feature) === 'approved')),
		createTaskColumn('Done', 'green', feature.tasks.filter(task => effectiveTaskLane(task, feature) === 'done')),
	];
}

function createTaskColumn(title: string, tone: string, tasks: readonly TaskModel[]): BoardColumn {
	return { title, tone, cards: tasks.map(task => ({ id: task.id, title: displayTaskText(task), detail: task.phase, badge: task.story ?? task.tags.at(-1), location: task.location, task })) };
}

function createColumn(column: BoardColumn): string {
	const cards = column.cards.length === 0 ? '<p class="column-empty">No items</p>' : column.cards.map(createCard).join('');
	return `<section class="column tone-${column.tone}"><header><h2>${escapeHtml(column.title)}</h2><span>${column.cards.length}</span></header>${cards}</section>`;
}

function createCard(card: BoardCard): string {
	const attributes = card.task === undefined ? ' disabled' : ` data-task-key="${escapeHtml(taskKey(card.task))}"`;
	return `<button class="card" type="button"${attributes}><span class="card-id"><b>${escapeHtml(card.id)}</b>${card.badge === undefined ? '' : `<i>${escapeHtml(card.badge)}</i>`}</span><strong>${escapeHtml(card.title)}</strong>${card.detail === undefined ? '' : `<small>${escapeHtml(card.detail)}</small>`}</button>`;
}

function createMissingArtifact(label: string): string {
	return `<section class="empty"><p class="eyebrow">Artifact unavailable</p><h1>${escapeHtml(label)}</h1><p>This Spec Kit feature has not created this artifact yet.</p></section>`;
}

function createSourceButton(artifact: ArtifactModel, label: string): string {
	return `<button class="source-button" type="button"${sourceAttributes(createArtifactLocation(artifact))}>${escapeHtml(label)}</button>`;
}

function createReadAloudButton(artifact: ArtifactModel): string {
	return artifact.format === 'markdown' && artifact.markdown !== undefined
		? `<div class="read-aloud-controls" data-read-artifact="${escapeHtml(artifact.relativePath)}"><button type="button" data-speech-action="start" title="Read or stop Markdown" aria-label="Read or stop Markdown">&#128266;</button><button type="button" data-speech-action="select" title="Choose a starting point in the document" aria-label="Choose a starting point in the document">&#8853;</button><button type="button" data-speech-action="previous" title="Read previous block" aria-label="Read previous block" disabled>&#9198;</button><button type="button" data-speech-action="pause" title="Pause reading" aria-label="Pause reading" disabled>&#9208;</button><button type="button" data-speech-action="next" title="Read next block" aria-label="Read next block" disabled>&#9197;</button></div>`
		: '';
}

function sourceAttributes(location: SourceLocation): string {
	return ` data-uri="${escapeHtml(location.uri)}" data-line="${location.startLine}" data-character="${location.startCharacter}"`;
}

function renderMarkdown(markdown: string): string {
	const rendered = marked.parse(markdown, { async: false }) as string;
	return sanitizeHtml(rendered, {
		allowedTags: sanitizeHtml.defaults.allowedTags.concat(['details', 'summary', 'input', 'button']),
		allowedAttributes: { ...sanitizeHtml.defaults.allowedAttributes, input: ['type', 'checked', 'disabled'], button: ['type', 'class', 'data-artifact-link', 'data-target', 'title'] },
		allowedSchemes: ['http', 'https', 'mailto'],
		transformTags: { a: (_tagName, attributes) => ({ tagName: 'button', attribs: { type: 'button', class: 'markdown-link', 'data-artifact-link': 'true', 'data-target': attributes.href ?? '', title: attributes.href ?? '' } }) },
	});
}

function renderArtifactContent(artifact: ArtifactModel): string {
	if (artifact.format === 'binary') {
		return '<div class="binary-notice">Preview unavailable for this binary file. Use Open source to view it with the registered editor.</div>';
	}
	const content = artifact.content ?? '';
	if (artifact.format === 'markdown') {
		return `<div class="markdown">${renderMarkdown(content)}</div>`;
	}
	if (artifact.format === 'json') {
		try {
			return `<pre class="code-view"><code>${escapeHtml(JSON.stringify(JSON.parse(content), null, 2))}</code></pre>`;
		} catch {
			return `<pre class="code-view"><code>${escapeHtml(content)}</code></pre>`;
		}
	}
	if (artifact.format === 'csv') {
		return renderCsv(content);
	}
	return `<pre class="code-view"><code>${escapeHtml(content)}</code></pre>`;
}

function renderCsv(content: string): string {
	if (content.trim() === '') {
		return '<div class="binary-notice">CSV file is empty.</div>';
	}
	try {
		const rows = parseCsv(content, {
			bom: true,
			relaxColumnCount: true,
			skipEmptyLines: true,
			trim: true,
		}) as readonly (readonly string[])[];
		const header = `<tr>${rows[0].map(cell => `<th>${escapeHtml(cell)}</th>`).join('')}</tr>`;
		const body = rows.slice(1).map(row => `<tr>${row.map(cell => `<td>${escapeHtml(cell)}</td>`).join('')}</tr>`).join('');
		return `<div class="table-scroll"><table><thead>${header}</thead><tbody>${body}</tbody></table></div>`;
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		return `<div class="binary-notice error-text">Unable to parse CSV: ${escapeHtml(message)}</div>`;
	}
}

function effectiveTaskLane(task: TaskModel, feature: FeatureModel): NonNullable<TaskModel['lane']> {
	if (task.lane !== undefined) {
		return task.lane;
	}
	if (task.checked) {
		return 'done';
	}
	if (task.kind === 'validation') {
		return 'for-review';
	}
	if (task.kind === 'release') {
		return 'approved';
	}
	return feature.statusDecision.effective === 'in-progress' ? 'doing' : 'planned';
}

function workflowForFeature(feature: FeatureModel): Readonly<Record<string, 'complete' | 'in-progress' | 'pending'>> {
	const hasSpec = feature.artifacts.some(artifact => artifact.kind === 'spec' && artifact.exists);
	const hasPlan = feature.artifacts.some(artifact => artifact.kind === 'plan' && artifact.exists);
	const hasTasks = feature.artifacts.some(artifact => artifact.kind === 'tasks' && artifact.exists);
	return {
		spec: hasSpec ? 'complete' : 'in-progress',
		plan: hasPlan ? 'complete' : hasSpec ? 'in-progress' : 'pending',
		tasks: hasTasks ? 'complete' : hasPlan ? 'in-progress' : 'pending',
		implement: feature.statusDecision.effective === 'done'
			? 'complete'
			: hasTasks && feature.progress.done > 0
				? 'in-progress'
				: 'pending',
	};
}

function artifactClass(kind: ArtifactKind): 'definition' | 'design' | 'evidence' {
	if (kind === 'spec' || kind === 'research') {
		return 'definition';
	}
	if (kind === 'plan' || kind === 'dataModel' || kind === 'contract') {
		return 'design';
	}
	return 'evidence';
}

function artifactView(kind: ArtifactKind): DashboardView | undefined {
	return ({
		spec: 'spec',
		plan: 'plan',
		tasks: 'tasks',
		research: 'research',
		dataModel: 'dataModel',
		quickstart: 'quickstart',
		testResults: 'testResults',
		contract: 'contracts',
		checklist: 'checklists',
		other: undefined,
	})[kind] as DashboardView | undefined;
}

function taskKey(task: TaskModel): string {
	return `${task.location.uri}#${task.location.startLine}:${task.location.startCharacter}`;
}

function safeJson(value: unknown): string {
	return JSON.stringify(value).replace(/</gu, '\\u003c').replace(/\u2028/gu, '\\u2028').replace(/\u2029/gu, '\\u2029');
}

function isViewAvailable(feature: FeatureModel, view: DashboardView, project: ProjectDashboardModel | undefined): boolean {
	if (view === 'workitem' || view === 'workspace' || view === 'overview' || view === 'implement' || view === 'glossary' || view === 'diagnostics') {
		return true;
	}
	if (view === 'constitution') {
		return project?.constitution !== undefined;
	}
	const kind = view === 'contracts' ? 'contract' : view === 'checklists' ? 'checklist' : view;
	return feature.artifacts.some(artifact => artifact.kind === kind && artifact.exists);
}

function displayTaskText(task: TaskModel): string {
	return task.text.replace(/^T\d{3,}\s*/iu, '').replace(/^(?:\[[^\]]+\]\s*)+/u, '').trim();
}

function createArtifactLocation(artifact: ArtifactModel): SourceLocation {
	return { uri: artifact.uri, startLine: 0, startCharacter: 0, endLine: 0, endCharacter: 0 };
}

function matchesLocation(location: SourceLocation, uri: string, line: number, character: number): boolean {
	return location.uri === uri && location.startLine === line && location.startCharacter === character;
}

function isDashboardView(value: string): value is DashboardView {
	return (dashboardViews as readonly string[]).includes(value);
}

function isOptionalArtifactView(value: string): value is DashboardView {
	return navigationItems.some(item => item.view === value && (item.section === 'supportingArtifacts' || item.section === 'system'));
}

function isFeatureStatus(value: string): value is FeatureStatus {
	return ['spec-open', 'planning', 'ready', 'in-progress', 'validation', 'done'].includes(value);
}

function isWorkflowStep(value: string): value is WorkflowStep {
	return (workflowSteps as readonly string[]).includes(value);
}

function timelineEntry(kind: WorkflowTimelineEntry['kind'], text: string, step: WorkflowStep): WorkflowTimelineEntry {
	return { id: `${Date.now()}-${Math.random().toString(36).slice(2)}`, kind, text, createdAt: Date.now(), step };
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function featureStatusLabel(status: FeatureModel['statusDecision']['effective']): string {
	return ({ 'spec-open': 'Specification open', planning: 'Planning', ready: 'Ready for implementation', 'in-progress': 'In progress', validation: 'Validation / review', done: 'Done' })[status];
}

function formatTimestamp(timestamp: number): string {
	return new Intl.DateTimeFormat('en', { dateStyle: 'medium', timeStyle: 'short' }).format(timestamp);
}

function escapeHtml(value: string): string {
	return value.replace(/[&<>'"]/gu, character => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&#39;', '"': '&quot;' })[character] ?? character);
}

const dashboardStyles = `
	:root { color-scheme: light dark; --blue: var(--vscode-charts-blue); --yellow: var(--vscode-charts-yellow); --purple: var(--vscode-charts-purple); --green: var(--vscode-charts-green); --red: var(--vscode-charts-red); --orange: var(--vscode-charts-orange); }
	* { box-sizing: border-box; }
	body { margin: 0; color: var(--vscode-foreground); background: var(--vscode-editor-background); font-family: var(--vscode-font-family); letter-spacing: 0; }
	button, select { font: inherit; }
	.topbar { display: grid; grid-template-columns: 44px minmax(150px, 240px) minmax(260px, 620px) 1fr; align-items: center; gap: 14px; min-height: 76px; padding: 12px 22px; border-bottom: 2px solid var(--yellow); background: var(--vscode-titleBar-activeBackground); box-shadow: 0 2px 12px rgb(0 0 0 / 12%); }
	.brand-mark { display: flex; align-items: end; gap: 4px; width: 40px; height: 40px; padding: 8px; border: 1px solid var(--vscode-widget-border); background: var(--vscode-editor-background); }.brand-mark span { flex: 1; background: var(--green); }.brand-mark span:nth-child(1) { height: 100%; }.brand-mark span:nth-child(2) { height: 60%; background: var(--blue); }.brand-mark span:nth-child(3) { height: 78%; background: var(--yellow); }
	.brand { display: grid; gap: 2px; }.brand strong { font-size: 19px; }.brand span, .updated { color: var(--vscode-descriptionForeground); font-size: 11px; }.updated { justify-self: end; text-align: right; line-height: 1.45; }
	.feature-field { display: grid; gap: 4px; }.feature-field label, .eyebrow { margin: 0; color: var(--vscode-descriptionForeground); font-size: 10px; font-weight: 700; text-transform: uppercase; }.feature-field select { width: 100%; min-height: 34px; padding: 5px 28px 5px 9px; border: 1px solid var(--vscode-dropdown-border); border-radius: 3px; color: var(--vscode-dropdown-foreground); background: var(--vscode-dropdown-background); }.feature-field.single strong { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
	.top-actions { display: flex; align-items: center; justify-content: end; gap: 12px; }.top-actions button, .sidebar-toggle { min-height: 28px; padding: 4px 9px; border: 1px solid var(--vscode-widget-border); color: var(--vscode-foreground); background: var(--vscode-button-secondaryBackground); cursor: pointer; }
	.shell { display: grid; grid-template-columns: 220px minmax(0, 1fr); min-height: calc(100vh - 76px); transition: grid-template-columns .15s; }.sidebar { position: relative; padding: 42px 12px 22px; border-right: 1px solid var(--vscode-widget-border); background: var(--vscode-sideBar-background); overflow: hidden; }.sidebar-toggle { position: absolute; top: 9px; right: 9px; width: 28px; padding: 0; }.nav-top { margin-bottom: 12px; padding-bottom: 10px; border-bottom: 1px solid var(--vscode-widget-border); }.nav-group { margin: 0 0 12px; }.nav-group > summary, .nav-subgroup > summary { padding: 7px 9px; color: var(--vscode-descriptionForeground); font-size: 10px; font-weight: 700; text-transform: uppercase; cursor: pointer; user-select: none; }.nav-subgroup { margin: 3px 0 6px 10px; border-left: 1px solid var(--vscode-widget-border); }.nav-subgroup > summary { padding-block: 6px; font-size: 9px; text-transform: none; }.nav-subgroup .nav-item { padding-left: 13px; }.sidebar-update { margin: 24px 10px 0; color: var(--vscode-descriptionForeground); font-size: 9px; }.shell.sidebar-collapsed { grid-template-columns: 58px minmax(0, 1fr); }.sidebar-collapsed .nav-group > summary, .sidebar-collapsed .nav-subgroup > summary, .sidebar-collapsed .nav-item > span:last-child, .sidebar-collapsed .sidebar-update { display: none; }.sidebar-collapsed .nav-subgroup { margin: 0; border-left: 0; }.sidebar-collapsed .nav-item { justify-content: center; padding-inline: 3px; }.sidebar-collapsed .nav-icon { width: auto; }.sidebar-collapsed .sidebar-toggle { right: 15px; }
	.nav-item { display: flex; align-items: center; gap: 9px; width: 100%; min-height: 36px; margin: 2px 0; padding: 8px 10px; border: 0; border-left: 3px solid transparent; color: var(--vscode-sideBar-foreground); background: transparent; text-align: left; cursor: pointer; }.nav-item:hover { background: var(--vscode-list-hoverBackground); }.nav-item.active { border-left-color: var(--green); color: var(--vscode-list-activeSelectionForeground); background: var(--vscode-list-activeSelectionBackground); font-weight: 600; }.nav-item:disabled { opacity: .38; cursor: not-allowed; }.nav-icon { width: 24px; color: var(--vscode-descriptionForeground); font-size: 13px; font-weight: 700; }.nav-config { margin-top: 16px; border-top: 1px solid var(--vscode-widget-border); }.nav-config > summary { padding: 10px 9px; color: var(--vscode-descriptionForeground); font-size: 10px; font-weight: 700; cursor: pointer; }.nav-config > div { display: grid; gap: 2px; max-height: 300px; padding: 4px 6px 8px; overflow-y: auto; }.nav-config-item { display: grid; grid-template-columns: 18px minmax(0, 1fr); gap: 5px; padding: 5px 2px; cursor: pointer; }.nav-config-item input { margin: 2px 0 0; }.nav-config-item span, .nav-config-item small { display: block; min-width: 0; }.nav-config-item strong { font-size: 10px; }.nav-config-item small { margin-top: 2px; color: var(--vscode-descriptionForeground); font-size: 8px; overflow-wrap: anywhere; }.nav-config-item:has(input:disabled) { opacity: .6; cursor: default; }
	.content { min-width: 0; padding: 28px; overflow: clip; }.view[hidden] { display: none; }.view-header { display: flex; align-items: end; justify-content: space-between; gap: 20px; margin-bottom: 22px; }.view-header.compact { align-items: center; }.view-header h1, .empty h1 { margin: 4px 0 6px; font-size: 24px; }.view-header p { margin: 0; color: var(--vscode-descriptionForeground); }.status-pill { padding: 6px 10px; border: 1px solid var(--green); border-radius: 20px; color: var(--green); font-size: 11px; font-weight: 700; }.progress-summary { color: var(--vscode-descriptionForeground); font-size: 12px; }
	.artifact-header { position: sticky; top: 0; z-index: 10; margin: -12px -12px 22px; padding: 12px; border-bottom: 1px solid var(--vscode-widget-border); background: var(--vscode-editor-background); box-shadow: 0 5px 12px rgb(0 0 0 / 12%); }.artifact-header h1 { font-size: 20px; }
	.stats { display: grid; grid-template-columns: repeat(5, minmax(120px, 1fr)); gap: 10px; margin-bottom: 18px; }.stat { min-height: 112px; padding: 14px; border-top: 3px solid var(--tone); background: var(--vscode-sideBar-background); }.stat span, .stat small { display: block; color: var(--vscode-descriptionForeground); }.stat span { font-size: 10px; font-weight: 700; text-transform: uppercase; }.stat strong { display: block; margin: 9px 0 5px; font-size: 27px; }.stat small { font-size: 10px; }.tone-blue { --tone: var(--blue); }.tone-yellow { --tone: var(--yellow); }.tone-purple { --tone: var(--purple); }.tone-green { --tone: var(--green); }.tone-red { --tone: var(--red); }.tone-orange { --tone: var(--orange); }.progress { height: 4px; margin-top: 10px; overflow: hidden; background: var(--vscode-progressBar-background); }.progress i { display: block; height: 100%; background: var(--green); }
	.panel { padding: 24px; border: 1px solid var(--vscode-widget-border); border-top: 3px solid var(--yellow); background: var(--vscode-sideBar-background); }.panel-heading { display: flex; justify-content: space-between; gap: 20px; margin-bottom: 18px; }.panel-heading h2 { margin: 4px 0 0; font-size: 17px; }.panel-heading span { color: var(--vscode-descriptionForeground); font-size: 11px; }.artifact-grid { display: grid; grid-template-columns: repeat(3, minmax(160px, 1fr)); gap: 9px; }.artifact-tile { display: grid; gap: 5px; min-height: 78px; padding: 12px; border-left: 3px solid var(--tone); background: var(--vscode-editor-background); }.artifact-tile.available { --tone: var(--green); }.artifact-tile.missing { --tone: var(--red); opacity: .68; }.artifact-tile strong { font-size: 12px; }.artifact-tile span { color: var(--vscode-descriptionForeground); font-size: 10px; overflow-wrap: anywhere; }.artifact-tile .availability { color: var(--tone); font-weight: 700; text-transform: uppercase; }
	.dossier-toolbar { display: flex; align-items: center; gap: 8px; margin-bottom: 14px; }.dossier-toolbar input[type="search"], .dossier-toolbar select { min-height: 31px; padding: 4px 8px; border: 1px solid var(--vscode-input-border); color: var(--vscode-input-foreground); background: var(--vscode-input-background); }.dossier-toolbar input[type="search"] { flex: 1; }.dossier-toolbar label { color: var(--vscode-descriptionForeground); font-size: 10px; white-space: nowrap; }.dossier-toolbar button { min-height: 31px; border: 1px solid var(--vscode-button-border, transparent); color: var(--vscode-button-foreground); background: var(--vscode-button-background); cursor: pointer; }.artifact-tile { border-top: 0; border-right: 0; border-bottom: 0; color: var(--vscode-foreground); text-align: left; cursor: pointer; }.artifact-tile:disabled { cursor: default; }
	.artifact-content { max-width: 1000px; }.markdown { line-height: 1.65; }.markdown h1, .markdown h2, .markdown h3, .markdown h4 { margin-top: 1.5em; line-height: 1.25; }.markdown h1:first-child { margin-top: 0; }.markdown h1 { font-size: 24px; }.markdown h2 { padding-bottom: 7px; border-bottom: 1px solid var(--vscode-widget-border); font-size: 19px; }.markdown h3 { font-size: 15px; }.markdown p, .markdown li { overflow-wrap: anywhere; }.markdown code { padding: 2px 5px; background: var(--vscode-textCodeBlock-background); font-family: var(--vscode-editor-font-family); }.markdown pre, .code-view { padding: 14px; overflow: auto; background: var(--vscode-textCodeBlock-background); }.markdown pre code { padding: 0; }.markdown table, .table-scroll table { max-width: 100%; border-collapse: collapse; }.markdown th, .markdown td, .table-scroll th, .table-scroll td { padding: 6px 9px; border: 1px solid var(--vscode-widget-border); text-align: left; }.markdown blockquote { margin-left: 0; padding-left: 14px; border-left: 3px solid var(--blue); color: var(--vscode-descriptionForeground); }.markdown-link { padding: 0; border: 0; color: var(--vscode-textLink-foreground); background: transparent; text-decoration: underline; cursor: pointer; }.table-scroll { overflow-x: auto; }.binary-notice { padding: 18px; color: var(--vscode-descriptionForeground); background: var(--vscode-editor-background); }
	.source-button { min-height: 30px; padding: 5px 10px; border: 1px solid var(--vscode-button-border, transparent); border-radius: 3px; color: var(--vscode-button-foreground); background: var(--vscode-button-background); cursor: pointer; }.source-button:hover { background: var(--vscode-button-hoverBackground); }.artifact-actions, .document-actions, .read-aloud-controls { display: flex; align-items: center; gap: 7px; }.read-aloud-controls { gap: 2px; }.read-aloud-controls button { display: grid; place-items: center; width: 30px; height: 30px; padding: 0; border: 1px solid var(--vscode-widget-border); border-radius: 3px; color: var(--vscode-foreground); background: var(--vscode-button-secondaryBackground); cursor: pointer; }.read-aloud-controls button:hover:not(:disabled) { background: var(--vscode-button-secondaryHoverBackground); }.read-aloud-controls.active [data-speech-action="start"], .read-aloud-controls.selecting [data-speech-action="select"] { border-color: var(--vscode-focusBorder); color: var(--vscode-button-foreground); background: var(--vscode-button-background); }.read-aloud-controls button:disabled { opacity: .35; cursor: not-allowed; }.speech-current { outline: 2px solid var(--vscode-focusBorder); outline-offset: 5px; background: var(--vscode-editor-selectionBackground); }.speech-selectable { cursor: crosshair; }.speech-selectable:hover { outline: 2px dashed var(--vscode-focusBorder); outline-offset: 4px; background: var(--vscode-list-hoverBackground); }.document-list { display: grid; gap: 10px; }.document { border: 1px solid var(--vscode-widget-border); background: var(--vscode-sideBar-background); }.document summary { display: grid; grid-template-columns: 1fr auto; gap: 12px; padding: 13px 16px; cursor: pointer; font-weight: 700; }.document summary small { color: var(--vscode-descriptionForeground); font-weight: 400; }.document-actions { padding: 10px 20px 0; border-top: 1px solid var(--vscode-widget-border); }.document-actions > span { margin-left: auto; }.document .markdown { padding: 2px 20px 20px; }
	.overview-actions { display: flex; flex-wrap: wrap; align-items: center; justify-content: end; gap: 9px; }.status-menu { position: relative; }.status-menu > summary { list-style: none; cursor: pointer; }.status-menu > summary::-webkit-details-marker { display: none; }.status-menu > div { position: absolute; top: calc(100% + 6px); right: 0; z-index: 15; display: grid; min-width: 180px; padding: 5px; border: 1px solid var(--vscode-widget-border); background: var(--vscode-menu-background, var(--vscode-sideBar-background)); box-shadow: 0 5px 14px rgb(0 0 0 / 25%); }.status-menu button { padding: 7px 9px; border: 0; color: var(--vscode-menu-foreground, var(--vscode-foreground)); background: transparent; text-align: left; cursor: pointer; }.status-menu button:hover { background: var(--vscode-menu-selectionBackground, var(--vscode-list-hoverBackground)); }.danger-button { min-height: 30px; padding: 5px 10px; border: 1px solid var(--vscode-inputValidation-errorBorder, var(--red)); color: var(--vscode-errorForeground); background: transparent; cursor: pointer; }.danger-button:hover { background: var(--vscode-inputValidation-errorBackground); }
	.overview-tile { margin-top: 16px; }.lint-summary { display: flex; align-items: center; gap: 14px; }.lint-summary strong { font-size: 28px; }.lint-summary span, .error-text { color: var(--vscode-descriptionForeground); }.glossary-toolbar { display: flex; align-items: center; gap: 10px; margin-bottom: 18px; padding: 12px; border: 1px solid var(--vscode-widget-border); background: var(--vscode-sideBar-background); }.glossary-toolbar input { flex: 1; min-width: 180px; min-height: 32px; padding: 5px 9px; border: 1px solid var(--vscode-input-border); color: var(--vscode-input-foreground); background: var(--vscode-input-background); }.glossary-tabs { display: flex; gap: 4px; }.glossary-tab { padding: 5px 9px; border: 1px solid var(--vscode-widget-border); color: var(--vscode-foreground); background: transparent; cursor: pointer; }.glossary-tab.active { color: var(--vscode-button-foreground); background: var(--vscode-button-background); }.glossary-toolbar > span { color: var(--vscode-descriptionForeground); font-size: 10px; }.glossary-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(280px, 1fr)); gap: 10px; }.glossary-card { padding: 14px; border: 1px solid var(--vscode-widget-border); border-top: 3px solid var(--green); background: var(--vscode-sideBar-background); }.glossary-card[data-status="draft"] { border-top-color: var(--purple); }.glossary-card[data-status="deprecated"] { border-top-color: var(--orange); }.glossary-card > div { display: flex; justify-content: space-between; gap: 10px; }.glossary-card p { color: var(--vscode-descriptionForeground); line-height: 1.45; }.term-status { color: var(--vscode-descriptionForeground); font-size: 9px; text-transform: uppercase; }.glossary-card footer { display: grid; grid-template-columns: 1fr auto; align-items: center; gap: 8px; }.glossary-card footer::before { content: ''; grid-column: 1; grid-row: 1; height: 3px; background: var(--vscode-progressBar-background); }.glossary-card footer i { z-index: 1; grid-column: 1; grid-row: 1; height: 3px; background: var(--green); }.glossary-card footer span { color: var(--vscode-descriptionForeground); font-size: 9px; }.empty.inline { margin: 30px auto; }.diagnostics-grid { display: grid; grid-template-columns: repeat(2, minmax(260px, 1fr)); gap: 12px; }.diagnostics-grid .panel { border-top-color: var(--blue); }.diagnostics-grid .wide { grid-column: 1 / -1; }.diagnostics-grid h2 { margin-top: 0; font-size: 15px; }.diagnostics-grid dl { display: grid; grid-template-columns: auto 1fr; gap: 7px 14px; }.diagnostics-grid dt { color: var(--vscode-descriptionForeground); }.diagnostics-grid dd { margin: 0; overflow-wrap: anywhere; }.diagnostics-grid li { margin-bottom: 6px; overflow-wrap: anywhere; }.diagnostic.issue { padding: 10px; border-left: 3px solid var(--red); background: var(--vscode-sideBar-background); }
	.alpha-nav { display: flex; flex-wrap: wrap; gap: 4px; margin: -8px 0 16px; }.alpha-button { width: 28px; height: 28px; padding: 0; border: 1px solid var(--vscode-widget-border); color: var(--vscode-foreground); background: var(--vscode-sideBar-background); cursor: pointer; }.alpha-button:hover { border-color: var(--vscode-focusBorder); background: var(--vscode-list-hoverBackground); }
	.compact-stats .stat { min-height: 92px; }.board-scroll { overflow-x: auto; padding-bottom: 18px; }.board { display: grid; grid-template-columns: repeat(5, minmax(210px, 1fr)); gap: 12px; min-width: 1098px; align-items: start; }.column { min-height: 320px; padding: 10px; border-top: 3px solid var(--tone); background: var(--vscode-sideBar-background); }.column > header { display: flex; align-items: center; justify-content: space-between; margin-bottom: 9px; padding: 3px 2px 10px; border-bottom: 1px solid var(--vscode-widget-border); }.column h2 { margin: 0; color: var(--tone); font-size: 11px; text-transform: uppercase; }.column > header span { min-width: 20px; padding: 2px 6px; border-radius: 10px; color: var(--vscode-badge-foreground); background: var(--vscode-badge-background); font-size: 10px; text-align: center; }.card { display: block; width: 100%; margin-bottom: 8px; padding: 10px; border: 1px solid var(--vscode-widget-border); border-radius: 3px; color: var(--vscode-foreground); background: var(--vscode-editor-background); text-align: left; cursor: pointer; }.card:hover { border-color: var(--vscode-focusBorder); background: var(--vscode-list-hoverBackground); }.card-id { display: flex; justify-content: space-between; gap: 8px; margin-bottom: 7px; color: var(--vscode-descriptionForeground); font-size: 10px; }.card-id i { color: var(--tone); font-style: normal; }.card > strong { display: block; font-size: 12px; line-height: 1.4; overflow-wrap: anywhere; }.card > small { display: block; margin-top: 7px; color: var(--vscode-descriptionForeground); line-height: 1.35; }.column-empty { margin: 28px 4px; color: var(--vscode-descriptionForeground); font-size: 11px; text-align: center; }.empty { max-width: 560px; margin: 90px auto; text-align: center; }.empty > p:last-child { color: var(--vscode-descriptionForeground); }.modal[hidden] { display: none; }.modal { position: fixed; inset: 0; z-index: 20; display: grid; place-items: center; padding: 20px; }.modal-overlay { position: absolute; inset: 0; width: 100%; border: 0; background: rgb(0 0 0 / 55%); }.modal-dialog { z-index: 1; width: min(680px, 100%); max-height: 80vh; padding: 22px; overflow-y: auto; border: 1px solid var(--vscode-widget-border); border-top: 3px solid var(--purple); background: var(--vscode-editor-background); box-shadow: 0 12px 40px rgb(0 0 0 / 35%); }.modal-dialog > header { display: flex; justify-content: space-between; gap: 14px; }.modal-dialog h2 { margin: 4px 0 12px; font-size: 18px; }.modal-close { width: 30px; height: 30px; border: 1px solid var(--vscode-widget-border); color: var(--vscode-foreground); background: transparent; cursor: pointer; }.modal-meta { display: flex; flex-wrap: wrap; gap: 6px; }.modal-meta span { padding: 4px 7px; border: 1px solid var(--vscode-widget-border); color: var(--vscode-descriptionForeground); font-size: 10px; }.modal-task-text { line-height: 1.55; }.modal-dialog footer { padding-top: 14px; border-top: 1px solid var(--vscode-widget-border); }
	@media (max-width: 760px) { .topbar { grid-template-columns: 40px 1fr; }.feature-field { grid-column: 1 / -1; }.updated { display: none; }.shell, .shell.sidebar-collapsed { display: block; }.sidebar { display: flex; gap: 3px; padding: 8px; overflow-x: auto; border-right: 0; border-bottom: 1px solid var(--vscode-widget-border); }.sidebar-toggle, .sidebar-update { display: none; }.nav-group, .nav-subgroup { display: contents; }.nav-group > summary, .nav-subgroup > summary { display: none; }.sidebar-collapsed .nav-item > span:last-child { display: inline; }.nav-item { width: auto; min-width: max-content; border-left: 0; border-bottom: 2px solid transparent; }.nav-item.active { border-bottom-color: var(--green); }.content { padding: 18px 12px; }.view-header { align-items: start; flex-direction: column; }.stats { grid-template-columns: repeat(2, minmax(120px, 1fr)); }.artifact-grid { grid-template-columns: 1fr; }.dossier-toolbar { align-items: stretch; flex-direction: column; }.document summary { grid-template-columns: 1fr; }.document summary small { overflow-wrap: anywhere; }.glossary-toolbar { align-items: stretch; flex-direction: column; }.diagnostics-grid { grid-template-columns: 1fr; }.diagnostics-grid .wide { grid-column: auto; } }
`;

const workflowStyles = `
	.board-scroll { overflow-x: visible; }
	.board { grid-template-columns: repeat(5, minmax(120px, 1fr)); min-width: 0; }
	.column { min-width: 0; }
	.workflow-hero { align-items: center; padding: 4px 0 10px; }
	.workflow-hero h1 { font-size: 28px; }
	.workflow-mode { display: inline-flex; align-items: center; min-height: 28px; padding: 4px 9px; border: 1px solid var(--yellow); color: var(--yellow); font-size: 10px; font-weight: 700; text-transform: uppercase; }
	.workflow-landing { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 360px), 1fr)); gap: 14px; align-items: stretch; }
	.workflow-landing > *, .workflow-layout > *, .workflow-start > *, .workflow-aside > * { min-width: 0; max-width: 100%; }
	.workflow-backlog { min-width: 0; container: workflow-backlog / inline-size; }
	.workflow-start { display: grid; align-content: start; gap: 18px; height: 100%; }
	.selected-workitem { display: flex; align-items: center; justify-content: space-between; gap: 18px; border-top-color: var(--green); }.selected-workitem h2 { margin: 4px 0 6px; font-size: 17px; overflow-wrap: anywhere; }.selected-workitem p { margin: 0; color: var(--vscode-descriptionForeground); }.selected-workitem > div:last-child { display: flex; flex-wrap: wrap; justify-content: end; gap: 8px; }.selected-workitem > div:last-child button { min-height: 30px; padding: 5px 10px; border: 1px solid var(--vscode-button-border, transparent); color: var(--vscode-button-foreground); background: var(--vscode-button-background); cursor: pointer; }
	.selected-workitem { display: grid; align-content: start; align-items: start; height: 100%; }.selected-workitem-heading { display: flex; align-items: start; justify-content: space-between; gap: 12px; }.branch-form { display: grid; gap: 6px; }.branch-form label { color: var(--vscode-descriptionForeground); font-size: 10px; font-weight: 700; }.branch-form > div { display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: 7px; }.branch-form input { font-family: var(--vscode-editor-font-family); }.branch-form button, .selected-workitem > button { min-height: 34px; padding: 6px 11px; border: 1px solid var(--vscode-button-border, transparent); color: var(--vscode-button-foreground); background: var(--vscode-button-background); cursor: pointer; }.branch-ready { padding-left: 10px; border-left: 3px solid var(--green); color: var(--green) !important; }
	.workflow-start h2, .workflow-backlog h2, .workflow-files h2 { margin: 4px 0 6px; font-size: 17px; }
	.workflow-start p, .workflow-empty { margin: 0; color: var(--vscode-descriptionForeground); line-height: 1.5; }
	.workflow-start form { display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: 7px; min-width: 0; }
	.workflow-start input, .workflow-settings select, .workflow-composer textarea, .clarification textarea { width: 100%; min-height: 34px; padding: 7px 9px; border: 1px solid var(--vscode-input-border); color: var(--vscode-input-foreground); background: var(--vscode-input-background); resize: vertical; }
	.workflow-start input, .workflow-settings select, .workflow-composer textarea, .clarification textarea, .backlog-filters input, .backlog-filters select { min-width: 0; max-width: 100%; }
	.workflow-start form button, .workflow-composer button, .clarification button { min-height: 34px; padding: 6px 11px; border: 1px solid var(--vscode-button-border, transparent); color: var(--vscode-button-foreground); background: var(--vscode-button-background); cursor: pointer; }
	.backlog-filters { display: grid; grid-template-columns: minmax(0, 1.25fr) minmax(0, .75fr) minmax(0, 1fr) minmax(0, auto); gap: 8px; align-items: end; margin-bottom: 12px; }
	.backlog-filters label { display: grid; gap: 5px; min-width: 0; }
	.backlog-filters label > span { color: var(--vscode-descriptionForeground); font-size: 9px; font-weight: 700; text-transform: uppercase; }
	.backlog-filters input, .backlog-filters select { width: 100%; min-width: 0; min-height: 34px; padding: 6px 8px; border: 1px solid var(--vscode-input-border); color: var(--vscode-input-foreground); background: var(--vscode-input-background); }
	.backlog-filters button { min-width: 0; max-width: 100%; min-height: 34px; padding: 6px 10px; border: 1px solid var(--vscode-widget-border); color: var(--vscode-button-secondaryForeground); background: var(--vscode-button-secondaryBackground); overflow-wrap: anywhere; cursor: pointer; }
	.workitem-list { display: grid; max-height: min(560px, calc(100vh - 300px)); overflow-y: auto; border-top: 1px solid var(--vscode-widget-border); }
	.workitem-list [hidden] { display: none; }
	.workitem-list button { display: grid; grid-template-columns: 68px minmax(0, 1fr) minmax(0, auto); align-items: center; gap: 10px; min-width: 0; min-height: 52px; padding: 9px; border: 0; border-bottom: 1px solid var(--vscode-widget-border); color: var(--vscode-foreground); background: transparent; text-align: left; cursor: pointer; }
	.workitem-list button:hover, .workitem-list button.selected { background: var(--vscode-list-hoverBackground); }
	.workitem-list button.selected { box-shadow: inset 3px 0 var(--green); }
	.workitem-list span, .workitem-list small { min-width: 0; color: var(--vscode-descriptionForeground); font-size: 10px; overflow-wrap: anywhere; }
	.workitem-list strong { min-width: 0; overflow-wrap: anywhere; }
	.backlog-empty { margin: 0; padding: 28px 12px; color: var(--vscode-descriptionForeground); text-align: center; }
	.workflow-error { padding: 11px 13px; border-left: 3px solid var(--red); color: var(--vscode-errorForeground); background: var(--vscode-inputValidation-errorBackground); }
	.workflow-header { align-items: center; }
	.workflow-header > div:first-child { min-width: 0; }
	.workflow-header h1, .workflow-header p { overflow-wrap: anywhere; }
	.workflow-header-actions { display: flex; flex-wrap: wrap; align-items: center; justify-content: end; gap: 8px; min-width: 0; }
	.workflow-header-actions > * { max-width: 100%; }
	.workflow-steps { display: grid; grid-template-columns: repeat(5, minmax(125px, 1fr)); max-width: 100%; margin-bottom: 16px; overflow-x: auto; border: 1px solid var(--vscode-widget-border); background: var(--vscode-sideBar-background); }
	.workflow-step-item { position: relative; min-width: 125px; border-right: 1px solid var(--vscode-widget-border); }.workflow-step-item:last-child { border-right: 0; }
	.workflow-step { display: grid; grid-template-columns: 34px 1fr; grid-template-rows: auto auto; column-gap: 9px; width: 100%; min-height: 82px; padding: 10px 38px 10px 10px; border: 0; color: var(--vscode-foreground); background: transparent; text-align: left; cursor: pointer; }
	.workflow-step-reset { position: absolute; top: 7px; right: 7px; z-index: 1; display: grid; place-items: center; width: 24px; height: 24px; padding: 0; border: 1px solid transparent; border-radius: 3px; color: var(--vscode-errorForeground); background: transparent; font-size: 18px; line-height: 1; cursor: pointer; }.workflow-step-reset:hover:not(:disabled) { border-color: var(--vscode-inputValidation-errorBorder, var(--red)); background: var(--vscode-inputValidation-errorBackground); }.workflow-step-reset:focus-visible { outline: 1px solid var(--vscode-focusBorder); outline-offset: 1px; }.workflow-step-reset:disabled { color: var(--vscode-disabledForeground); cursor: default; opacity: .55; }
	.workflow-step > span { grid-row: 1 / 3; align-self: center; display: grid; place-items: center; width: 30px; height: 30px; border: 1px solid var(--vscode-widget-border); color: var(--vscode-descriptionForeground); }
	.workflow-step strong { align-self: end; font-size: 12px; }
	.workflow-step small { color: var(--vscode-descriptionForeground); font-size: 9px; }
	.workflow-step.complete > span { border-color: var(--green); color: var(--green); }
	.workflow-step.optional > span { border-style: dashed; }
	.workflow-step.locked { opacity: .48; cursor: not-allowed; }
	.workflow-step.current { box-shadow: inset 0 -3px var(--yellow); background: var(--vscode-list-hoverBackground); }
	.workflow-step.current > span { border-color: var(--yellow); color: var(--yellow); }
	.workflow-layout { display: grid; grid-template-columns: minmax(0, 1fr) minmax(min(100%, 260px), 340px); gap: 14px; align-items: start; }
	.workflow-primary, .workflow-aside { min-width: 0; }
	.workflow-aside { display: grid; gap: 14px; }
	.workflow-conversation { min-height: 520px; }
	.workflow-conversation > .panel-heading { padding-bottom: 14px; border-bottom: 1px solid var(--vscode-widget-border); }
	.agent-chat-heading { align-items: center; flex-wrap: wrap; }
	.agent-chat-heading > div { min-width: 0; }
	.agent-chat-heading h2 { overflow-wrap: anywhere; }
	.agent-chat-heading h2 { font-family: var(--vscode-editor-font-family); }
	.agent-state { padding: 4px 7px; border: 1px solid var(--vscode-widget-border); }
	.agent-state.running { border-color: var(--yellow); color: var(--yellow); }
	.timeline { display: grid; gap: 12px; max-height: min(620px, calc(100vh - 440px)); min-height: 210px; padding-right: 5px; overflow-y: auto; }
	.timeline-entry { padding: 8px 12px; border-left: 3px solid var(--blue); background: var(--vscode-editor-background); }
	.timeline-entry.user { border-left-color: var(--yellow); }
	.timeline-entry.error { border-left-color: var(--red); }
	.timeline-entry.status { border-left-color: var(--vscode-descriptionForeground); }
	.timeline-entry header { display: flex; justify-content: space-between; gap: 10px; }
	.timeline-entry header span { color: var(--vscode-descriptionForeground); font-size: 9px; }
	.timeline-entry p { margin: 8px 0 0; line-height: 1.55; white-space: pre-wrap; overflow-wrap: anywhere; }
	.chat-content { margin-top: 8px; line-height: 1.55; overflow-wrap: anywhere; }
	.chat-content > :first-child { margin-top: 0; }
	.chat-content > :last-child { margin-bottom: 0; }
	.agent-running { border-left-color: var(--green); }
	.agent-activity { display: grid; grid-template-columns: 22px 1fr; gap: 10px; margin-top: 12px; }
	.agent-activity > i { width: 18px; height: 18px; border: 2px solid var(--vscode-widget-border); border-top-color: var(--green); border-radius: 50%; animation: agent-spin .8s linear infinite; }
	.agent-activity strong { font-size: 12px; }
	.agent-activity p { max-height: 4.7em; overflow: hidden; color: var(--vscode-descriptionForeground); font-size: 10px; }
	.agent-running footer { display: flex; align-items: center; justify-content: space-between; gap: 10px; margin-top: 14px; padding-top: 10px; border-top: 1px solid var(--vscode-widget-border); }
	.agent-running footer span { color: var(--vscode-descriptionForeground); font-size: 9px; font-variant-numeric: tabular-nums; }
	.agent-running footer button { min-height: 28px; padding: 4px 9px; border: 1px solid var(--vscode-widget-border); color: var(--vscode-button-secondaryForeground); background: var(--vscode-button-secondaryBackground); cursor: pointer; }
	@keyframes agent-spin { to { transform: rotate(360deg); } }
	.workflow-composer { margin-top: 16px; padding-top: 14px; border-top: 1px solid var(--vscode-widget-border); }
	.workflow-composer > div { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 12px; margin-top: 8px; }
	.workflow-composer span { color: var(--vscode-descriptionForeground); font-size: 9px; }
	.workflow-composer button.secondary { color: var(--vscode-button-secondaryForeground); background: var(--vscode-button-secondaryBackground); }
	.workflow-settings { border-top-color: var(--blue); }
	.workflow-push { display: grid; gap: 9px; border-top-color: var(--green); }.workflow-push p { margin: 0; color: var(--vscode-descriptionForeground); font-size: 10px; }.workflow-branch { padding: 8px 9px; border-left: 3px solid var(--green); background: var(--vscode-editor-background); font-family: var(--vscode-editor-font-family); font-size: 11px; overflow-wrap: anywhere; }.workflow-push button { min-height: 34px; padding: 6px 11px; border: 1px solid var(--vscode-button-border, transparent); color: var(--vscode-button-foreground); background: var(--vscode-button-background); cursor: pointer; }.workflow-push button:disabled { color: var(--vscode-disabledForeground); background: var(--vscode-button-secondaryBackground); cursor: default; opacity: .55; }
	.workflow-settings label { display: block; margin: 10px 0 6px; font-size: 11px; font-weight: 700; }
	.workflow-agent { display: block; max-width: 100%; padding: 8px 9px; border-left: 3px solid var(--green); background: var(--vscode-editor-background); font-family: var(--vscode-editor-font-family); font-size: 11px; overflow-wrap: anywhere; }
	.workflow-file-group { display: grid; gap: 5px; margin-top: 15px; }
	.workflow-file-group > strong { color: var(--vscode-descriptionForeground); font-size: 9px; text-transform: uppercase; }
	.workflow-file-group > span { color: var(--vscode-descriptionForeground); font-size: 10px; }
	.workflow-file-group button { display: grid; gap: 3px; width: 100%; min-width: 0; padding: 8px; border: 1px solid var(--vscode-widget-border); color: var(--vscode-foreground); background: var(--vscode-editor-background); text-align: left; cursor: pointer; }
	.workflow-file-group button span { min-width: 0; overflow-wrap: anywhere; }
	.workflow-file-group button:hover { border-color: var(--vscode-focusBorder); }
	.workflow-file-group button small { color: var(--vscode-descriptionForeground); font-size: 9px; overflow-wrap: anywhere; }
	.clarification { margin: 14px 0; padding: 15px; border: 1px solid var(--yellow); background: var(--vscode-editor-background); }
	.clarification h3 { margin: 6px 0 12px; font-size: 14px; line-height: 1.45; }
	.clarification-options { display: grid; gap: 7px; margin-bottom: 12px; }.clarification-options button { display: grid; grid-template-columns: 30px minmax(0, 1fr); align-items: center; gap: 10px; width: 100%; min-height: 44px; color: var(--vscode-foreground); background: var(--vscode-sideBar-background); text-align: left; }.clarification-options button:hover { border-color: var(--vscode-focusBorder); background: var(--vscode-list-hoverBackground); }.clarification-key { display: grid; place-items: center; width: 28px; height: 28px; border: 1px solid var(--yellow); color: var(--yellow); font-weight: 700; }
	.clarification form { display: grid; gap: 8px; }
	.clarification form button { justify-self: end; }
	.clarify-spec { max-height: 760px; margin-top: 14px; overflow: auto; border-top-color: var(--green); }.clarify-changes { display: grid; gap: 12px; }.clarify-change { overflow: hidden; border: 1px solid var(--vscode-widget-border); border-left: 4px solid var(--blue); background: var(--vscode-editor-background); }.clarify-change.added { border-left-color: var(--green); }.clarify-change.removed { border-left-color: var(--red); }.clarify-change > header { display: flex; align-items: center; gap: 9px; padding: 10px 12px; border-bottom: 1px solid var(--vscode-widget-border); background: var(--vscode-sideBar-background); }.clarify-change > header span { display: grid; place-items: center; width: 23px; height: 23px; border: 1px solid currentColor; border-radius: 50%; color: var(--vscode-descriptionForeground); font-size: 10px; }.clarify-change > header strong { font-size: 12px; }.change-comparison { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); }.clarify-change.added .change-comparison, .clarify-change.removed .change-comparison { grid-template-columns: 1fr; }.change-version { min-width: 0; padding: 12px; }.change-version + .change-version { border-left: 1px solid var(--vscode-widget-border); }.change-version > span { display: block; margin-bottom: 8px; color: var(--vscode-descriptionForeground); font-size: 9px; font-weight: 700; text-transform: uppercase; }.change-version > div { line-height: 1.55; overflow-wrap: anywhere; }.change-version p { margin: 0 0 5px; }.change-version p:last-child { margin-bottom: 0; }.change-version.before { background: color-mix(in srgb, var(--red) 7%, transparent); }.change-version.after { background: color-mix(in srgb, var(--green) 7%, transparent); }.clarify-no-changes { padding: 18px; border-left: 4px solid var(--vscode-descriptionForeground); background: var(--vscode-editor-background); }.clarify-no-changes p { margin: 6px 0 0; color: var(--vscode-descriptionForeground); line-height: 1.5; }
	@container workflow-backlog (max-width: 680px) { .backlog-filters { grid-template-columns: repeat(2, minmax(0, 1fr)); }.backlog-search { grid-column: 1 / -1; }.backlog-filters button { width: 100%; }.workitem-list button { grid-template-columns: 56px minmax(0, 1fr); }.workitem-list small { grid-column: 2; } }
	@container workflow-backlog (max-width: 420px) { .backlog-filters { grid-template-columns: minmax(0, 1fr); }.backlog-search { grid-column: auto; }.panel-heading { align-items: start; flex-direction: column; gap: 6px; }.workitem-list button { grid-template-columns: 1fr; gap: 4px; }.workitem-list small { grid-column: 1; } }
	@media (max-width: 1100px) { .workflow-layout { grid-template-columns: 1fr; }.workflow-aside { grid-template-columns: repeat(2, minmax(0, 1fr)); }.workflow-step { min-width: 145px; }.timeline { max-height: 520px; } }
	@media (max-width: 760px) { .board { grid-template-columns: repeat(2, minmax(120px, 1fr)); }.workflow-aside { grid-template-columns: 1fr; }.workflow-header-actions { width: 100%; align-items: stretch; flex-direction: column; }.workflow-header-actions > * { width: 100%; }.workflow-composer > div { align-items: stretch; flex-direction: column; }.workflow-composer button { width: 100%; }.timeline-entry header { flex-direction: column; }.workflow-start form { grid-template-columns: 1fr; }.selected-workitem { align-items: stretch; flex-direction: column; }.selected-workitem > div:last-child { justify-content: stretch; }.selected-workitem > div:last-child button { flex: 1; }.change-comparison { grid-template-columns: 1fr; }.change-version + .change-version { border-top: 1px solid var(--vscode-widget-border); border-left: 0; } }
	@media (max-width: 480px) { .panel { padding: 16px; }.workflow-steps { margin-inline: -4px; }.workflow-step { min-width: 132px; }.agent-running footer { align-items: stretch; flex-direction: column; }.agent-running footer button { width: 100%; } }
`;
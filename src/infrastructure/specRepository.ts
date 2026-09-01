import * as vscode from 'vscode';

import type { ArtifactFormat, ArtifactKind, ArtifactModel, BlockerModel, FeatureModel, FeatureStatus, ProgressModel, TaskModel, TestState } from '../domain/models';
import { deriveStatus } from '../domain/statusEngine';
import { parseMarkdownArtifact, type ParsedMarkdownArtifact } from './markdownArtifactParser';
import { WorkspaceSpecLocator, type SpecRoot } from './workspaceSpecLocator';

interface KnownArtifact {
	readonly fileName: string;
	readonly kind: ArtifactKind;
}

interface ReadArtifact {
	readonly model: ArtifactModel;
	readonly parsed?: ParsedMarkdownArtifact;
	readonly markdown?: string;
}

const knownArtifacts: readonly KnownArtifact[] = [
	{ fileName: 'spec.md', kind: 'spec' },
	{ fileName: 'plan.md', kind: 'plan' },
	{ fileName: 'tasks.md', kind: 'tasks' },
	{ fileName: 'research.md', kind: 'research' },
	{ fileName: 'data-model.md', kind: 'dataModel' },
	{ fileName: 'quickstart.md', kind: 'quickstart' },
	{ fileName: 'test-results.md', kind: 'testResults' },
];

export class SpecRepository {
	public constructor(
		private readonly locator: WorkspaceSpecLocator,
		private readonly output: vscode.LogOutputChannel,
	) {}

	public async scanAll(): Promise<readonly FeatureModel[]> {
		const roots = await this.locator.locate();
		const featureGroups = await Promise.all(roots.map(root => this.scanRoot(root)));
		return featureGroups.flat().sort((left, right) => left.id.localeCompare(right.id));
	}

	private async scanRoot(root: SpecRoot): Promise<readonly FeatureModel[]> {
		const configuration = vscode.workspace.getConfiguration('speckitBoard', root.workspaceFolder.uri);
		const patternText = configuration.get<string>('featureFolderPattern', '^[0-9]+-.+$');
		const showIncomplete = configuration.get<boolean>('showIncompleteFeatures', true);
		let featurePattern: RegExp;

		try {
			featurePattern = new RegExp(patternText, 'u');
		} catch (error) {
			this.output.error(`Invalid featureFolderPattern "${patternText}".`, error);
			return [];
		}

		try {
			const entries = await vscode.workspace.fs.readDirectory(root.uri);
			const featureEntries = entries.filter(
				([name, type]) => (type & vscode.FileType.Directory) !== 0 && featurePattern.test(name),
			);
			const features = await Promise.all(featureEntries.map(([name]) => this.scanFeature(root, name)));
			return showIncomplete ? features : features.filter(feature => feature.artifacts.some(artifact => artifact.kind === 'spec' && artifact.exists));
		} catch (error) {
			this.output.error(`Unable to scan Spec Kit root ${root.uri.toString()}.`, error);
			return [];
		}
	}

	private async scanFeature(root: SpecRoot, folderName: string): Promise<FeatureModel> {
		const featureRoot = vscode.Uri.joinPath(root.uri, folderName);
		const [knownArtifactResults, researchArtifacts, contractArtifacts, checklistArtifacts, statusOverride] = await Promise.all([
			Promise.all(knownArtifacts.map(artifact => this.readArtifact(root, featureRoot, artifact))),
			this.readArtifactDirectory(root, featureRoot, 'research', 'research'),
			this.readArtifactDirectory(root, featureRoot, 'contracts', 'contract'),
			this.readArtifactDirectory(root, featureRoot, 'checklists', 'checklist'),
			this.readStatusOverride(root, featureRoot),
		]);
		const artifacts = [...knownArtifactResults, ...researchArtifacts, ...contractArtifacts, ...checklistArtifacts];
		const specArtifact = artifacts.find(artifact => artifact.model.kind === 'spec');
		const planArtifact = artifacts.find(artifact => artifact.model.kind === 'plan');
		const taskArtifact = artifacts.find(artifact => artifact.model.kind === 'tasks');
		const testArtifact = artifacts.find(artifact => artifact.model.kind === 'testResults');
		const tasks = taskArtifact?.parsed?.tasks ?? [];
		const progress = calculateProgress(tasks);
		const blockers = findTaskBlockers(tasks);
		const testEvidenceMode = vscode.workspace
			.getConfiguration('speckitBoard', root.workspaceFolder.uri)
			.get<'auto' | 'always' | 'never'>('requireTestEvidence', 'auto');
		const testEvidenceRequired = testEvidenceMode === 'always'
			|| (testEvidenceMode === 'auto' && tasks.some(task => /\b(test(?:s|nachweis|ausführung)?|quickstart)\b/iu.test(task.text)));
		const testState = inferTestState(testArtifact?.markdown);
		const statusDecision = deriveStatus({
			hasUsableSpec: specArtifact?.model.exists === true,
			hasPlan: planArtifact?.model.exists === true,
			hasTaskArtifact: taskArtifact?.model.exists === true,
			hasActiveClarification: false,
			hasOpenRequirementsChecklist: false,
			totalTasks: progress.total,
			doneTasks: progress.done,
			implementationOpen: progress.implementationOpen,
			validationOpen: progress.validationOpen,
			activeBlockers: blockers.length,
			testEvidenceRequired,
			testState,
			override: statusOverride,
		});
		const separatorIndex = folderName.indexOf('-');
		const id = separatorIndex === -1 ? folderName : folderName.slice(0, separatorIndex);
		const slug = separatorIndex === -1 ? '' : folderName.slice(separatorIndex + 1);

		return {
			key: `${root.workspaceFolder.uri.toString()}::${featureRoot.toString()}`,
			id,
			slug,
			title: specArtifact?.parsed?.title ?? toDisplayTitle(slug || folderName),
			rootUri: featureRoot.toString(),
			workspaceFolderUri: root.workspaceFolder.uri.toString(),
			artifacts: artifacts.map(artifact => artifact.model),
			tasks,
			blockers,
			progress,
			statusDecision,
			lastUpdated: Date.now(),
		};
	}

	private async readStatusOverride(root: SpecRoot, featureRoot: vscode.Uri): Promise<FeatureStatus | undefined> {
		const fileName = vscode.workspace.getConfiguration('speckitBoard', root.workspaceFolder.uri).get<string>('overrideFileName', '.speckit-board.json');
		try {
			const content = new TextDecoder('utf-8').decode(await vscode.workspace.fs.readFile(vscode.Uri.joinPath(featureRoot, fileName)));
			return parseStatusOverride(content);
		} catch (error) {
			if (!(error instanceof vscode.FileSystemError) || error.code !== 'FileNotFound') {
				this.output.warn(`Unable to read status override for ${featureRoot.toString()}.`, error);
			}
			return undefined;
		}
	}

	private async readArtifactDirectory(
		root: SpecRoot,
		featureRoot: vscode.Uri,
		directoryName: string,
		kind: ArtifactKind,
	): Promise<readonly ReadArtifact[]> {
		const discovered: KnownArtifact[] = [];

		const visitDirectory = async (relativeSegments: readonly string[]): Promise<void> => {
			const directoryUri = vscode.Uri.joinPath(featureRoot, ...relativeSegments);
			let entries: readonly [string, vscode.FileType][];

			try {
				entries = await vscode.workspace.fs.readDirectory(directoryUri);
			} catch (error) {
				if (!(error instanceof vscode.FileSystemError) || error.code !== 'FileNotFound') {
					this.output.warn(`Unable to scan artifact directory ${directoryUri.toString()}.`, error);
				}
				return;
			}

			for (const [name, type] of entries) {
				if ((type & vscode.FileType.Directory) !== 0) {
					await visitDirectory([...relativeSegments, name]);
				} else if ((type & vscode.FileType.SymbolicLink) === 0
					&& (type & vscode.FileType.File) !== 0
					&& supportedArtifactPattern.test(name)) {
					discovered.push({ fileName: [...relativeSegments, name].join('/'), kind });
				}
			}
		};

		await visitDirectory([directoryName]);
		discovered.sort((left, right) => left.fileName.localeCompare(right.fileName));
		return Promise.all(discovered.map(artifact => this.readArtifact(root, featureRoot, artifact)));
	}

	private async readArtifact(
		root: SpecRoot,
		featureRoot: vscode.Uri,
		artifact: KnownArtifact,
	): Promise<ReadArtifact> {
		const uri = vscode.Uri.joinPath(featureRoot, ...artifact.fileName.split('/'));
		const format = artifactFormat(artifact.fileName);
		const maxBytes = vscode.workspace
			.getConfiguration('speckitBoard', root.workspaceFolder.uri)
			.get<number>('maxArtifactBytes', 2_097_152);

		try {
			const stat = await vscode.workspace.fs.stat(uri);
			if (format === 'binary') {
				return { model: createArtifactModel(artifact, uri, true, format) };
			}
			if (stat.size > maxBytes) {
				this.output.warn(`Skipped oversized artifact ${uri.toString()} (${stat.size} bytes).`);
				return { model: createArtifactModel(artifact, uri, false, format) };
			}

			const markdown = new TextDecoder('utf-8').decode(await vscode.workspace.fs.readFile(uri));
			const parsed = format === 'markdown'
				? parseMarkdownArtifact(markdown, uri.toString(), artifact.kind)
				: undefined;
			return {
				model: {
					...createArtifactModel(artifact, uri, true, format),
					title: parsed?.title,
					markdown: format === 'markdown' ? markdown : undefined,
					content: markdown,
					sections: parsed?.sections ?? [],
					modifiedAt: stat.mtime,
				},
				parsed,
				markdown,
			};
		} catch (error) {
			if (error instanceof vscode.FileSystemError && error.code !== 'FileNotFound') {
				this.output.warn(`Unable to read artifact ${uri.toString()}.`, error);
			}
			return { model: createArtifactModel(artifact, uri, false, format) };
		}
	}
}

const supportedArtifactPattern = /\.(?:md|json|ya?ml|csv|txt|xlsx?)$/iu;

function isFeatureStatus(value: unknown): value is FeatureStatus {
	return typeof value === 'string' && ['spec-open', 'planning', 'ready', 'in-progress', 'validation', 'done'].includes(value);
}

export function parseStatusOverride(content: string): FeatureStatus | undefined {
	const parsed = JSON.parse(content) as { readonly version?: unknown; readonly status?: unknown };
	return parsed.version === 1 && isFeatureStatus(parsed.status) ? parsed.status : undefined;
}

function createArtifactModel(
	artifact: KnownArtifact,
	uri: vscode.Uri,
	exists: boolean,
	format: ArtifactFormat = artifactFormat(artifact.fileName),
): ArtifactModel {
	return {
		kind: artifact.kind,
		uri: uri.toString(),
		relativePath: artifact.fileName,
		exists,
		format,
		sections: [],
	};
}

function calculateProgress(tasks: readonly TaskModel[]): ProgressModel {
	const done = tasks.filter(task => task.checked).length;
	const openTasks = tasks.filter(task => !task.checked);
	const implementationOpen = openTasks.filter(task => task.kind === 'setup' || task.kind === 'implementation' || task.kind === 'unknown').length;
	const validationOpen = openTasks.length - implementationOpen;

	return {
		total: tasks.length,
		done,
		open: openTasks.length,
		implementationOpen,
		validationOpen,
		percent: tasks.length === 0 ? undefined : Math.round((done / tasks.length) * 100),
	};
}

function findTaskBlockers(tasks: readonly TaskModel[]): readonly BlockerModel[] {
	return tasks
		.filter(task => !task.checked && /\b(blocked|blockiert)\b/iu.test(task.text))
		.map(task => ({
			id: `task:${task.id}`,
			message: task.text,
			active: true,
			sourceKind: 'tasks',
			location: task.location,
		}));
}

function inferTestState(markdown: string | undefined): TestState {
	if (markdown === undefined) {
		return 'absent';
	}

	const overallMatches = Array.from(markdown.matchAll(/\bOVERALL\s+status\s*[=:]\s*(PASS|FAIL|BLOCKED)\b/giu));
	const overall = overallMatches.at(-1)?.[1]?.toLocaleLowerCase();
	if (overall === 'pass' || overall === 'fail' || overall === 'blocked') {
		return overall;
	}

	if (/\b(pending|ausstehend|offen)\b/iu.test(markdown)) {
		return 'pending';
	}

	return 'unknown';
}

function toDisplayTitle(slug: string): string {
	return slug
		.split('-')
		.filter(Boolean)
		.map(part => part[0].toLocaleUpperCase() + part.slice(1))
		.join(' ');
}

function artifactFormat(fileName: string): ArtifactFormat {
	const extension = fileName.split('.').at(-1)?.toLocaleLowerCase();
	if (extension === 'md') {
		return 'markdown';
	}
	if (extension === 'json') {
		return 'json';
	}
	if (extension === 'yaml' || extension === 'yml') {
		return 'yaml';
	}
	if (extension === 'csv') {
		return 'csv';
	}
	if (extension === 'xlsx' || extension === 'xls') {
		return 'binary';
	}
	return 'text';
}
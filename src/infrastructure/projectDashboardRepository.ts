import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

import * as vscode from 'vscode';
import { parse as parseYaml } from 'yaml';

import type {
	ArtifactModel,
	DiagnosticsModel,
	FeatureModel,
	GlossaryTermModel,
	LintFindingModel,
	LintReportModel,
	ProjectDashboardModel,
	WorktreeModel,
} from '../domain/models';
import { defaultGlossaryFiles, defaultLintReportFiles, normalizeProjectFilePath } from './projectFilePaths';

const execFileAsync = promisify(execFile);

export class ProjectDashboardRepository {
	public constructor(private readonly output: vscode.LogOutputChannel) {}

	public async scan(features: readonly FeatureModel[]): Promise<ProjectDashboardModel> {
		const workspaceFolder = vscode.workspace.workspaceFolders?.[0];
		if (workspaceFolder === undefined) {
			return createEmptyProject();
		}

		const configuration = vscode.workspace.getConfiguration('speckitBoard', workspaceFolder.uri);
		const constitution = await this.readConstitution(workspaceFolder.uri);
		const activeFeatureDirectory = await this.readActiveFeature(workspaceFolder.uri);
		const glossary = await this.readGlossary(
			workspaceFolder.uri,
			configuration.get<readonly string[]>('glossaryFiles', defaultGlossaryFiles),
		);
		const lintReport = await this.readLintReport(
			workspaceFolder.uri,
			configuration.get<readonly string[]>('lintReportFiles', defaultLintReportFiles),
		);
		const git = await this.readGitMetadata(workspaceFolder);
		const diagnostics = createDiagnostics(features, constitution, glossary.error, lintReport, git.worktrees);

		return {
			workspaceName: workspaceFolder.name,
			workspaceUri: workspaceFolder.uri.toString(),
			projectPath: workspaceFolder.uri.fsPath || workspaceFolder.uri.path,
			trusted: vscode.workspace.isTrusted,
			gitBranch: git.branch,
			isWorktree: git.worktrees.some(worktree => worktree.isCurrent),
			worktrees: git.worktrees,
			activeFeatureDirectory,
			constitution,
			glossarySource: glossary.source,
			glossaryTerms: glossary.terms,
			glossaryError: glossary.error,
			lintReport,
			diagnostics,
			refreshedAt: Date.now(),
		};
	}

	private async readConstitution(workspaceUri: vscode.Uri): Promise<ArtifactModel | undefined> {
		const relativePath = '.specify/memory/constitution.md';
		const uri = vscode.Uri.joinPath(workspaceUri, ...relativePath.split('/'));
		const content = await readUtf8File(uri);
		if (content === undefined) {
			return undefined;
		}
		const stat = await vscode.workspace.fs.stat(uri);
		return {
			kind: 'other',
			uri: uri.toString(),
			relativePath,
			exists: true,
			format: 'markdown',
			markdown: content,
			content,
			sections: [],
			title: 'Project Constitution',
			modifiedAt: stat.mtime,
		};
	}

	private async readActiveFeature(workspaceUri: vscode.Uri): Promise<string | undefined> {
		const uri = vscode.Uri.joinPath(workspaceUri, '.specify', 'feature.json');
		const content = await readUtf8File(uri);
		if (content === undefined) {
			return undefined;
		}
		try {
			const parsed = JSON.parse(content) as { feature_directory?: unknown };
			return typeof parsed.feature_directory === 'string' ? parsed.feature_directory : undefined;
		} catch (error) {
			this.output.warn(`Unable to parse active Spec Kit feature ${uri.toString()}.`, error);
			return undefined;
		}
	}

	private async readGlossary(
		workspaceUri: vscode.Uri,
		candidatePaths: readonly string[],
	): Promise<{ readonly source?: string; readonly terms: readonly GlossaryTermModel[]; readonly error?: string }> {
		for (const candidatePath of candidatePaths) {
			const relativePath = normalizeProjectFilePath(candidatePath);
			if (relativePath === undefined) {
				this.output.warn(`Ignored invalid glossary path "${candidatePath}".`);
				continue;
			}
			const uri = vscode.Uri.joinPath(workspaceUri, ...relativePath.split('/'));
			const content = await readUtf8File(uri);
			if (content === undefined) {
				continue;
			}
			try {
				const parsed: unknown = relativePath.toLocaleLowerCase().endsWith('.json')
					? JSON.parse(content)
					: parseYaml(content);
				return { source: relativePath, terms: parseGlossaryTerms(parsed) };
			} catch (error) {
				return { source: relativePath, terms: [], error: errorMessage(error) };
			}
		}
		return { terms: [] };
	}

	private async readLintReport(workspaceUri: vscode.Uri, candidatePaths: readonly string[]): Promise<LintReportModel> {
		for (const candidatePath of candidatePaths) {
			const relativePath = normalizeProjectFilePath(candidatePath);
			if (relativePath === undefined) {
				this.output.warn(`Ignored invalid lint report path "${candidatePath}".`);
				continue;
			}
			const uri = vscode.Uri.joinPath(workspaceUri, ...relativePath.split('/'));
			const content = await readUtf8File(uri);
			if (content === undefined) {
				continue;
			}
			try {
				const parsed = JSON.parse(content) as Record<string, unknown>;
				return {
					source: relativePath,
					scannedAt: stringValue(parsed.scanned_at),
					featureScope: stringValue(parsed.feature_scope),
					durationSeconds: numberValue(parsed.duration_seconds),
					findings: parseLintFindings(parsed.findings),
				};
			} catch (error) {
				return { source: relativePath, findings: [], error: errorMessage(error) };
			}
		}
		return { findings: [] };
	}

	private async readGitMetadata(workspaceFolder: vscode.WorkspaceFolder): Promise<{
		readonly branch?: string;
		readonly worktrees: readonly WorktreeModel[];
	}> {
		if (!vscode.workspace.isTrusted || workspaceFolder.uri.scheme !== 'file') {
			return { worktrees: [] };
		}

		try {
			const [{ stdout: branchOutput }, { stdout: worktreeOutput }] = await Promise.all([
				execFileAsync('git', ['branch', '--show-current'], { cwd: workspaceFolder.uri.fsPath, windowsHide: true }),
				execFileAsync('git', ['worktree', 'list', '--porcelain'], { cwd: workspaceFolder.uri.fsPath, windowsHide: true }),
			]);
			return {
				branch: branchOutput.trim() || undefined,
				worktrees: parseWorktrees(worktreeOutput, workspaceFolder.uri.fsPath),
			};
		} catch (error) {
			this.output.debug('Git metadata is unavailable.', error);
			return { worktrees: [] };
		}
	}
}

function createEmptyProject(): ProjectDashboardModel {
	return {
		workspaceName: 'No workspace',
		workspaceUri: '',
		projectPath: '',
		trusted: vscode.workspace.isTrusted,
		isWorktree: false,
		worktrees: [],
		glossaryTerms: [],
		lintReport: { findings: [] },
		diagnostics: { totalExpected: 0, totalPresent: 0, missingFiles: [], issues: ['No workspace folder is open.'], observations: [] },
		refreshedAt: Date.now(),
	};
}

async function readUtf8File(uri: vscode.Uri): Promise<string | undefined> {
	try {
		const stat = await vscode.workspace.fs.stat(uri);
		if (stat.size > 2_097_152) {
			return undefined;
		}
		return new TextDecoder('utf-8', { fatal: true }).decode(await vscode.workspace.fs.readFile(uri));
	} catch {
		return undefined;
	}
}

function parseGlossaryTerms(value: unknown): readonly GlossaryTermModel[] {
	const container = isRecord(value) && Array.isArray(value.terms) ? value.terms : value;
	if (!Array.isArray(container)) {
		throw new Error('Glossary must be an array or an object containing a terms array.');
	}
	return container.flatMap(entry => {
		if (!isRecord(entry)) {
			return [];
		}
		const surface = stringValue(entry.surface) ?? stringValue(entry.term) ?? stringValue(entry.name);
		const definition = stringValue(entry.definition) ?? stringValue(entry.description);
		if (surface === undefined || definition === undefined) {
			return [];
		}
		const rawStatus = stringValue(entry.status)?.toLocaleLowerCase();
		const status: GlossaryTermModel['status'] = rawStatus === 'active' || rawStatus === 'deprecated' ? rawStatus : 'draft';
		const confidence = Math.min(1, Math.max(0, numberValue(entry.confidence) ?? 1));
		return [{ surface, definition, status, confidence }];
	}).sort((left, right) => left.surface.localeCompare(right.surface));
}

function parseLintFindings(value: unknown): readonly LintFindingModel[] {
	if (!Array.isArray(value)) {
		return [];
	}
	return value.flatMap(entry => {
		if (!isRecord(entry)) {
			return [];
		}
		return [{
			category: stringValue(entry.category) ?? 'unknown',
			severity: stringValue(entry.severity) ?? 'unknown',
			message: stringValue(entry.message) ?? stringValue(entry.description) ?? 'No description',
			location: stringValue(entry.location) ?? stringValue(entry.path),
		}];
	});
}

function parseWorktrees(output: string, currentPath: string): readonly WorktreeModel[] {
	return output.trim().split(/\r?\n\r?\n/gu).flatMap(block => {
		const fields = new Map(block.split(/\r?\n/gu).map(line => {
			const separator = line.indexOf(' ');
			return separator === -1 ? [line, ''] : [line.slice(0, separator), line.slice(separator + 1)];
		}));
		const path = fields.get('worktree');
		if (path === undefined) {
			return [];
		}
		return [{
			path,
			branch: fields.get('branch')?.replace(/^refs\/heads\//u, '') || undefined,
			head: fields.get('HEAD') || undefined,
			isCurrent: normalizePath(path) === normalizePath(currentPath),
		}];
	});
}

function createDiagnostics(
	features: readonly FeatureModel[],
	constitution: ArtifactModel | undefined,
	glossaryError: string | undefined,
	lintReport: LintReportModel,
	worktrees: readonly WorktreeModel[],
): DiagnosticsModel {
	const coreKinds: readonly ArtifactModel['kind'][] = ['spec', 'plan', 'tasks'];
	const missingFiles = features.flatMap(feature => coreKinds
		.filter(kind => !feature.artifacts.some(artifact => artifact.kind === kind && artifact.exists))
		.map(kind => `${feature.id}/${kind}`));
	if (constitution === undefined) {
		missingFiles.push('.specify/memory/constitution.md');
	}
	const totalExpected = features.length * coreKinds.length + 1;
	const issues = [
		...(glossaryError === undefined ? [] : [`Glossary: ${glossaryError}`]),
		...(lintReport.error === undefined ? [] : [`Lint report: ${lintReport.error}`]),
		...(vscode.workspace.isTrusted ? [] : ['Workspace is not trusted; Git metadata is disabled.']),
	];
	const observations = [
		...(features.length === 0 ? ['No Spec Kit feature directories were discovered.'] : []),
		...(worktrees.length > 5 ? [`Multiple worktrees active: ${worktrees.length}`] : []),
		...(lintReport.source === undefined ? ['No lint report found.'] : []),
	];
	return { totalExpected, totalPresent: totalExpected - missingFiles.length, missingFiles, issues, observations };
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function stringValue(value: unknown): string | undefined {
	return typeof value === 'string' && value.trim() !== '' ? value : undefined;
}

function numberValue(value: unknown): number | undefined {
	return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function normalizePath(value: string): string {
	return value.replace(/\\/gu, '/').replace(/\/$/u, '').toLocaleLowerCase();
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
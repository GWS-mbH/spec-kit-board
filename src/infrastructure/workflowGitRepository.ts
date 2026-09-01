import { execFile } from 'node:child_process';
import { relative } from 'node:path';
import { promisify } from 'node:util';

import * as vscode from 'vscode';

import type { WorkflowStep } from '../domain/workflowModels';

const execFileAsync = promisify(execFile);

export class WorkflowGitRepository {
	public async getFeatureStatus(workspaceUri: vscode.Uri, featureUri: vscode.Uri): Promise<{ readonly branch?: string; readonly hasChanges: boolean }> {
		const workspacePath = requireLocalTrustedWorkspace(workspaceUri);
		const featurePath = featureRelativePath(workspacePath, featureUri);
		const [branch, status] = await Promise.all([
			runGit(workspacePath, ['branch', '--show-current']),
			runGit(workspacePath, ['status', '--porcelain', '--untracked-files=all', '--', featurePath]),
		]);
		return { branch: branch.trim() || undefined, hasChanges: status.trim() !== '' };
	}

	public async createAndPushBranch(workspaceUri: vscode.Uri, branchName: string): Promise<void> {
		const workspacePath = requireLocalTrustedWorkspace(workspaceUri);
		const normalizedBranch = branchName.trim();
		await runGit(workspacePath, ['check-ref-format', '--branch', normalizedBranch]);
		const currentBranch = (await runGit(workspacePath, ['branch', '--show-current'])).trim();
		if (currentBranch !== normalizedBranch) {
			const localBranches = await runGit(workspacePath, ['branch', '--list', normalizedBranch]);
			await runGit(workspacePath, localBranches.trim() === ''
				? ['switch', '-c', normalizedBranch]
				: ['switch', normalizedBranch]);
		}
		await runGit(workspacePath, ['push', '--set-upstream', 'origin', normalizedBranch]);
	}

	public async commitAndPushFeature(
		workspaceUri: vscode.Uri,
		featureUri: vscode.Uri,
		featureId: string,
		step: WorkflowStep,
		expectedBranch?: string,
	): Promise<string> {
		const workspacePath = requireLocalTrustedWorkspace(workspaceUri);
		const featurePath = featureRelativePath(workspacePath, featureUri);

		const branch = (await runGit(workspacePath, ['branch', '--show-current'])).trim();
		if (branch === '') {
			throw new Error('A local branch must be checked out before pushing.');
		}
		if (expectedBranch !== undefined && branch !== expectedBranch) {
			throw new Error(`The active branch is ${branch}; expected ${expectedBranch}.`);
		}
		await runGit(workspacePath, ['add', '--', featurePath]);
		const stagedFiles = (await runGit(workspacePath, ['diff', '--cached', '--name-only', '--', featurePath])).trim();
		if (stagedFiles === '') {
			throw new Error('The selected specification has no changes to push.');
		}
		await runGit(workspacePath, ['commit', '-m', `docs(spec): update ${featureId} after ${step}`, '--', featurePath]);
		await runGit(workspacePath, ['push', '--set-upstream', 'origin', branch]);
		return 'Specification changes were committed and pushed.';
	}
}

function featureRelativePath(workspacePath: string, featureUri: vscode.Uri): string {
	const featurePath = relative(workspacePath, featureUri.fsPath).replace(/\\/gu, '/');
	if (featurePath === '' || featurePath === '..' || featurePath.startsWith('../')) {
		throw new Error('The specification folder is outside the current workspace.');
	}
	return featurePath;
}

function requireLocalTrustedWorkspace(workspaceUri: vscode.Uri): string {
	if (!vscode.workspace.isTrusted) {
		throw new Error('Git actions are available only in a trusted workspace.');
	}
	if (workspaceUri.scheme !== 'file') {
		throw new Error('Git actions require a local workspace.');
	}
	return workspaceUri.fsPath;
}

async function runGit(cwd: string, args: readonly string[]): Promise<string> {
	try {
		const { stdout } = await execFileAsync('git', args, { cwd, windowsHide: true });
		return stdout;
	} catch (error) {
		const stderr = typeof error === 'object' && error !== null && 'stderr' in error && typeof error.stderr === 'string'
			? error.stderr.trim()
			: '';
		throw new Error(stderr || (error instanceof Error ? error.message : String(error)));
	}
}
import * as vscode from 'vscode';

import { getUiLanguage, localize } from '../localization';

const configurationFields = [
	{ key: 'organization', title: 'Azure DevOps organization', prompt: 'Enter the organization from dev.azure.com/{organization}.' },
	{ key: 'project', title: 'Azure DevOps project', prompt: 'Enter the Azure DevOps project name.' },
	{ key: 'team', title: 'Azure DevOps team', prompt: 'Enter the team whose Feature backlog should be loaded.' },
] as const;

export async function configureAzureDevOpsIfMissing(): Promise<boolean> {
	if (!vscode.workspace.getConfiguration('speckitBoard.azureDevOps').get<boolean>('enabled', false)) {
		return false;
	}
	const configuration = vscode.workspace.getConfiguration('speckitBoard.azureDevOps');
	const language = getUiLanguage();
	const pendingUpdates: { readonly key: string; readonly value: string }[] = [];
	for (const field of configurationFields) {
		if (configuration.get<string>(field.key, '').trim() !== '') {
			continue;
		}

		const value = await vscode.window.showInputBox({
			title: localize(language, field.title),
			prompt: localize(language, field.prompt),
			ignoreFocusOut: true,
			validateInput: input => input.trim() === '' ? localize(language, 'A value is required.') : undefined,
		});
		if (value === undefined) {
			return false;
		}
		pendingUpdates.push({ key: field.key, value: value.trim() });
	}
	await Promise.all(pendingUpdates.map(update => configuration.update(update.key, update.value, vscode.ConfigurationTarget.Global)));
	return true;
}
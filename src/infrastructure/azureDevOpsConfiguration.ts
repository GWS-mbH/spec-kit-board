import * as vscode from 'vscode';

const configurationFields = [
	{ key: 'organization', title: 'Azure-DevOps-Organisation', prompt: 'Organisation aus dev.azure.com/{organisation} eingeben.' },
	{ key: 'project', title: 'Azure-DevOps-Projekt', prompt: 'Name des Azure-DevOps-Projekts eingeben.' },
	{ key: 'team', title: 'Azure-DevOps-Team', prompt: 'Team eingeben, dessen Feature-Backlog geladen werden soll.' },
] as const;

export async function configureAzureDevOpsIfMissing(): Promise<boolean> {
	const configuration = vscode.workspace.getConfiguration('speckitBoard.azureDevOps');
	const pendingUpdates: { readonly key: string; readonly value: string }[] = [];
	for (const field of configurationFields) {
		if (configuration.get<string>(field.key, '').trim() !== '') {
			continue;
		}

		const value = await vscode.window.showInputBox({
			title: field.title,
			prompt: field.prompt,
			ignoreFocusOut: true,
			validateInput: input => input.trim() === '' ? 'Ein Wert ist erforderlich.' : undefined,
		});
		if (value === undefined) {
			return false;
		}
		pendingUpdates.push({ key: field.key, value: value.trim() });
	}
	await Promise.all(pendingUpdates.map(update => configuration.update(update.key, update.value, vscode.ConfigurationTarget.Global)));
	return true;
}
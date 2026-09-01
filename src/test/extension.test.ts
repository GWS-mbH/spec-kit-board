import * as assert from 'assert';

// You can import and use all API from the 'vscode' module
// as well as import your extension to test it
import * as vscode from 'vscode';

import { workflowAgents } from '../infrastructure/workflowRunner';

interface ExtensionTestApi {
	readonly refresh: () => Promise<void>;
	readonly getFeatureIds: () => readonly string[];
}

suite('Extension Test Suite', function () {
	this.timeout(10_000);

	test('contributes and activates the refresh command', async () => {
		await vscode.commands.executeCommand('speckitBoard.refresh');

		const commands = await vscode.commands.getCommands(false);
		for (const command of ['speckitBoard.refresh', 'speckitBoard.createFeature', 'speckitBoard.deleteFeature', 'speckitBoard.selectDefaultSpecRoot']) {
			assert.ok(commands.includes(command), `Expected command ${command} to be contributed.`);
		}
	});

	test('contributes the machine-scoped default Spec folder setting', () => {
		const extension = vscode.extensions.all.find(candidate => candidate.packageJSON.name === 'spec-kit-dashboard');
		assert.ok(extension, 'The Spec Kit Dashboard development extension was not found.');
		const properties = extension.packageJSON.contributes?.configuration?.properties as Record<string, { readonly scope?: string }> | undefined;
		assert.strictEqual(properties?.['speckitBoard.defaultSpecRoot']?.scope, 'machine');
	});

	test('discovers the repository Spec Kit features', async () => {
		const extension = vscode.extensions.all.find(candidate => candidate.packageJSON.name === 'spec-kit-dashboard');
		assert.ok(extension, 'The Spec Kit Dashboard development extension was not found.');

		const api = await extension.activate() as ExtensionTestApi;
		await api.refresh();
		const featureIds = api.getFeatureIds();
		for (const expectedId of ['170251', '170252', '170254', '175028']) {
			assert.ok(featureIds.includes(expectedId), `Expected feature ${expectedId} was not discovered.`);
		}
	});

	test('maps every workflow step to its mandatory custom agent', () => {
		assert.deepStrictEqual(workflowAgents, {
			specify: 'speckit-specify',
			clarify: 'speckit-clarify',
			plan: 'speckit-plan',
			tasks: 'speckit-tasks',
			implement: 'speckit-implement',
		});
	});

	test('contributes the workflow chat participant used for subagent tokens', () => {
		const extension = vscode.extensions.all.find(candidate => candidate.packageJSON.name === 'spec-kit-dashboard');
		assert.ok(extension, 'The Spec Kit Dashboard development extension was not found.');
		const participants = extension.packageJSON.contributes?.chatParticipants as readonly { readonly id: string; readonly name: string }[] | undefined;
		assert.ok(participants?.some(participant => participant.id === 'speckitBoard.workflow' && participant.name === 'speckitBoard'));
	});

});

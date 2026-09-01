import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
	values: new Map<string, unknown>(),
	showInputBox: vi.fn(),
	update: vi.fn(async (key: string, value: string) => {
		mocks.values.set(key, value);
	}),
}));

vi.mock('vscode', () => ({
	ConfigurationTarget: { Global: 1 },
	window: { showInputBox: mocks.showInputBox },
	workspace: {
		getConfiguration: vi.fn(() => ({
			get: (key: string, defaultValue: unknown) => mocks.values.get(key) ?? defaultValue,
			update: mocks.update,
		})),
	},
}));

import { configureAzureDevOpsIfMissing } from './azureDevOpsConfiguration';

describe('configureAzureDevOpsIfMissing', () => {
	beforeEach(() => {
		mocks.values.clear();
		vi.clearAllMocks();
	});

	it('does not prompt when all settings are configured', async () => {
		mocks.values.set('enabled', true);
		mocks.values.set('organization', 'Org');
		mocks.values.set('project', 'Project');
		mocks.values.set('team', 'Team');

		expect(await configureAzureDevOpsIfMissing()).toBe(true);
		expect(mocks.showInputBox).not.toHaveBeenCalled();
	});

	it('prompts for and persists missing settings', async () => {
		mocks.values.set('enabled', true);
		mocks.showInputBox.mockResolvedValueOnce(' Org ').mockResolvedValueOnce('Project').mockResolvedValueOnce('Team');

		expect(await configureAzureDevOpsIfMissing()).toBe(true);
		expect(mocks.update).toHaveBeenNthCalledWith(1, 'organization', 'Org', 1);
		expect(mocks.update).toHaveBeenNthCalledWith(2, 'project', 'Project', 1);
		expect(mocks.update).toHaveBeenNthCalledWith(3, 'team', 'Team', 1);
	});

	it('stops without persisting when the dialog is cancelled', async () => {
		mocks.values.set('enabled', true);
		mocks.showInputBox.mockResolvedValue(undefined);

		expect(await configureAzureDevOpsIfMissing()).toBe(false);
		expect(mocks.update).not.toHaveBeenCalled();
	});

	it('does not prompt or connect when Azure DevOps is disabled', async () => {
		mocks.values.set('enabled', false);

		expect(await configureAzureDevOpsIfMissing()).toBe(false);
		expect(mocks.showInputBox).not.toHaveBeenCalled();
		expect(mocks.update).not.toHaveBeenCalled();
	});
});
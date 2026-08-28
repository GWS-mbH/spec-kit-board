import { describe, expect, test } from 'vitest';

import { deriveStatus, type StatusEvidence } from './statusEngine';

const readyEvidence: StatusEvidence = {
	hasUsableSpec: true,
	hasPlan: true,
	hasTaskArtifact: true,
	hasActiveClarification: false,
	hasOpenRequirementsChecklist: false,
	planGatePassed: true,
	totalTasks: 5,
	doneTasks: 0,
	implementationOpen: 5,
	validationOpen: 0,
	activeBlockers: 0,
	testEvidenceRequired: true,
	testState: 'absent',
};

describe('deriveStatus', () => {
	test('marks a fully planned feature as ready', () => {
		expect(deriveStatus(readyEvidence).effective).toBe('ready');
	});

	test('does not regress active implementation because of an old draft signal', () => {
		const result = deriveStatus({
			...readyEvidence,
			hasUsableSpec: false,
			hasActiveClarification: true,
			doneTasks: 2,
			implementationOpen: 3,
		});

		expect(result.automatic).toBe('in-progress');
	});

	test('moves completed implementation with pending tests to validation', () => {
		const result = deriveStatus({
			...readyEvidence,
			doneTasks: 4,
			implementationOpen: 0,
			validationOpen: 1,
			testState: 'pending',
		});

		expect(result.automatic).toBe('validation');
	});

	test('marks completed tasks and required passing tests as done', () => {
		const result = deriveStatus({
			...readyEvidence,
			doneTasks: 5,
			implementationOpen: 0,
			testState: 'pass',
		});

		expect(result.automatic).toBe('done');
	});

	test('applies an override without hiding the automatic decision', () => {
		const result = deriveStatus({ ...readyEvidence, override: 'planning' });

		expect(result).toMatchObject({
			automatic: 'ready',
			effective: 'planning',
			overrideApplied: true,
		});
	});
});
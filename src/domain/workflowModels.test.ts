import { describe, expect, it } from 'vitest';

import { canNavigateWorkflowStep, clearWorkflowConversation, createClarifyChanges, isAutoWorkflowModelId, normalizeWorkflowModels, resetWorkflowStepState, suggestSpecBranchName, type WorkflowStep, type WorkflowWorkspaceState } from './workflowModels';

describe('canNavigateWorkflowStep', () => {
	it('blocks forward navigation until all mandatory predecessors are complete', () => {
		expect(canNavigateWorkflowStep('specify', 'plan', completed())).toBe(false);
		expect(canNavigateWorkflowStep('specify', 'plan', completed('specify'))).toBe(true);
		expect(canNavigateWorkflowStep('plan', 'implement', completed('specify', 'plan'))).toBe(false);
		expect(canNavigateWorkflowStep('plan', 'implement', completed('specify', 'plan', 'tasks'))).toBe(true);
	});

	it('allows backward navigation regardless of completion', () => {
		expect(canNavigateWorkflowStep('implement', 'plan', completed())).toBe(true);
		expect(canNavigateWorkflowStep('tasks', 'specify', completed())).toBe(true);
	});

	it('allows direct navigation to a step whose artifact already exists', () => {
		expect(canNavigateWorkflowStep('specify', 'plan', completed('plan'))).toBe(true);
		expect(canNavigateWorkflowStep('specify', 'tasks', completed('tasks'))).toBe(true);
	});

	it('keeps Clarify optional but requires Specify before entering it', () => {
		expect(canNavigateWorkflowStep('specify', 'clarify', completed())).toBe(false);
		expect(canNavigateWorkflowStep('specify', 'clarify', completed('specify'))).toBe(true);
		expect(canNavigateWorkflowStep('clarify', 'plan', completed('specify'))).toBe(true);
	});
});

describe('normalizeWorkflowModels', () => {
	it('labels Auto from its stable ID instead of its routed model name', () => {
		expect(normalizeWorkflowModels([
			{ id: 'copilot/auto', name: 'Claude Fable 5', family: 'claude-fable-5', vendor: 'copilot' },
		])).toEqual([
			{ id: 'copilot/auto', name: 'Auto', family: 'Automatische Auswahl', vendor: 'copilot' },
		]);
		expect(isAutoWorkflowModelId('copilot/auto')).toBe(true);
	});

	it('removes duplicate visible model entries and keeps Auto first', () => {
		expect(normalizeWorkflowModels([
			{ id: 'gpt-5-a', name: 'GPT-5', family: 'gpt-5', vendor: 'copilot' },
			{ id: 'gpt-5-b', name: 'GPT-5', family: 'gpt-5', vendor: 'other' },
			{ id: 'copilot/auto', name: 'Claude Fable 5', family: 'claude-fable-5', vendor: 'copilot' },
		]).map(model => model.id)).toEqual(['copilot/auto', 'gpt-5-a']);
	});
});

describe('resetWorkflowStepState', () => {
	it('clears only the selected step conversation and makes it current', () => {
		const state: WorkflowWorkspaceState = {
			selectedEffort: 'high',
			currentStep: 'plan',
			timeline: [
				{ id: 'spec-user', kind: 'user', text: 'Specify', createdAt: 1, step: 'specify' },
				{ id: 'spec-agent', kind: 'assistant', text: 'Done', createdAt: 2, step: 'specify' },
				{ id: 'plan-user', kind: 'user', text: 'Plan', createdAt: 3, step: 'plan' },
			],
			clarification: { question: 'Choose?', options: [] },
			running: false,
			error: 'Previous error',
		};

		const reset = resetWorkflowStepState(state, 'specify');

		expect(reset.currentStep).toBe('specify');
		expect(reset.timeline.map(entry => entry.id)).toEqual(['plan-user']);
		expect(reset.clarification).toBeUndefined();
		expect(reset.error).toBeUndefined();
	});
});

describe('clearWorkflowConversation', () => {
	it('clears feature-specific conversation state while preserving the selected model and workitem', () => {
		const state: WorkflowWorkspaceState = {
			workItem: { id: 170251, title: 'Feature', state: 'New', url: 'https://example.test/170251' },
			selectedModelId: 'copilot/auto',
			selectedEffort: 'medium',
			currentStep: 'clarify',
			timeline: [{ id: 'chat', kind: 'assistant', text: 'Old feature', createdAt: 1, step: 'clarify' }],
			clarification: { question: 'Choose?', options: ['A', 'B'] },
			running: false,
			error: 'Previous error',
		};

		const cleared = clearWorkflowConversation(state);

		expect(cleared.timeline).toEqual([]);
		expect(cleared.clarification).toBeUndefined();
		expect(cleared.error).toBeUndefined();
		expect(cleared.workItem).toBe(state.workItem);
		expect(cleared.selectedModelId).toBe('copilot/auto');
		expect(cleared.selectedEffort).toBe('medium');
	});
});

describe('suggestSpecBranchName', () => {
	it('creates a Git-safe branch name from the workitem ID and German title', () => {
		expect(suggestSpecBranchName({ id: 170257, title: 'Fremdbestände führen' })).toBe('170257-fremdbestaende-fuehren');
		expect(suggestSpecBranchName({ id: 42, title: 'Straße / Öl' })).toBe('42-strasse-oel');
	});
});

describe('createClarifyChanges', () => {
	it('groups replacements and separate additions for a readable presentation', () => {
		expect(createClarifyChanges('# Spec\nOld value\nStable', '# Spec\nNew value\nStable\nAdded')).toEqual([
			{ before: ['Old value'], after: ['New value'] },
			{ before: [], after: ['Added'] },
		]);
	});

	it('returns no change groups when Clarify made no changes', () => {
		expect(createClarifyChanges('unchanged', 'unchanged')).toEqual([]);
	});
});

function completed(...steps: readonly WorkflowStep[]): ReadonlySet<WorkflowStep> {
	return new Set(steps);
}
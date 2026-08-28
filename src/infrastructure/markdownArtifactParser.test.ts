import { describe, expect, test } from 'vitest';

import { parseMarkdownArtifact } from './markdownArtifactParser';

const taskDocument = `# Tasks: Nährstoffmanagement

**Feature**: \`170254-artikel-naehrstoffpflege\`

## Phase 1: Setup

- [X] T001 [Leicht] Workspace prüfen

## Phase 3: User Story 1 - Pflege

- [ ] T012 [US1] [Hoch] AL-Tests ausführen
`;

describe('parseMarkdownArtifact', () => {
	test('extracts title, metadata, tasks, tags, phases, and source locations', () => {
		const parsed = parseMarkdownArtifact(taskDocument, 'file:///specs/170254/tasks.md', 'tasks');

		expect(parsed.title).toBe('Nährstoffmanagement');
		expect(parsed.metadata.feature).toBe('170254-artikel-naehrstoffpflege');
		expect(parsed.sections).toEqual([
			expect.objectContaining({ title: 'Phase 1: Setup', depth: 2 }),
			expect.objectContaining({ title: 'Phase 3: User Story 1 - Pflege', depth: 2 }),
		]);
		expect(parsed.sections[0].location.startLine).toBe(4);
		expect(parsed.tasks).toHaveLength(2);
		expect(parsed.tasks[0]).toMatchObject({
			id: 'T001',
			checked: true,
			phase: 'Phase 1: Setup',
			kind: 'setup',
		});
		expect(parsed.tasks[1]).toMatchObject({
			id: 'T012',
			checked: false,
			phase: 'Phase 3: User Story 1 - Pflege',
			story: 'US1',
			kind: 'validation',
			location: {
				uri: 'file:///specs/170254/tasks.md',
				startLine: 10,
				startCharacter: 0,
			},
		});
		expect(parsed.tasks[1].tags).toEqual(['US1', 'Hoch']);
	});

	test('does not interpret checklist items in non-task artifacts as tasks', () => {
		const parsed = parseMarkdownArtifact('- [ ] Requirement is clear', 'file:///checklist.md', 'checklist');

		expect(parsed.tasks).toEqual([]);
	});

	test('extracts explicit lane, agent metadata, and subtask progress', () => {
		const parsed = parseMarkdownArtifact(`## Phase 4: Implementation

- [ ] T020 [US2] [Lane: For Review] [Profile: Hoch] [Agent: Review Agent] [Role: Reviewer] [Model: GPT-5] Validate workflow
  - [X] Prepare fixtures
  - [ ] Run acceptance test
`, 'file:///tasks.md', 'tasks');

		expect(parsed.tasks[0]).toMatchObject({
			id: 'T020',
			lane: 'for-review',
			laneSource: 'explicit',
			agent: 'Review Agent',
			agentProfile: 'Hoch',
			role: 'Reviewer',
			model: 'GPT-5',
			subtasksDone: 1,
			subtasksTotal: 2,
		});
	});
});
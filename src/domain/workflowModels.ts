export const workflowSteps = ['specify', 'clarify', 'plan', 'tasks', 'implement'] as const;

export type WorkflowStep = typeof workflowSteps[number];

export const workflowEfforts = ['default', 'low', 'medium', 'high'] as const;

export type WorkflowEffort = typeof workflowEfforts[number];

export function isWorkflowEffort(value: string): value is WorkflowEffort {
	return workflowEfforts.some(effort => effort === value);
}

const requiredWorkflowPredecessors: Readonly<Record<WorkflowStep, readonly WorkflowStep[]>> = {
	specify: [],
	clarify: ['specify'],
	plan: ['specify'],
	tasks: ['specify', 'plan'],
	implement: ['specify', 'plan', 'tasks'],
};

export function canNavigateWorkflowStep(current: WorkflowStep, target: WorkflowStep, completed: ReadonlySet<WorkflowStep>): boolean {
	if (completed.has(target)) {
		return true;
	}
	if (workflowSteps.indexOf(target) <= workflowSteps.indexOf(current)) {
		return true;
	}
	return requiredWorkflowPredecessors[target].every(step => completed.has(step));
}

export interface AzureDevOpsWorkItem {
	readonly id: number;
	readonly title: string;
	readonly state: string;
	readonly assignedTo?: string;
	readonly changedAt?: string;
	readonly description?: string;
	readonly acceptanceCriteria?: string;
	readonly url: string;
}

export interface WorkflowModelOption {
	readonly id: string;
	readonly name: string;
	readonly family: string;
	readonly vendor: string;
}

export function normalizeWorkflowModels(models: readonly WorkflowModelOption[]): readonly WorkflowModelOption[] {
	const unique = new Map<string, WorkflowModelOption>();
	for (const model of models) {
		const normalized = isAutoWorkflowModelId(model.id)
			? { ...model, name: 'Auto', family: 'Automatische Auswahl' }
			: model;
		const displayKey = `${normalized.name.trim()}\u0000${normalized.family.trim()}`.toLocaleLowerCase();
		if (!unique.has(displayKey)) {
			unique.set(displayKey, normalized);
		}
	}
	return [...unique.values()].sort((left, right) => {
		if (isAutoWorkflowModelId(left.id) !== isAutoWorkflowModelId(right.id)) {
			return isAutoWorkflowModelId(left.id) ? -1 : 1;
		}
		return left.name.localeCompare(right.name) || left.family.localeCompare(right.family);
	});
}

export function isAutoWorkflowModelId(id: string): boolean {
	const normalized = id.trim().toLocaleLowerCase();
	return normalized === 'auto' || normalized.endsWith('/auto');
}

export interface WorkflowTimelineEntry {
	readonly id: string;
	readonly kind: 'user' | 'assistant' | 'status' | 'error';
	readonly text: string;
	readonly createdAt: number;
	readonly step: WorkflowStep;
}

export interface WorkflowClarification {
	readonly question: string;
	readonly options: readonly string[];
}

export interface ClarifyChange {
	readonly before: readonly string[];
	readonly after: readonly string[];
}

export interface WorkflowWorkspaceState {
	readonly workItem?: AzureDevOpsWorkItem;
	readonly branchName?: string;
	readonly branchReady?: boolean;
	readonly currentBranch?: string;
	readonly hasPushableChanges?: boolean;
	readonly selectedModelId?: string;
	readonly selectedEffort: WorkflowEffort;
	readonly currentStep: WorkflowStep;
	readonly timeline: readonly WorkflowTimelineEntry[];
	readonly clarification?: WorkflowClarification;
	readonly clarifyChanges?: readonly ClarifyChange[];
	readonly pushingStep?: WorkflowStep;
	readonly pushedSteps?: readonly WorkflowStep[];
	readonly running: boolean;
	readonly runningSince?: number;
	readonly error?: string;
}

export const initialWorkflowWorkspaceState: WorkflowWorkspaceState = {
	selectedEffort: 'default',
	currentStep: 'specify',
	timeline: [],
	running: false,
};

export function clearWorkflowConversation(state: WorkflowWorkspaceState): WorkflowWorkspaceState {
	return {
		...state,
		timeline: [],
		clarification: undefined,
		clarifyChanges: undefined,
		error: undefined,
	};
}

export function resetWorkflowStepState(state: WorkflowWorkspaceState, step: WorkflowStep): WorkflowWorkspaceState {
	return {
		...state,
		currentStep: step,
		timeline: state.timeline.filter(entry => entry.step !== step),
		clarification: undefined,
		clarifyChanges: step === 'clarify' ? undefined : state.clarifyChanges,
		pushedSteps: state.pushedSteps?.filter(candidate => candidate !== step),
		error: undefined,
	};
}

export function suggestSpecBranchName(workItem: Pick<AzureDevOpsWorkItem, 'id' | 'title'>): string {
	const slug = workItem.title
		.toLocaleLowerCase()
		.replace(/ä/gu, 'ae')
		.replace(/ö/gu, 'oe')
		.replace(/ü/gu, 'ue')
		.replace(/ß/gu, 'ss')
		.normalize('NFKD')
		.replace(/[\u0300-\u036f]/gu, '')
		.replace(/[^a-z0-9]+/gu, '-')
		.replace(/^-+|-+$/gu, '')
		.slice(0, 60)
		.replace(/-+$/gu, '');
	return `${workItem.id}-${slug || 'feature'}`;
}

export function createClarifyChanges(before: string, after: string): readonly ClarifyChange[] {
	if (before === after) {
		return [];
	}
	const beforeLines = before.replace(/\r\n/gu, '\n').split('\n');
	const afterLines = after.replace(/\r\n/gu, '\n').split('\n');
	const lengths = Array.from({ length: beforeLines.length + 1 }, () => new Uint32Array(afterLines.length + 1));
	for (let beforeIndex = beforeLines.length - 1; beforeIndex >= 0; beforeIndex--) {
		for (let afterIndex = afterLines.length - 1; afterIndex >= 0; afterIndex--) {
			lengths[beforeIndex][afterIndex] = beforeLines[beforeIndex] === afterLines[afterIndex]
				? lengths[beforeIndex + 1][afterIndex + 1] + 1
				: Math.max(lengths[beforeIndex + 1][afterIndex], lengths[beforeIndex][afterIndex + 1]);
		}
	}
	const changes: ClarifyChange[] = [];
	let removed: string[] = [];
	let added: string[] = [];
	const flush = (): void => {
		if (removed.length > 0 || added.length > 0) {
			changes.push({ before: removed, after: added });
			removed = [];
			added = [];
		}
	};
	let beforeIndex = 0;
	let afterIndex = 0;
	while (beforeIndex < beforeLines.length || afterIndex < afterLines.length) {
		if (beforeIndex < beforeLines.length && afterIndex < afterLines.length && beforeLines[beforeIndex] === afterLines[afterIndex]) {
			flush();
			beforeIndex++;
			afterIndex++;
		} else if (afterIndex < afterLines.length && (beforeIndex === beforeLines.length || lengths[beforeIndex][afterIndex + 1] > lengths[beforeIndex + 1][afterIndex])) {
			added.push(afterLines[afterIndex++]);
		} else {
			removed.push(beforeLines[beforeIndex++]);
		}
	}
	flush();
	return changes;
}
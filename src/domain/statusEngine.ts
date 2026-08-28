import type { FeatureStatus, StatusDecision, TestState } from './models';

export interface StatusEvidence {
	readonly hasUsableSpec: boolean;
	readonly hasPlan: boolean;
	readonly hasTaskArtifact: boolean;
	readonly hasActiveClarification: boolean;
	readonly hasOpenRequirementsChecklist: boolean;
	readonly planGatePassed?: boolean;
	readonly totalTasks: number;
	readonly doneTasks: number;
	readonly implementationOpen: number;
	readonly validationOpen: number;
	readonly activeBlockers: number;
	readonly testEvidenceRequired: boolean;
	readonly testState: TestState;
	readonly override?: FeatureStatus;
}

interface AutomaticDecision {
	readonly status: FeatureStatus;
	readonly confidence: StatusDecision['confidence'];
	readonly reasons: readonly string[];
}

export function deriveStatus(evidence: StatusEvidence): StatusDecision {
	const automatic = deriveAutomaticStatus(evidence);

	return {
		automatic: automatic.status,
		effective: evidence.override ?? automatic.status,
		confidence: automatic.confidence,
		reasons: automatic.reasons,
		overrideApplied: evidence.override !== undefined,
	};
}

function deriveAutomaticStatus(evidence: StatusEvidence): AutomaticDecision {
	const hasImplementationEvidence = evidence.doneTasks > 0;

	if (!hasImplementationEvidence && !evidence.hasUsableSpec) {
		return decision('spec-open', 'high', 'No usable spec.md was found.');
	}

	if (!hasImplementationEvidence && (evidence.hasActiveClarification || evidence.hasOpenRequirementsChecklist)) {
		return decision('spec-open', 'high', 'Specification clarification or requirements work is still open.');
	}

	if (!hasImplementationEvidence && (!evidence.hasPlan || !evidence.hasTaskArtifact || evidence.planGatePassed === false)) {
		return decision('planning', 'high', 'Planning artifacts or an explicit planning gate are incomplete.');
	}

	if (evidence.totalTasks === 0) {
		return decision('planning', 'medium', 'No actionable tasks were found.');
	}

	if (evidence.doneTasks === 0) {
		return decision('ready', 'high', 'Planning is complete and implementation has not started.');
	}

	if (evidence.implementationOpen > 0) {
		return decision('in-progress', 'high', 'Implementation has started and implementation tasks remain open.');
	}

	const categorizedOpen = evidence.implementationOpen + evidence.validationOpen;
	const uncategorizedOpen = Math.max(0, evidence.totalTasks - evidence.doneTasks - categorizedOpen);
	if (uncategorizedOpen > 0) {
		return decision('in-progress', 'medium', 'Open tasks remain but could not be classified reliably.');
	}

	if (
		evidence.validationOpen > 0
		|| evidence.activeBlockers > 0
		|| (evidence.testEvidenceRequired && evidence.testState !== 'pass')
	) {
		return decision('validation', 'high', 'Implementation is complete but validation, review, or blockers remain.');
	}

	return decision('done', 'high', 'All tasks and required validation evidence are complete.');
}

function decision(
	status: FeatureStatus,
	confidence: AutomaticDecision['confidence'],
	reason: string,
): AutomaticDecision {
	return { status, confidence, reasons: [reason] };
}
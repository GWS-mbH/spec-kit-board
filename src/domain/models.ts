export const featureStatuses = [
	'spec-open',
	'planning',
	'ready',
	'in-progress',
	'validation',
	'done',
] as const;

export type FeatureStatus = typeof featureStatuses[number];

export type Confidence = 'low' | 'medium' | 'high';

export interface SourceLocation {
	readonly uri: string;
	readonly startLine: number;
	readonly startCharacter: number;
	readonly endLine: number;
	readonly endCharacter: number;
}

export type TaskKind = 'setup' | 'implementation' | 'validation' | 'release' | 'unknown';

export type TaskLane = 'planned' | 'doing' | 'for-review' | 'approved' | 'done';

export interface TaskModel {
	readonly id: string;
	readonly text: string;
	readonly checked: boolean;
	readonly location: SourceLocation;
	readonly phase?: string;
	readonly story?: string;
	readonly tags: readonly string[];
	readonly kind: TaskKind;
	readonly lane?: TaskLane;
	readonly laneSource: 'explicit' | 'derived';
	readonly agent?: string;
	readonly agentProfile?: string;
	readonly role?: string;
	readonly model?: string;
	readonly subtasksDone: number;
	readonly subtasksTotal: number;
}

export interface ArtifactSectionModel {
	readonly id: string;
	readonly title: string;
	readonly depth: number;
	readonly location: SourceLocation;
}

export type ArtifactKind =
	| 'spec'
	| 'plan'
	| 'tasks'
	| 'research'
	| 'dataModel'
	| 'quickstart'
	| 'testResults'
	| 'checklist'
	| 'contract'
	| 'other';

export type ArtifactFormat = 'markdown' | 'json' | 'yaml' | 'csv' | 'text' | 'binary';

export interface ArtifactModel {
	readonly kind: ArtifactKind;
	readonly uri: string;
	readonly relativePath: string;
	readonly exists: boolean;
	readonly markdown?: string;
	readonly content?: string;
	readonly format: ArtifactFormat;
	readonly sections: readonly ArtifactSectionModel[];
	readonly title?: string;
	readonly location?: SourceLocation;
	readonly modifiedAt?: number;
}

export type TestState = 'pass' | 'fail' | 'blocked' | 'pending' | 'unknown' | 'absent';

export interface BlockerModel {
	readonly id: string;
	readonly message: string;
	readonly active: boolean;
	readonly sourceKind: ArtifactKind;
	readonly location?: SourceLocation;
}

export interface ProgressModel {
	readonly total: number;
	readonly done: number;
	readonly open: number;
	readonly implementationOpen: number;
	readonly validationOpen: number;
	readonly percent?: number;
}

export interface StatusDecision {
	readonly automatic: FeatureStatus;
	readonly effective: FeatureStatus;
	readonly confidence: Confidence;
	readonly reasons: readonly string[];
	readonly overrideApplied: boolean;
}

export interface FeatureModel {
	readonly key: string;
	readonly id: string;
	readonly slug: string;
	readonly title: string;
	readonly rootUri: string;
	readonly workspaceFolderUri: string;
	readonly artifacts: readonly ArtifactModel[];
	readonly tasks: readonly TaskModel[];
	readonly blockers: readonly BlockerModel[];
	readonly progress: ProgressModel;
	readonly statusDecision: StatusDecision;
	readonly lastUpdated: number;
}

export interface WorkflowModel {
	readonly specify: 'complete' | 'in-progress' | 'pending';
	readonly plan: 'complete' | 'in-progress' | 'pending';
	readonly tasks: 'complete' | 'in-progress' | 'pending';
	readonly implement: 'complete' | 'in-progress' | 'pending';
}

export interface GlossaryTermModel {
	readonly surface: string;
	readonly definition: string;
	readonly status: 'active' | 'draft' | 'deprecated';
	readonly confidence: number;
}

export interface LintFindingModel {
	readonly category: string;
	readonly severity: string;
	readonly message: string;
	readonly location?: string;
}

export interface LintReportModel {
	readonly source?: string;
	readonly scannedAt?: string;
	readonly featureScope?: string;
	readonly durationSeconds?: number;
	readonly findings: readonly LintFindingModel[];
	readonly error?: string;
}

export interface WorktreeModel {
	readonly path: string;
	readonly branch?: string;
	readonly head?: string;
	readonly isCurrent: boolean;
}

export interface DiagnosticsModel {
	readonly totalExpected: number;
	readonly totalPresent: number;
	readonly missingFiles: readonly string[];
	readonly issues: readonly string[];
	readonly observations: readonly string[];
}

export interface ProjectDashboardModel {
	readonly workspaceName: string;
	readonly workspaceUri: string;
	readonly projectPath: string;
	readonly trusted: boolean;
	readonly gitBranch?: string;
	readonly isWorktree: boolean;
	readonly worktrees: readonly WorktreeModel[];
	readonly activeFeatureDirectory?: string;
	readonly constitution?: ArtifactModel;
	readonly glossarySource?: string;
	readonly glossaryTerms: readonly GlossaryTermModel[];
	readonly glossaryError?: string;
	readonly lintReport: LintReportModel;
	readonly diagnostics: DiagnosticsModel;
	readonly refreshedAt: number;
}

export interface DashboardModel {
	readonly features: readonly FeatureModel[];
	readonly project: ProjectDashboardModel;
}
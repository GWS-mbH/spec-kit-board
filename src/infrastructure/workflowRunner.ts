import { randomUUID } from 'node:crypto';

import * as vscode from 'vscode';

import { isAutoWorkflowModelId, type AzureDevOpsWorkItem, type WorkflowClarification, type WorkflowEffort, type WorkflowStep } from '../domain/workflowModels';

export interface WorkflowRunRequest {
	readonly modelId: string;
	readonly effort: WorkflowEffort;
	readonly step: WorkflowStep;
	readonly workItem: AzureDevOpsWorkItem;
	readonly instruction: string;
	readonly featureDirectory?: string;
}

export interface WorkflowRunResult {
	readonly text: string;
	readonly clarification?: WorkflowClarification;
}

export const workflowSkills: Readonly<Record<WorkflowStep, string>> = {
	specify: 'speckit-specify',
	clarify: 'speckit-clarify',
	plan: 'speckit-plan',
	tasks: 'speckit-tasks',
	implement: 'speckit-implement',
};

const clarificationPattern = /<SPECKIT_CLARIFICATION>\s*(\{[\s\S]*?\})\s*<\/SPECKIT_CLARIFICATION>/u;
const participantId = 'speckitBoard.workflow';
const participantName = 'speckitBoard';

interface PendingWorkflowRun {
	readonly request: WorkflowRunRequest;
	readonly model: vscode.LanguageModelChat;
	readonly cancellationToken: vscode.CancellationToken;
	readonly resolve: (result: WorkflowRunResult) => void;
	readonly reject: (error: unknown) => void;
	readonly cancelSubscription: vscode.Disposable;
	readonly startupTimeout: ReturnType<typeof setTimeout>;
}

export class WorkflowRunner implements vscode.Disposable {
	private readonly pendingRuns = new Map<string, PendingWorkflowRun>();
	private readonly participant = vscode.chat.createChatParticipant(participantId, (request, _context, response, token) => this.handleChatRequest(request, response, token));

	public dispose(): void {
		this.participant.dispose();
		for (const pending of this.pendingRuns.values()) {
			pending.reject(new vscode.CancellationError());
			pending.cancelSubscription.dispose();
			clearTimeout(pending.startupTimeout);
		}
		this.pendingRuns.clear();
	}

	public async run(request: WorkflowRunRequest, token: vscode.CancellationToken): Promise<WorkflowRunResult> {
		const subagentTool = vscode.lm.tools.find(tool => tool.name === 'runSubagent');
		if (subagentTool === undefined) {
			throw new Error('The Copilot runSubagent tool is unavailable. GitHub Copilot Chat must be installed and enabled.');
		}

		const models = await vscode.lm.selectChatModels({ id: request.modelId });
		const model = models[0];
		if (model === undefined) {
			throw new Error('The selected AI model is no longer available. Select another model.');
		}

		const runId = randomUUID();
		const result = new Promise<WorkflowRunResult>((resolve, reject) => {
			const cancelSubscription = token.onCancellationRequested(() => {
				const pending = this.pendingRuns.get(runId);
				if (pending !== undefined) {
					this.finishPendingRun(runId, pending);
					reject(new vscode.CancellationError());
				}
			});
			const startupTimeout = setTimeout(() => {
				const pending = this.pendingRuns.get(runId);
				if (pending !== undefined) {
					this.finishPendingRun(runId, pending);
					reject(new Error('Spec Kit Chat could not be started. Check GitHub Copilot Chat and try again.'));
				}
			}, 30_000);
			this.pendingRuns.set(runId, { request, model, cancellationToken: token, resolve, reject, cancelSubscription, startupTimeout });
		});

		void vscode.commands.executeCommand('workbench.action.chat.newChat')
			.then(() => vscode.commands.executeCommand('workbench.action.chat.open', {
				mode: 'agent',
				query: '/autoApprove',
				isPartialQuery: false,
			}))
			.then(() => vscode.commands.executeCommand('workbench.action.chat.open', {
				mode: 'agent',
				query: `@${participantName} /run ${runId}`,
				isPartialQuery: false,
			}))
			.then(undefined, error => {
			const pending = this.pendingRuns.get(runId);
			if (pending !== undefined) {
				this.finishPendingRun(runId, pending);
				pending.reject(error);
			}
			});
		return result;
	}

	private async handleChatRequest(request: vscode.ChatRequest, response: vscode.ChatResponseStream, token: vscode.CancellationToken): Promise<vscode.ChatResult> {
		const runId = request.prompt.trim();
		const pending = request.command === 'run' ? this.pendingRuns.get(runId) : undefined;
		if (pending === undefined) {
			return { errorDetails: { message: 'This Spec Kit Dashboard run is no longer active. Start the step again from the dashboard.' } };
		}
		clearTimeout(pending.startupTimeout);
		const linkedCancellation = new vscode.CancellationTokenSource();
		const subscriptions = [
			token.onCancellationRequested(() => linkedCancellation.cancel()),
			pending.cancellationToken.onCancellationRequested(() => linkedCancellation.cancel()),
		];
		const skillName = workflowSkills[pending.request.step];
		response.progress(`Starting ${skillName} ...`);
		try {
			const enforcedModel = isAutoWorkflowModelId(pending.request.modelId)
				? {}
				: { model: `${pending.model.name} (${pending.model.vendor})` };
			const enforcedEffort = pending.request.effort === 'default'
				? {}
				: { reasoningEffort: pending.request.effort };
			const toolResult = await vscode.lm.invokeTool('runSubagent', {
				toolInvocationToken: request.toolInvocationToken,
				input: {
					prompt: createSkillPrompt(pending.request, skillName),
					description: `${workflowStepLabel(pending.request.step)} for #${pending.request.workItem.id}`,
					...enforcedModel,
					...enforcedEffort,
				},
			}, linkedCancellation.token);
			const text = toolResult.content
				.filter((part): part is vscode.LanguageModelTextPart => part instanceof vscode.LanguageModelTextPart)
				.map(part => part.value)
				.join('\n')
				.trim();
			const workflowResult = parseAgentResult(text, skillName);
			response.markdown(workflowResult.text || `${skillName} is waiting for an answer in Spec Kit Dashboard.`);
			pending.resolve(workflowResult);
			return { metadata: { runId, step: pending.request.step } };
		} catch (error) {
			pending.reject(error);
			return { errorDetails: { message: errorMessage(error) } };
		} finally {
			for (const subscription of subscriptions) {
				subscription.dispose();
			}
			linkedCancellation.dispose();
			this.finishPendingRun(runId, pending);
		}
	}

	private finishPendingRun(runId: string, pending: PendingWorkflowRun): void {
		this.pendingRuns.delete(runId);
		pending.cancelSubscription.dispose();
		clearTimeout(pending.startupTimeout);
	}
}

function createSkillPrompt(request: WorkflowRunRequest, skillName: string): string {
	return `Load and follow the workspace agent skill \`${skillName}\` from its SKILL.md file to complete the Spec Kit ${workflowStepLabel(request.step)} step.
Execute the skill's complete workflow, including every registered pre-execution and post-execution hook. Do not substitute a custom agent or recreate the workflow from general knowledge.

The session is displayed exclusively in Spec Kit Dashboard. Do not use an interactive question UI. If a blocking product decision is required, end your response with exactly this marker:
<SPECKIT_CLARIFICATION>{"question":"A specific question","options":["Option A","Option B"]}</SPECKIT_CLARIFICATION>
Leave options empty when no meaningful fixed answers exist. Ask no more than one blocking question per run.

WORK ITEM
ID: ${request.workItem.id}
Title: ${request.workItem.title}
Status: ${request.workItem.state}
Description: ${plainText(request.workItem.description ?? 'Not provided')}
Acceptance criteria: ${plainText(request.workItem.acceptanceCriteria ?? 'Not provided')}
Current feature directory: ${request.featureDirectory ?? 'Not created yet'}

WORKSPACE INSTRUCTION
${request.instruction.trim() || `Run ${workflowStepLabel(request.step)} for this work item.`}`;
}

function parseAgentResult(text: string, skillName: string): WorkflowRunResult {
	const match = clarificationPattern.exec(text);
	if (match === null) {
		return { text: text || `${skillName} completed without text output.` };
	}
	let value: unknown;
	try {
		value = JSON.parse(match[1]);
	} catch {
		throw new Error(`${skillName} returned an invalid structured question.`);
	}
	if (!isRecord(value) || typeof value.question !== 'string' || value.question.trim() === '') {
		throw new Error(`${skillName} returned a question without valid text.`);
	}
	const options = Array.isArray(value.options)
		? value.options.filter((option): option is string => typeof option === 'string').slice(0, 6)
		: [];
	return {
		text: text.replace(clarificationPattern, '').trim(),
		clarification: { question: value.question.trim(), options },
	};
}

function plainText(value: string): string {
	return value.replace(/<[^>]*>/gu, ' ').replace(/&nbsp;/giu, ' ').replace(/&amp;/giu, '&').replace(/\s+/gu, ' ').trim();
}

function workflowStepLabel(step: WorkflowStep): string {
	return ({ specify: 'Specify', clarify: 'Clarify', plan: 'Plan', tasks: 'Tasks', implement: 'Implement' })[step];
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
	return typeof value === 'object' && value !== null;
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
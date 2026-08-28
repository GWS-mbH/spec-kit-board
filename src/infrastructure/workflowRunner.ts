import { randomUUID } from 'node:crypto';

import * as vscode from 'vscode';

import { isAutoWorkflowModelId, type AzureDevOpsWorkItem, type WorkflowClarification, type WorkflowStep } from '../domain/workflowModels';

export interface WorkflowRunRequest {
	readonly modelId: string;
	readonly step: WorkflowStep;
	readonly workItem: AzureDevOpsWorkItem;
	readonly instruction: string;
	readonly featureDirectory?: string;
}

export interface WorkflowRunResult {
	readonly text: string;
	readonly clarification?: WorkflowClarification;
}

export const workflowAgents: Readonly<Record<WorkflowStep, string>> = {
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
			throw new Error('Das Copilot-Werkzeug runSubagent ist nicht verfügbar. GitHub Copilot Chat muss installiert und aktiviert sein.');
		}

		const models = await vscode.lm.selectChatModels({ id: request.modelId });
		const model = models[0];
		if (model === undefined) {
			throw new Error('Das ausgewählte KI-Modell ist nicht mehr verfügbar. Bitte ein anderes Modell auswählen.');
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
					reject(new Error('Der Spec Kit Chat konnte nicht gestartet werden. Bitte GitHub Copilot Chat prüfen und erneut versuchen.'));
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
			return { errorDetails: { message: 'Dieser Spec Kit Board-Lauf ist nicht mehr aktiv. Bitte den Schritt erneut im Dashboard starten.' } };
		}
		clearTimeout(pending.startupTimeout);
		const linkedCancellation = new vscode.CancellationTokenSource();
		const subscriptions = [
			token.onCancellationRequested(() => linkedCancellation.cancel()),
			pending.cancellationToken.onCancellationRequested(() => linkedCancellation.cancel()),
		];
		const agentName = workflowAgents[pending.request.step];
		response.progress(`Starte ${agentName} ...`);
		try {
			const enforcedModel = isAutoWorkflowModelId(pending.request.modelId)
				? {}
				: { model: `${pending.model.name} (${pending.model.vendor})` };
			const toolResult = await vscode.lm.invokeTool('runSubagent', {
				toolInvocationToken: request.toolInvocationToken,
				input: {
					prompt: createAgentPrompt(pending.request),
					description: `${workflowStepLabel(pending.request.step)} für #${pending.request.workItem.id}`,
					agentName,
					...enforcedModel,
				},
			}, linkedCancellation.token);
			const text = toolResult.content
				.filter((part): part is vscode.LanguageModelTextPart => part instanceof vscode.LanguageModelTextPart)
				.map(part => part.value)
				.join('\n')
				.trim();
			const workflowResult = parseAgentResult(text, agentName);
			response.markdown(workflowResult.text || `${agentName} wartet auf eine Rückfrage in Spec Kit Board.`);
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

function createAgentPrompt(request: WorkflowRunRequest): string {
	return `Führe den Spec Kit Schritt ${workflowStepLabel(request.step)} vollständig aus.

Die Sitzung wird ausschließlich in Spec Kit Board dargestellt. Verwende keine interaktive Rückfrage-Oberfläche. Wenn eine blockierende fachliche Entscheidung benötigt wird, beende deine Antwort stattdessen exakt mit diesem Marker:
<SPECKIT_CLARIFICATION>{"question":"Eine konkrete Frage","options":["Option A","Option B"]}</SPECKIT_CLARIFICATION>
Lasse options leer, wenn keine sinnvollen festen Antworten existieren. Stelle höchstens eine blockierende Frage pro Ausführung.

AZURE-DEVOPS-WORKITEM
ID: ${request.workItem.id}
Titel: ${request.workItem.title}
Status: ${request.workItem.state}
Beschreibung: ${plainText(request.workItem.description ?? 'Nicht angegeben')}
Akzeptanzkriterien: ${plainText(request.workItem.acceptanceCriteria ?? 'Nicht angegeben')}
Aktuelles Feature-Verzeichnis: ${request.featureDirectory ?? 'Noch nicht angelegt'}

ANWEISUNG AUS DEM ARBEITSBEREICH
${request.instruction.trim() || `Führe ${workflowStepLabel(request.step)} für dieses Workitem aus.`}`;
}

function parseAgentResult(text: string, agentName: string): WorkflowRunResult {
	const match = clarificationPattern.exec(text);
	if (match === null) {
		return { text: text || `${agentName} wurde ohne Textausgabe beendet.` };
	}
	let value: unknown;
	try {
		value = JSON.parse(match[1]);
	} catch {
		throw new Error(`${agentName} hat eine ungültige strukturierte Rückfrage zurückgegeben.`);
	}
	if (!isRecord(value) || typeof value.question !== 'string' || value.question.trim() === '') {
		throw new Error(`${agentName} hat eine Rückfrage ohne gültigen Fragetext zurückgegeben.`);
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
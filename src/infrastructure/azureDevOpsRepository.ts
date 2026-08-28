import * as vscode from 'vscode';

import type { AzureDevOpsWorkItem } from '../domain/workflowModels';

interface BacklogWorkItemReference {
	readonly target?: {
		readonly id?: number;
	};
}

interface WorkItemPayload {
	readonly id: number;
	readonly fields?: Readonly<Record<string, unknown>>;
}

const azureDevOpsScope = '499b84ac-1321-427f-aa17-267ca6975798/.default';

export class AzureDevOpsRepository {
	public async getBacklog(): Promise<readonly AzureDevOpsWorkItem[]> {
		const configuration = getConfiguration();
		const session = await vscode.authentication.getSession('microsoft', [azureDevOpsScope], { createIfNone: true });
		const response = await requestJson<{ readonly workItems?: readonly BacklogWorkItemReference[] }>(
			`${configuration.teamApiUrl}/_apis/work/backlogs/Microsoft.FeatureCategory/workItems?api-version=7.1-preview.1`,
			session.accessToken,
		);
		const ids = (response.workItems ?? [])
			.map(item => item.target?.id)
			.filter((id): id is number => typeof id === 'number')
			.slice(0, 200);
		if (ids.length === 0) {
			return [];
		}
		const batch = await requestJson<{ readonly value?: readonly WorkItemPayload[] }>(
			`${configuration.projectApiUrl}/_apis/wit/workitemsbatch?api-version=7.1`,
			session.accessToken,
			{
				method: 'POST',
				body: JSON.stringify({ ids, fields: workItemFields }),
			},
		);
		const workItemsById = new Map((batch.value ?? []).map(item => [item.id, mapWorkItem(item, configuration.workItemBaseUrl)]));
		return ids.map(id => workItemsById.get(id)).filter((item): item is AzureDevOpsWorkItem => item !== undefined);
	}

	public async getWorkItem(id: number): Promise<AzureDevOpsWorkItem> {
		const configuration = getConfiguration();
		const session = await vscode.authentication.getSession('microsoft', [azureDevOpsScope], { createIfNone: true });
		const fields = encodeURIComponent(workItemFields.join(','));
		const item = await requestJson<WorkItemPayload>(
			`${configuration.projectApiUrl}/_apis/wit/workitems/${id}?fields=${fields}&api-version=7.1`,
			session.accessToken,
		);
		return mapWorkItem(item, configuration.workItemBaseUrl);
	}
}

const workItemFields = [
	'System.Title',
	'System.State',
	'System.AssignedTo',
	'System.ChangedDate',
	'System.Description',
	'Microsoft.VSTS.Common.AcceptanceCriteria',
] as const;

function getConfiguration(): { readonly projectApiUrl: string; readonly teamApiUrl: string; readonly workItemBaseUrl: string } {
	const configuration = vscode.workspace.getConfiguration('speckitBoard.azureDevOps');
	const organization = configuration.get<string>('organization', '').trim();
	const project = configuration.get<string>('project', '').trim();
	const team = configuration.get<string>('team', '').trim();
	if (organization === '' || project === '' || team === '') {
		throw new Error('Configure speckitBoard.azureDevOps.organization, project, and team before loading Azure DevOps work items.');
	}
	const baseUrl = `https://dev.azure.com/${encodeURIComponent(organization)}`;
	return {
		projectApiUrl: `${baseUrl}/${encodeURIComponent(project)}`,
		teamApiUrl: `${baseUrl}/${encodeURIComponent(project)}/${encodeURIComponent(team)}`,
		workItemBaseUrl: `${baseUrl}/${encodeURIComponent(project)}/_workitems/edit`,
	};
}

async function requestJson<T>(url: string, accessToken: string, init: RequestInit = {}): Promise<T> {
	const response = await fetch(url, {
		...init,
		headers: {
			Accept: 'application/json',
			Authorization: `Bearer ${accessToken}`,
			'Content-Type': 'application/json',
			...init.headers,
		},
	});
	if (!response.ok) {
		const detail = await response.text();
		throw new Error(`Azure DevOps returned ${response.status}: ${detail.slice(0, 500)}`);
	}
	return await response.json() as T;
}

function mapWorkItem(item: WorkItemPayload, workItemBaseUrl: string): AzureDevOpsWorkItem {
	const fields = item.fields ?? {};
	const assignedTo = fields['System.AssignedTo'];
	return {
		id: item.id,
		title: stringField(fields, 'System.Title') || `Work item ${item.id}`,
		state: stringField(fields, 'System.State') || 'Unknown',
		assignedTo: typeof assignedTo === 'string'
			? assignedTo
			: isRecord(assignedTo) && typeof assignedTo.displayName === 'string' ? assignedTo.displayName : undefined,
		changedAt: stringField(fields, 'System.ChangedDate') || undefined,
		description: stringField(fields, 'System.Description') || undefined,
		acceptanceCriteria: stringField(fields, 'Microsoft.VSTS.Common.AcceptanceCriteria') || undefined,
		url: `${workItemBaseUrl}/${item.id}`,
	};
}

function stringField(fields: Readonly<Record<string, unknown>>, name: string): string {
	return typeof fields[name] === 'string' ? fields[name] : '';
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
	return typeof value === 'object' && value !== null;
}

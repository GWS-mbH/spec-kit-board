import * as vscode from 'vscode';

import { featureStatuses, type FeatureModel, type FeatureStatus } from '../domain/models';

export type TreeNode = StatusNode | FeatureNode;

interface StatusNode {
	readonly type: 'status';
	readonly status: FeatureStatus;
	readonly features: readonly FeatureModel[];
}

export interface FeatureNode {
	readonly type: 'feature';
	readonly feature: FeatureModel;
}

const statusLabels: Readonly<Record<FeatureStatus, string>> = {
	'spec-open': 'Spec open / clarification',
	planning: 'Planning',
	ready: 'Ready for implementation',
	'in-progress': 'In progress',
	validation: 'Validation / review',
	done: 'Done',
};

export class SpecTreeDataProvider implements vscode.TreeDataProvider<TreeNode> {
	private readonly changeEmitter = new vscode.EventEmitter<TreeNode | undefined>();
	private features: readonly FeatureModel[] = [];

	public readonly onDidChangeTreeData = this.changeEmitter.event;

	public getTreeItem(element: TreeNode): vscode.TreeItem {
		if (element.type === 'status') {
			const item = new vscode.TreeItem(statusLabels[element.status], vscode.TreeItemCollapsibleState.Expanded);
			item.description = String(element.features.length);
			item.iconPath = new vscode.ThemeIcon('layout');
			return item;
		}

		const { feature } = element;
		const item = new vscode.TreeItem(`${feature.id} ${feature.title}`);
		item.contextValue = 'speckitBoard.feature';
		item.description = feature.progress.total === 0
			? 'no tasks'
			: `${feature.progress.done}/${feature.progress.total}`;
		item.tooltip = feature.statusDecision.reasons.join('\n');
		item.iconPath = feature.blockers.length > 0
			? new vscode.ThemeIcon('warning', new vscode.ThemeColor('problemsWarningIcon.foreground'))
			: new vscode.ThemeIcon(feature.statusDecision.effective === 'done' ? 'pass-filled' : 'circle-outline');
		item.command = {
			command: 'speckitBoard.openBoard',
			title: 'Open Board',
			arguments: [feature.key],
		};
		return item;
	}

	public getChildren(element?: TreeNode): TreeNode[] {
		if (element?.type === 'status') {
			return element.features.map(feature => ({ type: 'feature', feature }));
		}

		if (element?.type === 'feature') {
			return [];
		}

		return featureStatuses
			.map(status => ({
				type: 'status' as const,
				status,
				features: this.features.filter(feature => feature.statusDecision.effective === status),
			}))
			.filter(node => node.features.length > 0);
	}

	public setFeatures(features: readonly FeatureModel[]): void {
		this.features = features;
		this.changeEmitter.fire(undefined);
	}
}
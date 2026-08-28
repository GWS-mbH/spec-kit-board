import * as vscode from 'vscode';

import type { DashboardModel, FeatureModel, ProjectDashboardModel } from '../domain/models';
import { ProjectDashboardRepository } from '../infrastructure/projectDashboardRepository';
import { SpecRepository } from '../infrastructure/specRepository';

export class FeatureStore implements vscode.Disposable {
	private readonly changeEmitter = new vscode.EventEmitter<DashboardModel>();
	private features: readonly FeatureModel[] = [];
	private project: ProjectDashboardModel | undefined;

	public readonly onDidChange = this.changeEmitter.event;

	public constructor(
		private readonly repository: SpecRepository,
		private readonly projectRepository: ProjectDashboardRepository,
	) {}

	public get snapshot(): readonly FeatureModel[] {
		return this.features;
	}

	public get projectSnapshot(): ProjectDashboardModel | undefined {
		return this.project;
	}

	public async refresh(): Promise<void> {
		this.features = await this.repository.scanAll();
		this.project = await this.projectRepository.scan(this.features);
		this.changeEmitter.fire({ features: this.features, project: this.project });
	}

	public dispose(): void {
		this.changeEmitter.dispose();
	}
}
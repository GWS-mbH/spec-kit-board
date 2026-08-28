import type { FeatureModel, FeatureStatus } from './models';

export interface BoardSnapshot {
	readonly revision: number;
	readonly features: readonly FeatureModel[];
}

export type ExtensionToWebviewMessage =
	| { readonly type: 'snapshot'; readonly payload: BoardSnapshot }
	| { readonly type: 'featureUpdated'; readonly revision: number; readonly feature: FeatureModel }
	| { readonly type: 'featureRemoved'; readonly revision: number; readonly featureKey: string };

export type WebviewToExtensionMessage =
	| { readonly type: 'ready' }
	| { readonly type: 'openLocation'; readonly featureKey: string; readonly locationId: string }
	| { readonly type: 'setStatusOverride'; readonly featureKey: string; readonly status: FeatureStatus }
	| { readonly type: 'clearStatusOverride'; readonly featureKey: string };
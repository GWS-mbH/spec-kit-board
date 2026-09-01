import { randomBytes } from 'node:crypto';

import * as vscode from 'vscode';

import { featureStatuses, type FeatureModel, type FeatureStatus } from '../domain/models';
import { getUiLanguage, localize } from '../localization';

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

export class SpecificationsViewProvider implements vscode.WebviewViewProvider {
	private features: readonly FeatureModel[] = [];
	private view: vscode.WebviewView | undefined;

	public resolveWebviewView(view: vscode.WebviewView): void {
		this.view = view;
		view.webview.options = { enableScripts: true };
		view.webview.onDidReceiveMessage(message => {
			if (message?.type === 'openDashboard') {
				void vscode.commands.executeCommand('speckitBoard.openBoard');
			} else if (message?.type === 'openSpecification' && typeof message.featureKey === 'string') {
				void vscode.commands.executeCommand('speckitBoard.openBoard', message.featureKey);
			} else if (message?.type === 'deleteSpecification' && typeof message.featureKey === 'string') {
				const feature = this.features.find(candidate => candidate.key === message.featureKey);
				if (feature !== undefined) {
					void vscode.commands.executeCommand('speckitBoard.deleteFeature', { type: 'feature', feature } satisfies FeatureNode);
				}
			}
		});
		this.render();
	}

	public setFeatures(features: readonly FeatureModel[]): void {
		this.features = features;
		this.render();
	}

	private render(): void {
		if (this.view === undefined) {
			return;
		}
		const nonce = randomBytes(16).toString('base64');
		const language = getUiLanguage();
		const groups = featureStatuses.map(status => {
			const features = this.features.filter(feature => feature.statusDecision.effective === status);
			if (features.length === 0) {
				return '';
			}
			const items = features.map(feature => {
				const search = `${feature.id} ${feature.title} ${feature.slug}`.toLocaleLowerCase();
				const marker = feature.blockers.length > 0 ? '!' : feature.statusDecision.effective === 'done' ? '✓' : '○';
				const markerClass = feature.blockers.length > 0 ? ' blocked' : feature.statusDecision.effective === 'done' ? ' complete' : '';
				return `<div class="specification" data-search="${escapeHtml(search)}"><button class="specification-open" type="button" data-open-specification="${escapeHtml(feature.key)}"><span class="marker${markerClass}" aria-hidden="true">${marker}</span><span class="specification-label"><span class="specification-id">${escapeHtml(feature.id)}</span><strong>${escapeHtml(feature.title)}</strong></span></button><button class="delete" type="button" data-delete-specification="${escapeHtml(feature.key)}" title="${escapeHtml(localize(language, 'Delete specification'))}" aria-label="${escapeHtml(localize(language, 'Delete'))} ${escapeHtml(feature.title)}">×</button></div>`;
			}).join('');
			return `<details class="status-group" open><summary><span>${escapeHtml(localize(language, statusLabels[status]))}</span><small>${features.length}</small></summary><div>${items}</div></details>`;
		}).join('');
		this.view.webview.html = `<!DOCTYPE html>
<html lang="${language}">
<head>
	<meta charset="UTF-8">
	<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}';">
	<meta name="viewport" content="width=device-width, initial-scale=1.0">
	<style nonce="${nonce}">
		* { box-sizing: border-box; }
		body { margin: 0; padding: 10px 8px 18px; color: var(--vscode-sideBar-foreground); background: var(--vscode-sideBar-background); font-family: var(--vscode-font-family); }
		.search { width: 100%; height: 30px; margin-bottom: 7px; padding: 5px 9px; border: 1px solid var(--vscode-input-border, transparent); border-radius: 3px; outline: none; color: var(--vscode-input-foreground); background: var(--vscode-input-background); }
		.search:focus { border-color: var(--vscode-focusBorder); box-shadow: 0 0 0 1px var(--vscode-focusBorder); }
		.open-dashboard { width: 100%; min-height: 31px; margin-bottom: 14px; border: 1px solid var(--vscode-button-border, transparent); border-radius: 3px; color: var(--vscode-button-foreground); background: var(--vscode-button-background); font-weight: 600; cursor: pointer; }
		.open-dashboard:hover { background: var(--vscode-button-hoverBackground); }
		.open-dashboard:focus-visible, .specification-open:focus-visible, .delete:focus-visible { outline: 1px solid var(--vscode-focusBorder); outline-offset: -1px; }
		.status-group { margin: 0 0 7px; border-top: 1px solid var(--vscode-sideBarSectionHeader-border, transparent); }
		.status-group > summary { display: flex; align-items: center; justify-content: space-between; min-height: 29px; padding: 5px 4px; color: var(--vscode-sideBarSectionHeader-foreground, var(--vscode-descriptionForeground)); font-size: 10px; font-weight: 700; text-transform: uppercase; cursor: pointer; user-select: none; }
		.status-group > summary small { min-width: 19px; padding: 1px 5px; border-radius: 8px; color: var(--vscode-badge-foreground); background: var(--vscode-badge-background); font-size: 9px; text-align: center; }
		.specification { display: grid; grid-template-columns: minmax(0, 1fr) 28px; align-items: center; min-height: 36px; border-radius: 3px; }
		.specification:hover, .specification:focus-within { background: var(--vscode-list-hoverBackground); }
		.specification-open { display: grid; grid-template-columns: 18px minmax(0, 1fr); align-items: center; gap: 6px; min-height: 36px; padding: 5px 4px 5px 8px; border: 0; color: inherit; background: transparent; text-align: left; cursor: pointer; }
		.specification-label { display: flex; min-width: 0; align-items: baseline; gap: 6px; }
		.specification-id { flex: 0 0 auto; color: var(--vscode-descriptionForeground); font-family: var(--vscode-editor-font-family); font-size: 9px; font-variant-numeric: tabular-nums; }
		.specification-open strong { min-width: 0; overflow: hidden; font-size: 11px; font-weight: 500; text-overflow: ellipsis; white-space: nowrap; }
		.marker { display: grid; width: 16px; height: 16px; place-items: center; border: 1px solid var(--vscode-descriptionForeground); border-radius: 50%; color: var(--vscode-descriptionForeground); font-size: 9px; line-height: 1; }
		.marker.complete { border-color: var(--vscode-testing-iconPassed, #73c991); color: var(--vscode-testing-iconPassed, #73c991); }
		.marker.blocked { border-color: var(--vscode-testing-iconFailed, #f14c4c); color: var(--vscode-testing-iconFailed, #f14c4c); font-weight: 700; }
		.delete { width: 25px; height: 25px; padding: 0; border: 0; border-radius: 3px; color: var(--vscode-foreground); background: transparent; font-size: 17px; cursor: pointer; opacity: 0; }
		.specification:hover .delete, .delete:focus { opacity: 1; }
		.delete:hover { background: var(--vscode-toolbar-hoverBackground); }
		.empty { margin: 20px 8px; color: var(--vscode-descriptionForeground); font-size: 11px; text-align: center; }
	</style>
</head>
<body>
	<input class="search" id="specification-search" type="search" placeholder="${escapeHtml(localize(language, 'Search specifications'))}" aria-label="${escapeHtml(localize(language, 'Search specifications'))}" autocomplete="off">
	<button class="open-dashboard" id="open-dashboard" type="button">${escapeHtml(localize(language, 'Open Dashboard'))}</button>
	<div>${groups || `<p class="empty">${escapeHtml(localize(language, 'No specifications found.'))}</p>`}</div>
	<p class="empty" id="search-empty" hidden>${escapeHtml(localize(language, 'No matching specifications.'))}</p>
	<script nonce="${nonce}">
		const vscode = acquireVsCodeApi();
		const specifications = Array.from(document.querySelectorAll('.specification'));
		const groups = Array.from(document.querySelectorAll('.status-group'));
		document.getElementById('open-dashboard').addEventListener('click', () => vscode.postMessage({ type: 'openDashboard' }));
		for (const button of document.querySelectorAll('[data-open-specification]')) button.addEventListener('click', () => vscode.postMessage({ type: 'openSpecification', featureKey: button.dataset.openSpecification }));
		for (const button of document.querySelectorAll('[data-delete-specification]')) button.addEventListener('click', () => vscode.postMessage({ type: 'deleteSpecification', featureKey: button.dataset.deleteSpecification }));
		document.getElementById('specification-search').addEventListener('input', event => {
			const query = event.currentTarget.value.trim().toLocaleLowerCase();
			let visible = 0;
			for (const specification of specifications) {
				specification.hidden = query !== '' && !specification.dataset.search.includes(query);
				if (!specification.hidden) visible++;
			}
			for (const group of groups) group.hidden = !Array.from(group.querySelectorAll('.specification')).some(item => !item.hidden);
			document.getElementById('search-empty').hidden = visible !== 0 || specifications.length === 0;
		});
	</script>
</body>
</html>`;
	}
}

function escapeHtml(value: string): string {
	return value.replace(/[&<>'"]/gu, character => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&#39;', '"': '&quot;' })[character] ?? character);
}
import type { Heading, ListItem, Paragraph, Root, RootContent } from 'mdast';
import { toString } from 'mdast-util-to-string';
import remarkGfm from 'remark-gfm';
import remarkParse from 'remark-parse';
import { unified } from 'unified';
import { visit } from 'unist-util-visit';

import type { ArtifactKind, ArtifactSectionModel, SourceLocation, TaskKind, TaskLane, TaskModel } from '../domain/models';

export interface ParsedMarkdownArtifact {
	readonly title?: string;
	readonly metadata: Readonly<Record<string, string>>;
	readonly sections: readonly ArtifactSectionModel[];
	readonly tasks: readonly TaskModel[];
}

export function parseMarkdownArtifact(
	markdown: string,
	uri: string,
	kind: ArtifactKind,
): ParsedMarkdownArtifact {
	const root = unified().use(remarkParse).use(remarkGfm).parse(markdown) as Root;
	const title = findTitle(root);
	const metadata = extractMetadata(root);
	const sections = extractSections(root, uri);
	const tasks = kind === 'tasks' ? extractTasks(root, uri) : [];

	return { title, metadata, sections, tasks };
}

function extractSections(root: Root, uri: string): readonly ArtifactSectionModel[] {
	return root.children
		.filter((node): node is Heading => node.type === 'heading' && node.depth > 1 && node.position !== undefined)
		.map((heading, index) => ({
			id: `${uri}#section-${index + 1}`,
			title: toString(heading).trim(),
			depth: heading.depth,
			location: toSourceLocation(uri, heading),
		}));
}

function findTitle(root: Root): string | undefined {
	const heading = root.children.find(
		(node): node is Heading => node.type === 'heading' && node.depth === 1,
	);

	if (heading === undefined) {
		return undefined;
	}

	return toString(heading)
		.replace(/^(?:Feature-Spezifikation|Feature Specification|Tasks|Implementierungsplan|Implementation Plan)\s*:\s*/i, '')
		.trim();
}

function extractMetadata(root: Root): Readonly<Record<string, string>> {
	const metadata: Record<string, string> = {};

	for (const node of root.children) {
		if (node.type === 'heading' && node.depth <= 2 && node.depth !== 1) {
			break;
		}

		if (node.type !== 'paragraph') {
			continue;
		}

		const text = toString(node).trim();
		const match = /^([^:\n]{1,40}):\s*(.+)$/u.exec(text);
		if (match !== null) {
			metadata[match[1].trim().toLocaleLowerCase()] = match[2].trim();
		}
	}

	return metadata;
}

function extractTasks(root: Root, uri: string): readonly TaskModel[] {
	const tasks: TaskModel[] = [];
	let phase: string | undefined;

	for (const node of root.children) {
		if (node.type === 'heading' && (node.depth === 2 || node.depth === 3)) {
			phase = toString(node).trim();
			continue;
		}

		visit(node, 'listItem', (listItem: ListItem) => {
			if (listItem.checked === null || listItem.checked === undefined || listItem.position === undefined) {
				return;
			}

			const text = getListItemText(listItem);
			const location = toSourceLocation(uri, listItem);
			const tags = Array.from(text.matchAll(/\[([^\]]+)\]/gu), match => match[1].trim());
			const explicitId = /\b(T\d{3,})\b/iu.exec(text)?.[1]?.toUpperCase();
			const story = tags.find(tag => /^US\d+$/iu.test(tag));
			const explicitLane = parseLane(tags);
			const agentProfile = findTagValue(tags, 'profile') ?? tags.find(tag => /^(leicht|mittel|hoch)$/iu.test(tag));
			const nestedTasks = countNestedTasks(listItem);

			tasks.push({
				id: explicitId ?? `${uri}#${location.startLine + 1}`,
				text,
				checked: listItem.checked,
				location,
				phase,
				story,
				tags,
				kind: classifyTask(phase, text),
				lane: explicitLane ?? (listItem.checked ? 'done' : undefined),
				laneSource: explicitLane === undefined ? 'derived' : 'explicit',
				agent: findTagValue(tags, 'agent') ?? executorForProfile(agentProfile),
				agentProfile,
				role: findTagValue(tags, 'role'),
				model: findTagValue(tags, 'model'),
				subtasksDone: nestedTasks.filter(task => task.checked).length,
				subtasksTotal: nestedTasks.length,
			});
		});
	}

	return tasks;
}

function getListItemText(listItem: ListItem): string {
	const paragraph = listItem.children.find(
		(node): node is Paragraph => node.type === 'paragraph',
	);

	return toString(paragraph ?? listItem).trim();
}

function classifyTask(phase: string | undefined, text: string): TaskKind {
	const searchableText = `${phase ?? ''} ${text}`.toLocaleLowerCase();

	if (/\b(setup|foundation|foundational|grundlage|vorbereitung)\b/u.test(searchableText)) {
		return 'setup';
	}

	if (/\b(pull request|release|changelog|azure devops|work item)\b/u.test(searchableText)) {
		return 'release';
	}

	if (/\b(tests?|validation|validierung|review|quickstart|qa|build|publish|polish|abnahme)\b/u.test(searchableText)) {
		return 'validation';
	}

	if (/\b(implement|implementation|umsetzung|user story)\b/u.test(searchableText)) {
		return 'implementation';
	}

	return 'unknown';
}

function toSourceLocation(uri: string, node: RootContent): SourceLocation {
	const position = node.position;
	if (position === undefined) {
		throw new Error('Cannot create a source location for a node without a position.');
	}

	return {
		uri,
		startLine: position.start.line - 1,
		startCharacter: position.start.column - 1,
		endLine: position.end.line - 1,
		endCharacter: position.end.column - 1,
	};
}

function parseLane(tags: readonly string[]): TaskLane | undefined {
	const lane = findTagValue(tags, 'lane')?.toLocaleLowerCase().replace(/[ _]+/gu, '-');
	return lane === 'planned' || lane === 'doing' || lane === 'for-review' || lane === 'approved' || lane === 'done'
		? lane
		: undefined;
}

function findTagValue(tags: readonly string[], field: string): string | undefined {
	const prefix = `${field}:`;
	return tags.find(tag => tag.toLocaleLowerCase().startsWith(prefix))?.slice(prefix.length).trim() || undefined;
}

function executorForProfile(profile: string | undefined): string | undefined {
	if (profile === undefined) {
		return undefined;
	}
	const normalized = profile.toLocaleLowerCase();
	return normalized === 'leicht' || normalized === 'mittel' || normalized === 'hoch'
		? `${profile[0].toLocaleUpperCase()}${profile.slice(1).toLocaleLowerCase()} Task Executor`
		: undefined;
}

function countNestedTasks(listItem: ListItem): readonly ListItem[] {
	const nestedTasks: ListItem[] = [];
	visit(listItem, 'listItem', nested => {
		if (nested !== listItem && nested.checked !== null && nested.checked !== undefined) {
			nestedTasks.push(nested);
		}
	});
	return nestedTasks;
}
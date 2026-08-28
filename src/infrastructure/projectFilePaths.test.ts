import { describe, expect, test } from 'vitest';

import { normalizeProjectFilePath } from './projectFilePaths';

describe('normalizeProjectFilePath', () => {
	test('normalizes workspace-relative file paths', () => {
		expect(normalizeProjectFilePath('./.specify\\glossary.yaml')).toBe('.specify/glossary.yaml');
	});

	test.each(['../secret.json', '/tmp/report.json', 'C:\\temp\\report.json', '**/*.json'])(
		'rejects paths outside the configured workspace file contract: %s',
		value => {
			expect(normalizeProjectFilePath(value)).toBeUndefined();
		},
	);
});
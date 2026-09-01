import { describe, expect, test, vi } from 'vitest';

vi.mock('vscode', () => ({}));

import { parseStatusOverride } from './specRepository';

describe('parseStatusOverride', () => {
	test('accepts explicit validation and done overrides', () => {
		expect(parseStatusOverride('{"version":1,"status":"validation"}')).toBe('validation');
		expect(parseStatusOverride('{"version":1,"status":"done"}')).toBe('done');
	});

	test('ignores unsupported versions and statuses', () => {
		expect(parseStatusOverride('{"version":2,"status":"done"}')).toBeUndefined();
		expect(parseStatusOverride('{"version":1,"status":"archived"}')).toBeUndefined();
	});
});
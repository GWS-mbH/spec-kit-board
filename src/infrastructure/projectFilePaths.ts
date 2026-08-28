export const defaultGlossaryFiles = [
	'.specify/glossary.yaml',
	'.specify/glossary.yml',
	'.specify/glossary.json',
	'glossary.yaml',
	'glossary.yml',
	'glossary.json',
];

export const defaultLintReportFiles = ['.specify/lint-report.json'];

export function normalizeProjectFilePath(value: string): string | undefined {
	const normalized = value.replace(/\\/gu, '/').replace(/^\.\//u, '').replace(/\/{2,}/gu, '/');
	if (normalized === ''
		|| normalized.startsWith('/')
		|| /^[a-z]:\//iu.test(normalized)
		|| normalized.split('/').includes('..')
		|| /[\0*?{}[\]]/u.test(normalized)) {
		return undefined;
	}
	return normalized;
}
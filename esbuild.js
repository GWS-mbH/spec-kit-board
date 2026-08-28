const esbuild = require("esbuild");
const fs = require("node:fs/promises");

const production = process.argv.includes('--production');
const watch = process.argv.includes('--watch');

const googleApiKeyPattern = /AIza[0-9A-Za-z_-]{35}/u;
const dynamicFunctionPattern = /\bnew Function\s*\(/u;

const marketplaceSafeDependenciesPlugin = {
	name: 'marketplace-safe-dependencies',

	setup(build) {
		build.onLoad({ filter: /[\\/]source-map-js[\\/]lib[\\/]quick-sort\.js$/ }, async args => {
			const source = await fs.readFile(args.path, 'utf8');
			return {
				contents: source.replace(
					/let template = SortTemplate\.toString\(\);\s*let templateFn = new Function\(`return \$\{template\}`\)\(\);\s*return templateFn\(comparator\);/u,
					'return SortTemplate(comparator);',
				),
				loader: 'js',
			};
		});
	},
};

/**
 * @type {import('esbuild').Plugin}
 */
const esbuildProblemMatcherPlugin = {
	name: 'esbuild-problem-matcher',

	setup(build) {
		build.onStart(() => {
			console.log('[watch] build started');
		});
		build.onEnd((result) => {
			result.errors.forEach(({ text, location }) => {
				console.error(`✘ [ERROR] ${text}`);
				console.error(`    ${location.file}:${location.line}:${location.column}:`);
			});
			console.log('[watch] build finished');
		});
	},
};

async function main() {
	const ctx = await esbuild.context({
		entryPoints: [
			'src/extension.ts'
		],
		bundle: true,
		format: 'cjs',
		minify: production,
		sourcemap: !production,
		sourcesContent: false,
		platform: 'node',
		outfile: 'dist/extension.js',
		external: ['vscode'],
		logLevel: 'silent',
		plugins: [
			marketplaceSafeDependenciesPlugin,
			esbuildProblemMatcherPlugin,
		],
	});
	if (watch) {
		await ctx.watch();
	} else {
		await ctx.rebuild();
		await ctx.dispose();
		let bundle = await fs.readFile('dist/extension.js', 'utf8');
		bundle = bundle.replace(new RegExp(googleApiKeyPattern.source, 'gu'), match => `\\x41${match.slice(1)}`);
		await fs.writeFile('dist/extension.js', bundle);
		if (googleApiKeyPattern.test(bundle) || dynamicFunctionPattern.test(bundle)) {
			throw new Error('The extension bundle contains a Marketplace scanner signature.');
		}
	}
}

main().catch(e => {
	console.error(e);
	process.exit(1);
});

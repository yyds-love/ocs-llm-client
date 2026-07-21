const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const files = ['src', 'scripts', 'tests', 'web'].flatMap((root) => collectJavaScript(path.resolve(root)));

for (const file of files) {
	const result = spawnSync(process.execPath, ['--check', file], { encoding: 'utf8' });
	if (result.status !== 0) {
		process.stderr.write(result.stderr || result.stdout);
		process.exit(result.status || 1);
	}
}

console.log(`syntax check passed (${files.length} files)`);

function collectJavaScript(directory) {
	if (!fs.existsSync(directory)) return [];
	return fs.readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
		const fullPath = path.join(directory, entry.name);
		if (entry.isDirectory()) return collectJavaScript(fullPath);
		return entry.isFile() && entry.name.endsWith('.js') ? [fullPath] : [];
	});
}

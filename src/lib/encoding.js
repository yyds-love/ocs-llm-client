const { spawnSync } = require('node:child_process');

function configureUtf8Console() {
	if (process.platform === 'win32') {
		try {
			spawnSync('chcp.com', ['65001'], { stdio: 'ignore' });
		} catch {
			// Ignore console code page failures; the app can still run normally.
		}
	}

	process.stdout?.setDefaultEncoding?.('utf8');
	process.stderr?.setDefaultEncoding?.('utf8');
}

module.exports = { configureUtf8Console };

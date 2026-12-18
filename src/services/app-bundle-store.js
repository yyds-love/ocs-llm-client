const fs = require('node:fs');
const path = require('node:path');

// Serves OTA front-end bundles produced by scripts/build-web-bundle.js.
// A bundle is only the packaged web/ layer that already ships inside the APK,
// so it carries no provider secrets; integrity is guaranteed by the sha256
// checksum the client verifies after download, not by the API token.
class AppBundleStore {
	constructor(options = {}) {
		this.bundleDir = options.bundleDir;
		this.manifestPath = path.join(this.bundleDir, 'manifest.json');
	}

	// Latest published front-end version, or null when nothing has been built yet.
	getLatest() {
		const manifest = this.readManifest();
		if (!manifest || !manifest.version || !manifest.file) return null;
		if (!this.bundleExists(manifest.file)) return null;
		return {
			version: String(manifest.version),
			notes: String(manifest.notes || ''),
			file: String(manifest.file),
			checksum: String(manifest.checksum || ''),
			size: Number(manifest.size) || 0,
			builtAt: manifest.builtAt || null,
			url: `/bundles/${manifest.file}`
		};
	}

	// Resolves a request path like "web-1.6.3.zip" to an absolute file, or null.
	// Rejects any path segment or traversal so only files directly inside
	// bundleDir can ever be served.
	resolveBundleFile(fileName) {
		const name = String(fileName || '');
		if (!/^[a-zA-Z0-9._-]+\.zip$/.test(name)) return null;
		const absolute = path.join(this.bundleDir, name);
		const relative = path.relative(this.bundleDir, absolute);
		if (relative.startsWith('..') || path.isAbsolute(relative)) return null;
		if (!fs.existsSync(absolute) || !fs.statSync(absolute).isFile()) return null;
		return absolute;
	}

	readManifest() {
		try {
			return JSON.parse(fs.readFileSync(this.manifestPath, 'utf8').replace(/^﻿/, ''));
		} catch {
			return null;
		}
	}

	bundleExists(fileName) {
		return Boolean(this.resolveBundleFile(fileName));
	}
}

module.exports = { AppBundleStore };

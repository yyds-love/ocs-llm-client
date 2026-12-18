const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const AdmZip = require('adm-zip');

const root = path.resolve(__dirname, '..');
const webDir = path.join(root, 'web');
const bundleDir = path.join(root, 'bundles');
const versionFile = path.join(webDir, 'version.json');

// The OTA bundle is only the packaged front-end (web/) that ships inside the APK.
// Back-end code never travels to the phone, so it is intentionally excluded here.
function main() {
	const meta = readVersion();
	if (!meta.version) throw new Error('web/version.json 缺少 version 字段');

	fs.mkdirSync(bundleDir, { recursive: true });
	const zip = new AdmZip();
	// index.html must live at the zip root so @capgo/capacitor-updater can serve it directly.
	addDirectory(zip, webDir, '');

	const zipName = `web-${meta.version}.zip`;
	const zipPath = path.join(bundleDir, zipName);
	zip.writeZip(zipPath);

	const buffer = fs.readFileSync(zipPath);
	const checksum = crypto.createHash('sha256').update(buffer).digest('hex');

	const manifest = {
		version: meta.version,
		notes: String(meta.notes || ''),
		file: zipName,
		checksum,
		size: buffer.length,
		builtAt: new Date().toISOString()
	};
	writeJsonAtomic(path.join(bundleDir, 'manifest.json'), manifest);

	console.log(`bundled web ${meta.version} -> bundles/${zipName}`);
	console.log(`sha256 ${checksum} (${(buffer.length / 1024).toFixed(1)} KiB)`);
}

function readVersion() {
	try {
		return JSON.parse(fs.readFileSync(versionFile, 'utf8').replace(/^﻿/, ''));
	} catch {
		throw new Error('无法读取 web/version.json，请先创建该文件');
	}
}

function addDirectory(zip, absoluteDir, zipParent) {
	for (const entry of fs.readdirSync(absoluteDir, { withFileTypes: true })) {
		const absolutePath = path.join(absoluteDir, entry.name);
		const zipPath = zipParent ? `${zipParent}/${entry.name}` : entry.name;
		if (entry.isDirectory()) {
			addDirectory(zip, absolutePath, zipPath);
		} else if (entry.isFile()) {
			zip.addFile(zipPath, fs.readFileSync(absolutePath));
		}
	}
}

function writeJsonAtomic(filePath, value) {
	const temporary = `${filePath}.${process.pid}.tmp`;
	fs.writeFileSync(temporary, JSON.stringify(value, null, 2), 'utf8');
	fs.renameSync(temporary, filePath);
}

main();

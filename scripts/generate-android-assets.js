const fs = require('node:fs');
const path = require('node:path');
const sharp = require('sharp');

const root = path.resolve(__dirname, '..');
const resDir = path.join(root, 'android', 'app', 'src', 'main', 'res');
const logoFile = path.join(root, 'web', 'icons', 'app-logo.png');
const densities = {
	mdpi: { legacy: 48, foreground: 108 },
	hdpi: { legacy: 72, foreground: 162 },
	xhdpi: { legacy: 96, foreground: 216 },
	xxhdpi: { legacy: 144, foreground: 324 },
	xxxhdpi: { legacy: 192, foreground: 432 }
};

async function main() {
	for (const [density, sizes] of Object.entries(densities)) {
		const directory = path.join(resDir, `mipmap-${density}`);
		fs.mkdirSync(directory, { recursive: true });
		await createLegacyIcon(sizes.legacy, path.join(directory, 'ic_launcher.png'));
		await createLegacyIcon(sizes.legacy, path.join(directory, 'ic_launcher_round.png'));
		await createForeground(sizes.foreground, path.join(directory, 'ic_launcher_foreground.png'));
	}

	const splashFiles = findFiles(resDir, 'splash.png');
	for (const file of splashFiles) await createSplash(file);
	const previewDir = path.join(root, 'assets');
	fs.mkdirSync(previewDir, { recursive: true });
	await createLegacyIcon(1024, path.join(previewDir, 'app-icon.png'));
	console.log(`generated Android icons and ${splashFiles.length} splash images`);
}

async function createLegacyIcon(size, output) {
	await sharp(logoFile)
		.resize(size, size, { fit: 'cover' })
		.png()
		.toFile(output);
}

async function createForeground(size, output) {
	const iconSize = Math.round(size * 0.82);
	const icon = await sharp(logoFile).resize(iconSize, iconSize, { fit: 'cover' }).png().toBuffer();
	await sharp({ create: { width: size, height: size, channels: 4, background: '#00000000' } })
		.composite([{ input: icon, left: Math.round((size - iconSize) / 2), top: Math.round((size - iconSize) / 2) }])
		.png()
		.toFile(output);
}

async function createSplash(output) {
	const metadata = await sharp(output).metadata();
	const width = metadata.width || 1080;
	const height = metadata.height || 1920;
	const iconSize = Math.max(128, Math.round(Math.min(width, height) * 0.24));
	const icon = await sharp(logoFile).resize(iconSize, iconSize, { fit: 'cover' }).png().toBuffer();
	await sharp({ create: { width, height, channels: 4, background: '#ffffff' } })
		.composite([{ input: icon, left: Math.round((width - iconSize) / 2), top: Math.round((height - iconSize) / 2) }])
		.png()
		.toFile(`${output}.next`);
	fs.renameSync(`${output}.next`, output);
}

function findFiles(directory, name) {
	return fs.readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
		const filePath = path.join(directory, entry.name);
		if (entry.isDirectory()) return findFiles(filePath, name);
		return entry.isFile() && entry.name === name ? [filePath] : [];
	});
}

main().catch((error) => {
	console.error(error);
	process.exitCode = 1;
});

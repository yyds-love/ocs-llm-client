const path = require('node:path');
const sharp = require('sharp');

const DEFAULTS = Object.freeze({
	minReadableWidth: 1600,
	targetSmallWidth: 2000,
	maxWidth: 2600,
	tileHeight: 1800,
	tileOverlap: 180,
	maxTiles: 48,
	maxInputPixels: 40_000_000
});

async function preprocessQuestionImage(image, inputOptions = {}) {
	const prepared = [];
	for await (const region of iterateQuestionImageRegions(image, inputOptions)) prepared.push(region);
	return prepared;
}

async function planQuestionImageRegions(image, inputOptions = {}) {
	const options = { ...DEFAULTS, ...inputOptions };
	const source = image.bytes || image.storedPath;
	const metadata = await sharp(source, { limitInputPixels: options.maxInputPixels, failOn: 'error' }).metadata();
	const dimensions = resolveRotatedDimensions(metadata);
	return buildRegionPlans(image, dimensions, options);
}

async function* iterateQuestionImageRegions(image, inputOptions = {}) {
	const options = { ...DEFAULTS, ...inputOptions };
	const source = image.bytes || image.storedPath;
	const rotated = await sharp(source, { limitInputPixels: options.maxInputPixels, failOn: 'error' })
		.rotate()
		.png()
		.toBuffer({ resolveWithObject: true });
	const plans = buildRegionPlans(image, { width: rotated.info.width, height: rotated.info.height }, options);
	for (const plan of plans) {
		const region = plan.region;
		const scale = region.width / region.sourceWidth;
		const sourceTop = Math.max(0, Math.floor(region.top / scale));
		const sourceBottom = Math.min(region.sourceHeight, Math.ceil((region.top + region.height) / scale));
		const sourceHeight = Math.max(1, sourceBottom - sourceTop);
		const bytes = await sharp(rotated.data)
			.extract({ left: 0, top: sourceTop, width: region.sourceWidth, height: sourceHeight })
			.resize({ width: region.width, withoutEnlargement: false })
			.normalise()
			.sharpen({ sigma: 1 })
			.png({ compressionLevel: 8 })
			.toBuffer();
		yield { ...plan, bytes };
	}
}

function buildRegionPlans(image, dimensions, options) {
	if (!dimensions.width || !dimensions.height) throw new Error('无法读取图片尺寸');
	const targetWidth = resolveTargetWidth(dimensions.width, options);
	const scale = targetWidth / dimensions.width;
	const targetHeight = Math.max(1, Math.round(dimensions.height * scale));
	const regions = createVerticalRegions(targetHeight, options);
	const baseName = path.parse(image.originalName || image.name || 'image').name;
	return regions.map((region, index) => ({
		originalName: regions.length === 1 ? `${baseName}-enhanced.png` : `${baseName}-region-${index + 1}.png`,
		mimeType: 'image/png',
		sourceImageId: image.id,
		region: {
			index,
			count: regions.length,
			top: region.top,
			height: region.height,
			width: targetWidth,
			sourceWidth: dimensions.width,
			sourceHeight: dimensions.height
		}
	}));
}

function resolveRotatedDimensions(metadata) {
	const rotated = [5, 6, 7, 8].includes(Number(metadata.orientation));
	return {
		width: rotated ? metadata.height : metadata.width,
		height: rotated ? metadata.width : metadata.height
	};
}

function resolveTargetWidth(width, options) {
	if (width < options.minReadableWidth) return Math.min(options.maxWidth, options.targetSmallWidth);
	return Math.min(options.maxWidth, width);
}

function createVerticalRegions(height, options) {
	if (height <= options.tileHeight) return [{ top: 0, height }];
	const step = Math.max(1, options.tileHeight - options.tileOverlap);
	const tops = [];
	for (let top = 0; top < height; top += step) {
		const finalTop = Math.max(0, Math.min(top, height - options.tileHeight));
		if (!tops.includes(finalTop)) tops.push(finalTop);
		if (finalTop + options.tileHeight >= height) break;
	}
	if (tops.length > options.maxTiles) {
		throw new Error(`图片过长，需要 ${tops.length} 个识别区域，超过安全上限 ${options.maxTiles}；请先拆分图片后再上传`);
	}
	return tops.map((top) => ({ top, height: Math.min(options.tileHeight, height - top) }));
}

module.exports = {
	preprocessQuestionImage,
	planQuestionImageRegions,
	iterateQuestionImageRegions,
	createVerticalRegions,
	resolveTargetWidth
};

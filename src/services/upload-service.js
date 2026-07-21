const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const IMAGE_FORMATS = Object.freeze({
	jpeg: { mimeType: 'image/jpeg', extension: '.jpg', label: 'JPEG' },
	png: { mimeType: 'image/png', extension: '.png', label: 'PNG' },
	webp: { mimeType: 'image/webp', extension: '.webp', label: 'WebP' },
	gif: { mimeType: 'image/gif', extension: '.gif', label: 'GIF' },
	tiff: { mimeType: 'image/tiff', extension: '.tiff', label: 'TIFF' },
	avif: { mimeType: 'image/avif', extension: '.avif', label: 'AVIF' }
});

const MIME_HINTS = new Map([
	['image/jpeg', 'jpeg'],
	['image/jpg', 'jpeg'],
	['image/pjpeg', 'jpeg'],
	['image/png', 'png'],
	['image/webp', 'webp'],
	['image/gif', 'gif'],
	['image/tiff', 'tiff'],
	['image/x-tiff', 'tiff'],
	['image/avif', 'avif'],
	['image/bmp', 'bmp'],
	['image/x-bmp', 'bmp'],
	['image/heic', 'heic'],
	['image/heif', 'heif']
]);

const EXTENSION_HINTS = new Map([
	['.jpg', 'jpeg'],
	['.jpeg', 'jpeg'],
	['.jpe', 'jpeg'],
	['.jfif', 'jpeg'],
	['.png', 'png'],
	['.webp', 'webp'],
	['.gif', 'gif'],
	['.tif', 'tiff'],
	['.tiff', 'tiff'],
	['.avif', 'avif'],
	['.bmp', 'bmp'],
	['.dib', 'bmp'],
	['.heic', 'heic'],
	['.heif', 'heif']
]);

const AVIF_BRANDS = new Set(['avif', 'avis']);
const HEIF_BRANDS = new Set(['heic', 'heix', 'hevc', 'hevx', 'heim', 'heis', 'hevm', 'hevs', 'mif1', 'msf1']);

function saveUploadedImages(files, options) {
	if (!Array.isArray(files) || files.length === 0) throw httpError(400, '至少上传一张图片');
	if (files.length > options.maxImages) throw httpError(400, `单次最多上传 ${options.maxImages} 张图片`);

	const targetDir = path.join(options.uploadDir, options.importId);
	fs.mkdirSync(targetDir, { recursive: true });
	const saved = [];

	try {
		for (const file of files) {
			if (!Buffer.isBuffer(file.bytes) || file.bytes.length === 0) throw httpError(400, '图片内容为空');
			const format = resolveImageFormat(file);

			const id = crypto.randomUUID();
			const storedPath = path.join(targetDir, `${id}${format.extension}`);
			fs.writeFileSync(storedPath, file.bytes, { flag: 'wx' });
			saved.push({
				id,
				originalName: sanitizeName(file.name || `image${format.extension}`),
				storedPath,
				mimeType: format.mimeType,
				sizeBytes: file.bytes.length
			});
		}
		return saved;
	} catch (error) {
		fs.rmSync(targetDir, { recursive: true, force: true });
		throw error;
	}
}

function resolveImageFormat(file) {
	const detected = detectImageFormat(file.bytes);
	if (IMAGE_FORMATS[detected]) return IMAGE_FORMATS[detected];
	if (detected === 'bmp') throw unsupportedDecoderError('BMP');
	if (detected === 'heic' || detected === 'heif') throw unsupportedDecoderError('HEIC/HEIF');

	const hinted = getFormatHint(file);
	if (hinted === 'bmp') throw unsupportedDecoderError('BMP');
	if (hinted === 'heic' || hinted === 'heif') throw unsupportedDecoderError('HEIC/HEIF');
	if (IMAGE_FORMATS[hinted]) {
		throw httpError(415, `图片内容无法识别或已损坏：${sanitizeName(file.name || IMAGE_FORMATS[hinted].label)}`);
	}
	throw httpError(415, `不支持或无法识别的图片格式：${sanitizeName(file.name || file.mimeType || '未知')}`);
}

function detectImageFormat(bytes) {
	if (!Buffer.isBuffer(bytes)) return null;
	if (bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) return 'png';
	if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'jpeg';
	if (bytes.length >= 6 && ['GIF87a', 'GIF89a'].includes(bytes.subarray(0, 6).toString('ascii'))) return 'gif';
	if (bytes.length >= 12 && bytes.subarray(0, 4).toString('ascii') === 'RIFF' && bytes.subarray(8, 12).toString('ascii') === 'WEBP') return 'webp';
	if (hasTiffSignature(bytes)) return 'tiff';
	if (bytes.length >= 2 && bytes.subarray(0, 2).toString('ascii') === 'BM') return 'bmp';

	const brands = readIsoBmffBrands(bytes);
	if (brands.some((brand) => AVIF_BRANDS.has(brand))) return 'avif';
	if (brands.some((brand) => HEIF_BRANDS.has(brand))) return 'heic';
	return null;
}

function hasExpectedImageSignature(bytes, mimeType) {
	return detectImageFormat(bytes) === MIME_HINTS.get(String(mimeType || '').toLowerCase());
}

function hasTiffSignature(bytes) {
	if (bytes.length < 4) return false;
	const signature = bytes.subarray(0, 4).toString('hex');
	return ['49492a00', '4d4d002a', '49492b00', '4d4d002b'].includes(signature);
}

function readIsoBmffBrands(bytes) {
	if (bytes.length < 16 || bytes.subarray(4, 8).toString('ascii') !== 'ftyp') return [];
	const declaredSize = bytes.readUInt32BE(0);
	const boxEnd = declaredSize >= 16 ? Math.min(declaredSize, bytes.length) : bytes.length;
	const brands = [bytes.subarray(8, 12).toString('ascii')];
	for (let offset = 16; offset + 4 <= boxEnd; offset += 4) brands.push(bytes.subarray(offset, offset + 4).toString('ascii'));
	return brands;
}

function getFormatHint(file) {
	const extension = path.extname(String(file.name || '')).toLowerCase();
	return EXTENSION_HINTS.get(extension) || MIME_HINTS.get(String(file.mimeType || '').toLowerCase()) || null;
}

function unsupportedDecoderError(label) {
	return httpError(415, `当前服务器的图片解码器不支持 ${label}，请先转换为 JPG、PNG、WebP、GIF、TIFF 或 AVIF`);
}

function sanitizeName(value) {
	const name = path.basename(String(value || 'image')).replace(/[<>:"/\\|?*\x00-\x1F]/g, '_').trim();
	return name.slice(0, 160) || 'image';
}

function httpError(status, message) {
	const error = new Error(message);
	error.status = status;
	return error;
}

module.exports = { saveUploadedImages, detectImageFormat, hasExpectedImageSignature };

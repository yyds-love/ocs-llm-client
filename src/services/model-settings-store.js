const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const MASK = '********';
const ENCRYPTION_PREFIX = 'enc:v1';

class ModelSettingsStore {
	constructor(options) {
		this.dataDir = options.dataDir;
		this.settingsPath = path.join(this.dataDir, 'model-settings.json');
		this.keyPath = path.join(this.dataDir, 'model-settings.key');
		this.defaults = sanitizeSettings(options.defaults || {});
		this.current = null;
	}

	load() {
		if (this.current) return { ...this.current };
		const stored = readJson(this.settingsPath, {});
		const decrypted = { ...stored };
		if (stored.visionTimeoutMs === 300000 && !Object.hasOwn(stored, 'visionRetryBaseMs')) {
			decrypted.visionTimeoutMs = 0;
		}
		if (stored.encryptedApiKey) decrypted.apiKey = this.decrypt(stored.encryptedApiKey);
		if (stored.encryptedVisionApiKey) decrypted.visionApiKey = this.decrypt(stored.encryptedVisionApiKey);
		delete decrypted.encryptedApiKey;
		delete decrypted.encryptedVisionApiKey;
		this.current = sanitizeSettings({ ...this.defaults, ...decrypted });
		return { ...this.current };
	}

	getMasked() {
		return maskSettings(this.load());
	}

	preview(input = {}) {
		const current = this.load();
		return sanitizeSettings(mergeInput(current, input));
	}

	save(input = {}) {
		const next = this.preview(input);
		const stored = { ...next };
		stored.encryptedApiKey = next.apiKey ? this.encrypt(next.apiKey) : '';
		stored.encryptedVisionApiKey = next.visionApiKey ? this.encrypt(next.visionApiKey) : '';
		delete stored.apiKey;
		delete stored.visionApiKey;
		writeJsonAtomic(this.settingsPath, stored);
		this.current = next;
		return { ...next };
	}

	encrypt(value) {
		const key = this.loadKey();
		const iv = crypto.randomBytes(12);
		const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
		const encrypted = Buffer.concat([cipher.update(String(value), 'utf8'), cipher.final()]);
		return [ENCRYPTION_PREFIX, iv.toString('base64'), cipher.getAuthTag().toString('base64'), encrypted.toString('base64')].join(':');
	}

	decrypt(value) {
		const parts = String(value || '').split(':');
		if (parts.length !== 5 || `${parts[0]}:${parts[1]}` !== ENCRYPTION_PREFIX) return '';
		try {
			const decipher = crypto.createDecipheriv('aes-256-gcm', this.loadKey(), Buffer.from(parts[2], 'base64'));
			decipher.setAuthTag(Buffer.from(parts[3], 'base64'));
			return Buffer.concat([decipher.update(Buffer.from(parts[4], 'base64')), decipher.final()]).toString('utf8');
		} catch {
			return '';
		}
	}

	loadKey() {
		fs.mkdirSync(this.dataDir, { recursive: true });
		try {
			const existing = Buffer.from(fs.readFileSync(this.keyPath, 'utf8').trim(), 'base64');
			if (existing.length === 32) return existing;
		} catch {
			// Generate the machine-local key below.
		}
		const key = crypto.randomBytes(32);
		fs.writeFileSync(this.keyPath, key.toString('base64'), { encoding: 'utf8', mode: 0o600 });
		return key;
	}
}

function mergeInput(current, input) {
	const next = { ...current };
	for (const key of Object.keys(current)) {
		if (!Object.hasOwn(input, key)) continue;
		if ((key === 'apiKey' || key === 'visionApiKey') && input[key] === MASK) continue;
		next[key] = input[key];
	}
	return next;
}

function sanitizeSettings(input) {
	const next = { ...input };
	next.baseURL = normalizeEndpoint(next.baseURL, '文本模型 URL');
	next.apiKey = String(next.apiKey || '').trim();
	next.model = String(next.model || '').trim();
	next.temperature = clampNumber(next.temperature, 0, 2, 0);
	next.timeoutMs = clampInteger(next.timeoutMs, 5000, 180000, 60000);
	next.maxRetries = clampInteger(next.maxRetries, 0, 3, 1);
	next.useJsonResponseFormat = next.useJsonResponseFormat !== false;
	next.autoVisionEnabled = next.autoVisionEnabled !== false;
	next.visionBaseURL = normalizeEndpoint(next.visionBaseURL, '视觉模型 URL', true);
	next.visionApiKey = String(next.visionApiKey || '').trim();
	next.visionModel = String(next.visionModel || '').trim();
	next.visionUseJsonResponseFormat = next.visionUseJsonResponseFormat !== false;
	next.visionMaxImages = clampInteger(next.visionMaxImages, 1, 8, 4);
	next.visionTimeoutMs = clampInteger(next.visionTimeoutMs, 0, 900000, 0);
	next.visionConnectTimeoutMs = clampInteger(next.visionConnectTimeoutMs, 1000, 120000, 15000);
	next.visionMaxRetries = clampInteger(next.visionMaxRetries, 0, 5, 2);
	next.visionRetryBaseMs = clampInteger(next.visionRetryBaseMs, 0, 60000, 2000);
	next.accuracyGuardEnabled = next.accuracyGuardEnabled !== false;
	next.blockLowConfidence = next.blockLowConfidence !== false;
	next.minConfidence = clampNumber(next.minConfidence, 0, 1, 0.75);
	return next;
}

function normalizeEndpoint(value, label, optional = false) {
	const text = String(value || '').trim().replace(/\/+$/, '');
	if (!text && optional) return '';
	if (!text) throw new Error(`${label}不能为空`);
	let url;
	try {
		url = new URL(text);
	} catch {
		throw new Error(`${label}格式错误`);
	}
	if (!['http:', 'https:'].includes(url.protocol)) throw new Error(`${label}只支持 HTTP 或 HTTPS`);
	if (url.protocol === 'http:' && !isLocalOrPrivateHost(url.hostname)) {
		throw new Error(`${label}使用公网地址时必须启用 HTTPS`);
	}
	return text;
}

function isLocalOrPrivateHost(hostname) {
	return (
		hostname === 'localhost' ||
		hostname === '::1' ||
		/^127\./.test(hostname) ||
		/^10\./.test(hostname) ||
		/^192\.168\./.test(hostname) ||
		/^172\.(?:1[6-9]|2\d|3[01])\./.test(hostname)
	);
}

function maskSettings(settings) {
	return {
		baseURL: settings.baseURL,
		apiKey: settings.apiKey ? MASK : '',
		model: settings.model,
		temperature: settings.temperature,
		timeoutMs: settings.timeoutMs,
		maxRetries: settings.maxRetries,
		useJsonResponseFormat: settings.useJsonResponseFormat,
		autoVisionEnabled: settings.autoVisionEnabled,
		visionBaseURL: settings.visionBaseURL,
		visionApiKey: settings.visionApiKey ? MASK : '',
		visionModel: settings.visionModel,
		visionUseJsonResponseFormat: settings.visionUseJsonResponseFormat,
		visionMaxImages: settings.visionMaxImages,
		visionTimeoutMs: settings.visionTimeoutMs,
		visionConnectTimeoutMs: settings.visionConnectTimeoutMs,
		visionMaxRetries: settings.visionMaxRetries,
		visionRetryBaseMs: settings.visionRetryBaseMs,
		accuracyGuardEnabled: settings.accuracyGuardEnabled,
		blockLowConfidence: settings.blockLowConfidence,
		minConfidence: settings.minConfidence,
		textConfigured: Boolean(settings.baseURL && settings.apiKey && settings.model),
		visionConfigured: Boolean(
			(settings.visionBaseURL || settings.baseURL) &&
			(settings.visionApiKey || settings.apiKey) &&
			(settings.visionModel || settings.model)
		)
	};
}

function readJson(filePath, fallback) {
	try {
		return JSON.parse(fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, ''));
	} catch {
		return fallback;
	}
}

function writeJsonAtomic(filePath, value) {
	fs.mkdirSync(path.dirname(filePath), { recursive: true });
	const temporary = `${filePath}.${process.pid}.tmp`;
	fs.writeFileSync(temporary, JSON.stringify(value, null, 2), { encoding: 'utf8', mode: 0o600 });
	fs.renameSync(temporary, filePath);
}

function clampInteger(value, min, max, fallback) {
	const parsed = Number.parseInt(value, 10);
	return Number.isFinite(parsed) ? Math.min(max, Math.max(min, parsed)) : fallback;
}

function clampNumber(value, min, max, fallback) {
	const parsed = Number(value);
	return Number.isFinite(parsed) ? Math.min(max, Math.max(min, parsed)) : fallback;
}

module.exports = { ModelSettingsStore, maskSettings, sanitizeSettings, MASK };

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DEFAULT_CONFIG } = require('./default-config');

const dataDir = process.env.OCS_LLM_CLIENT_DATA_DIR || getDefaultDataDir();
const configPath = path.join(dataDir, 'config.json');
const cachePath = path.join(dataDir, 'cache.json');
const secretPath = path.join(dataDir, 'secret.key');
const ENCRYPTION_PREFIX = 'enc:v1';
const CACHE_WRITE_DELAY_MS = 1200;
let configMemoryCache;
let answerMemoryCache;
let cacheDirty = false;
let cacheWriteTimer;

function getDefaultDataDir() {
	if (process.versions.electron) {
		const base = process.env.APPDATA || process.env.LOCALAPPDATA || process.cwd();
		return path.join(base, 'OCS LLM Client');
	}
	return path.join(process.cwd(), 'data');
}

function ensureDataDir() {
	fs.mkdirSync(dataDir, { recursive: true });
}

function readJson(filePath, fallback) {
	try {
		const text = fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '');
		return JSON.parse(text);
	} catch {
		return fallback;
	}
}

function writeJson(filePath, value) {
	ensureDataDir();
	const tempPath = `${filePath}.tmp`;
	fs.writeFileSync(tempPath, JSON.stringify(value, null, 2), 'utf8');
	fs.renameSync(tempPath, filePath);
}

function normalizeConfig(config) {
	const next = { ...DEFAULT_CONFIG, ...(config || {}) };
	next.port = clampInteger(next.port, 1024, 65535, DEFAULT_CONFIG.port);
	next.temperature = clampNumber(next.temperature, 0, 2, DEFAULT_CONFIG.temperature);
	next.timeoutMs = clampInteger(next.timeoutMs, 5000, 180000, DEFAULT_CONFIG.timeoutMs);
	next.maxRetries = clampInteger(next.maxRetries, 0, 3, DEFAULT_CONFIG.maxRetries);
	next.maxCacheItems = clampInteger(next.maxCacheItems, 50, 5000, DEFAULT_CONFIG.maxCacheItems);
	next.baseURL = String(next.baseURL || DEFAULT_CONFIG.baseURL).trim().replace(/\/+$/, '');
	next.apiKey = String(next.apiKey || '').trim();
	next.model = String(next.model || DEFAULT_CONFIG.model).trim();
	next.visionBaseURL = String(next.visionBaseURL || '').trim().replace(/\/+$/, '');
	next.visionApiKey = String(next.visionApiKey || '').trim();
	next.visionModel = String(next.visionModel || '').trim();
	next.systemPrompt = String(next.systemPrompt || DEFAULT_CONFIG.systemPrompt);
	next.cacheEnabled = Boolean(next.cacheEnabled);
	next.useJsonResponseFormat = Boolean(next.useJsonResponseFormat);
	next.autoVisionEnabled = Boolean(next.autoVisionEnabled);
	next.visionUseJsonResponseFormat = Boolean(next.visionUseJsonResponseFormat);
	next.visionMaxImages = clampInteger(next.visionMaxImages, 1, 8, DEFAULT_CONFIG.visionMaxImages);
	next.accuracyGuardEnabled = Boolean(next.accuracyGuardEnabled);
	next.blockLowConfidence = Boolean(next.blockLowConfidence);
	next.minConfidence = clampNumber(next.minConfidence, 0, 1, DEFAULT_CONFIG.minConfidence);
	next.validateReaderAnswerCount = Boolean(next.validateReaderAnswerCount);
	next.validateCompletionAnswerCount = Boolean(next.validateCompletionAnswerCount);
	next.reviewEnabled = Boolean(next.reviewEnabled);
	next.reviewAllAnswers = Boolean(next.reviewAllAnswers);
	next.blockedAnswerPolicy = normalizeBlockedAnswerPolicy(next.blockedAnswerPolicy);
	next.localAdminToken = normalizeToken(next.localAdminToken);
	delete next.encryptedApiKey;
	delete next.encryptedVisionApiKey;
	delete next.__sensitiveDecryptFailed;
	return next;
}

function normalizeToken(value) {
	const token = String(value || '').trim();
	return /^[a-f0-9]{64}$/i.test(token) ? token : crypto.randomBytes(32).toString('hex');
}

function normalizeBlockedAnswerPolicy(value) {
	const policy = String(value || DEFAULT_CONFIG.blockedAnswerPolicy);
	return ['block', 'prefer_primary', 'prefer_review'].includes(policy) ? policy : DEFAULT_CONFIG.blockedAnswerPolicy;
}

function clampInteger(value, min, max, fallback) {
	const parsed = Number.parseInt(value, 10);
	if (!Number.isFinite(parsed)) return fallback;
	return Math.min(max, Math.max(min, parsed));
}

function clampNumber(value, min, max, fallback) {
	const parsed = Number(value);
	if (!Number.isFinite(parsed)) return fallback;
	return Math.min(max, Math.max(min, parsed));
}

function loadConfig() {
	ensureDataDir();
	if (!configMemoryCache) {
		const rawConfig = readJson(configPath, {});
		const readableConfig = decryptSensitiveConfig(rawConfig);
		const sensitiveDecryptFailed = readableConfig.__sensitiveDecryptFailed;
		configMemoryCache = normalizeConfig(readableConfig);
		if (!sensitiveDecryptFailed && shouldRewriteStoredConfig(rawConfig, configMemoryCache)) {
			writeStoredConfig(configMemoryCache);
		}
	}
	return { ...configMemoryCache };
}

function saveConfig(config) {
	const next = normalizeConfig({ ...loadConfig(), ...config });
	configMemoryCache = next;
	writeStoredConfig(next);
	return { ...next };
}

function shouldRewriteStoredConfig(rawConfig, config) {
	return (
		rawConfig.localAdminToken !== config.localAdminToken ||
		Boolean(String(rawConfig.apiKey || '').trim()) ||
		Boolean(String(rawConfig.visionApiKey || '').trim())
	);
}

function writeStoredConfig(config) {
	writeJson(configPath, encryptSensitiveConfig(config));
}

function encryptSensitiveConfig(config) {
	const stored = { ...config };
	stored.encryptedApiKey = stored.apiKey ? encryptSecret(stored.apiKey) : '';
	stored.encryptedVisionApiKey = stored.visionApiKey ? encryptSecret(stored.visionApiKey) : '';
	stored.apiKey = '';
	stored.visionApiKey = '';
	return stored;
}

function decryptSensitiveConfig(config) {
	const next = { ...(config || {}) };
	if (next.encryptedApiKey) {
		try {
			next.apiKey = decryptSecret(next.encryptedApiKey);
		} catch {
			next.apiKey = '';
			next.__sensitiveDecryptFailed = true;
		}
	}
	if (next.encryptedVisionApiKey) {
		try {
			next.visionApiKey = decryptSecret(next.encryptedVisionApiKey);
		} catch {
			next.visionApiKey = '';
			next.__sensitiveDecryptFailed = true;
		}
	}
	return next;
}

function encryptSecret(value) {
	const secret = loadStorageSecret();
	const iv = crypto.randomBytes(12);
	const cipher = crypto.createCipheriv('aes-256-gcm', secret, iv);
	const encrypted = Buffer.concat([cipher.update(String(value), 'utf8'), cipher.final()]);
	const tag = cipher.getAuthTag();
	return [ENCRYPTION_PREFIX, iv.toString('base64'), tag.toString('base64'), encrypted.toString('base64')].join(':');
}

function decryptSecret(value) {
	const parts = String(value || '').split(':');
	if (parts.length !== 5 || `${parts[0]}:${parts[1]}` !== ENCRYPTION_PREFIX) {
		return '';
	}
	const [, , ivText, tagText, encryptedText] = parts;
	const decipher = crypto.createDecipheriv('aes-256-gcm', loadStorageSecret(), Buffer.from(ivText, 'base64'));
	decipher.setAuthTag(Buffer.from(tagText, 'base64'));
	return Buffer.concat([decipher.update(Buffer.from(encryptedText, 'base64')), decipher.final()]).toString('utf8');
}

function loadStorageSecret() {
	ensureDataDir();
	try {
		const existing = Buffer.from(fs.readFileSync(secretPath, 'utf8').trim(), 'base64');
		if (existing.length === 32) return existing;
	} catch {
		// Generate a new machine-local secret below.
	}
	const secret = crypto.randomBytes(32);
	fs.writeFileSync(secretPath, secret.toString('base64'), { encoding: 'utf8', mode: 0o600 });
	return secret;
}

function loadCache() {
	if (!answerMemoryCache) {
		const cache = readJson(cachePath, {});
		answerMemoryCache = cache && typeof cache === 'object' ? cache : {};
	}
	return answerMemoryCache;
}

function saveCache(cache, options = {}) {
	answerMemoryCache = cache && typeof cache === 'object' ? cache : {};
	cacheDirty = true;
	if (options.immediate) {
		flushCache();
		return;
	}
	scheduleCacheWrite();
}

function scheduleCacheWrite() {
	if (cacheWriteTimer) return;
	cacheWriteTimer = setTimeout(() => {
		cacheWriteTimer = null;
		flushCache();
	}, CACHE_WRITE_DELAY_MS);
	if (typeof cacheWriteTimer.unref === 'function') {
		cacheWriteTimer.unref();
	}
}

function flushCache() {
	if (cacheWriteTimer) {
		clearTimeout(cacheWriteTimer);
		cacheWriteTimer = null;
	}
	if (!cacheDirty) return false;
	writeJson(cachePath, answerMemoryCache || {});
	cacheDirty = false;
	return true;
}

function getCacheStats() {
	const cache = loadCache();
	const items = Object.values(cache);
	return {
		count: items.length,
		latestUpdatedAt: items
			.map((item) => item.updatedAt || item.createdAt)
			.filter(Boolean)
			.sort()
			.at(-1)
	};
}

function setCacheItem(cache, key, value, maxItems) {
	const next = cache && typeof cache === 'object' ? cache : {};
	next[key] = {
		...value,
		createdAt: next[key]?.createdAt || new Date().toISOString(),
		updatedAt: new Date().toISOString()
	};
	const entries = Object.entries(next);
	if (entries.length > maxItems) {
		entries
			.sort((a, b) => new Date(a[1].updatedAt || a[1].createdAt || 0) - new Date(b[1].updatedAt || b[1].createdAt || 0))
			.slice(0, entries.length - maxItems)
			.forEach(([oldKey]) => delete next[oldKey]);
	}
	return next;
}

module.exports = {
	dataDir,
	configPath,
	cachePath,
	secretPath,
	loadConfig,
	saveConfig,
	loadCache,
	saveCache,
	flushCache,
	getCacheStats,
	setCacheItem
};

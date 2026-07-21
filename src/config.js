const path = require('node:path');
const { DEFAULT_CONFIG } = require('./lib/default-config');

const dataDir = path.resolve(process.env.QUESTION_BANK_DATA_DIR || path.join(process.cwd(), 'data'));

const config = Object.freeze({
	host: String(process.env.HOST || '127.0.0.1'),
	port: readInteger('PORT', 32145, 1024, 65535),
	dataDir,
	databasePath: path.join(dataDir, 'question-bank.sqlite'),
	uploadDir: path.join(dataDir, 'uploads'),
	maxRequestBytes: readInteger('MAX_REQUEST_BYTES', 30 * 1024 * 1024, 1024, 100 * 1024 * 1024),
	maxImagesPerImport: readInteger('MAX_IMAGES_PER_IMPORT', 20, 1, 100),
	searchLimit: readInteger('SEARCH_LIMIT', 10, 1, 50),
	searchAnswerThreshold: readNumber('SEARCH_ANSWER_THRESHOLD', 0.86, 0.5, 1),
	apiToken: String(process.env.API_TOKEN || '').trim(),
	allowedOrigins: String(process.env.ALLOWED_ORIGINS || '')
		.split(',')
		.map((value) => value.trim())
		.filter(Boolean),
	model: {
		...DEFAULT_CONFIG,
		baseURL: String(process.env.LLM_BASE_URL || DEFAULT_CONFIG.baseURL).replace(/\/+$/, ''),
		apiKey: String(process.env.LLM_API_KEY || ''),
		model: String(process.env.LLM_MODEL || DEFAULT_CONFIG.model),
		visionBaseURL: String(process.env.VISION_BASE_URL || process.env.LLM_BASE_URL || '').replace(/\/+$/, ''),
		visionApiKey: String(process.env.VISION_API_KEY || process.env.LLM_API_KEY || ''),
		visionModel: String(process.env.VISION_MODEL || ''),
		visionTimeoutMs: readInteger('VISION_TIMEOUT_MS', DEFAULT_CONFIG.visionTimeoutMs, 0, 900000),
		visionConnectTimeoutMs: readInteger('VISION_CONNECT_TIMEOUT_MS', DEFAULT_CONFIG.visionConnectTimeoutMs, 1000, 120000),
		visionMaxRetries: readInteger('VISION_MAX_RETRIES', DEFAULT_CONFIG.visionMaxRetries, 0, 5),
		visionRetryBaseMs: readInteger('VISION_RETRY_BASE_MS', DEFAULT_CONFIG.visionRetryBaseMs, 0, 60000),
		reviewEnabled: false,
		reviewAllAnswers: false
	}
});

function readInteger(name, fallback, min, max) {
	const value = Number.parseInt(process.env[name], 10);
	return Number.isFinite(value) ? Math.min(max, Math.max(min, value)) : fallback;
}

function readNumber(name, fallback, min, max) {
	const value = Number(process.env[name]);
	return Number.isFinite(value) ? Math.min(max, Math.max(min, value)) : fallback;
}

module.exports = { config };

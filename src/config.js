const path = require('node:path');
const { DEFAULT_CONFIG } = require('./lib/default-config');

const dataDir = path.resolve(process.env.QUESTION_BANK_DATA_DIR || path.join(process.cwd(), 'data'));

const config = Object.freeze({
	host: String(process.env.HOST || '127.0.0.1'),
	port: readInteger('PORT', 32145, 1024, 65535),
	dataDir,
	databasePath: path.join(dataDir, 'question-bank.sqlite'),
	uploadDir: path.join(dataDir, 'uploads'),
	bundleDir: path.resolve(process.env.APP_BUNDLE_DIR || path.join(process.cwd(), 'bundles')),
	maxRequestBytes: readInteger('MAX_REQUEST_BYTES', 30 * 1024 * 1024, 1024, 100 * 1024 * 1024),
	maxImagesPerImport: readInteger('MAX_IMAGES_PER_IMPORT', 20, 1, 100),
	maxFilesPerImport: readInteger('MAX_FILES_PER_IMPORT', 24, 1, 100),
	maxFileBytes: readInteger('MAX_IMPORT_FILE_BYTES', 12 * 1024 * 1024, 1024, 50 * 1024 * 1024),
	maxOfficeExpandedBytes: readInteger('MAX_OFFICE_EXPANDED_BYTES', 64 * 1024 * 1024, 1024 * 1024, 256 * 1024 * 1024),
	maxOfficeArchiveEntries: readInteger('MAX_OFFICE_ARCHIVE_ENTRIES', 2000, 100, 20000),
	maxDocumentQuestions: readInteger('MAX_DOCUMENT_QUESTIONS', 5000, 100, 50000),
	maxEmbeddedImages: readInteger('MAX_EMBEDDED_IMAGES', 100, 1, 500),
	completedImportRetentionDays: readInteger('COMPLETED_IMPORT_RETENTION_DAYS', 7, 1, 3650),
	reviewImportRetentionDays: readInteger('REVIEW_IMPORT_RETENTION_DAYS', 30, 1, 3650),
	documentParseTimeoutMs: readInteger('DOCUMENT_PARSE_TIMEOUT_MS', 30000, 1000, 120000),
	documentExtractTimeoutMs: readInteger('DOCUMENT_EXTRACT_TIMEOUT_MS', 60000, 5000, 180000),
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

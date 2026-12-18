const { config } = require('./config');
const { openDatabase } = require('./db/database');
const { ImportRepository } = require('./db/import-repository');
const { QuestionRepository } = require('./db/question-repository');
const { AnswerAttemptRepository } = require('./db/answer-attempt-repository');
const { createApiServer } = require('./http/api-server');
const { ImportProcessor } = require('./services/import-processor');
const { ImportResultService } = require('./services/import-result-service');
const { ModelSettingsStore } = require('./services/model-settings-store');
const { QuestionService } = require('./services/question-service');
const { AppBundleStore } = require('./services/app-bundle-store');
const { ImportRetentionService } = require('./services/import-retention-service');
const path = require('node:path');

if (!isLoopbackHost(config.host) && !config.apiToken) {
	throw new Error('监听非本机地址时必须设置 API_TOKEN');
}

const database = openDatabase(config.databasePath);
const modelSettings = new ModelSettingsStore({ dataDir: config.dataDir, defaults: config.model });
Object.assign(config.model, modelSettings.load());
const questions = new QuestionRepository(database);
const answerAttempts = new AnswerAttemptRepository(database);
const imports = new ImportRepository(database);
const importRetention = new ImportRetentionService({
	imports,
	uploadDir: config.uploadDir,
	completedDays: config.completedImportRetentionDays,
	reviewDays: config.reviewImportRetentionDays
});
const questionService = new QuestionService({
	questions,
	answerAttempts,
	modelConfig: config.model,
	searchAnswerThreshold: config.searchAnswerThreshold
});
const importProcessor = new ImportProcessor({
	imports,
	questions,
	modelConfig: config.model,
	documentConfig: {
		uploadDir: config.uploadDir,
		parseTimeoutMs: config.documentParseTimeoutMs,
		extractTimeoutMs: config.documentExtractTimeoutMs,
		maxFileBytes: config.maxFileBytes,
		maxArchiveEntries: config.maxOfficeArchiveEntries,
		maxExpandedBytes: config.maxOfficeExpandedBytes,
		maxQuestions: config.maxDocumentQuestions,
		maxEmbeddedImages: config.maxEmbeddedImages
	}
});
const importResults = new ImportResultService({ imports, questions, questionService });
const appBundles = new AppBundleStore({ bundleDir: config.bundleDir });
const server = createApiServer({
	config,
	database,
	questions,
	imports,
	questionService,
	importProcessor,
	importResults,
	modelSettings,
	appBundles,
	modelConfig: config.model,
	staticDir: path.join(__dirname, '..', 'web')
});

server.listen(config.port, config.host, () => {
	console.log(`Question bank API listening on http://${config.host}:${config.port}`);
	console.log(`SQLite database: ${config.databasePath}`);
	cleanupImportFiles();
	const resumed = importProcessor.resumePending();
	if (resumed.length) console.log(`Resumed ${resumed.length} pending import task(s)`);
	const cleanupTimer = setInterval(cleanupImportFiles, 24 * 60 * 60 * 1000);
	cleanupTimer.unref();
});

server.on('error', (error) => {
	console.error(`Question bank API failed to start: ${error.message}`);
	process.exitCode = 1;
});

for (const signal of ['SIGINT', 'SIGTERM']) {
	process.once(signal, () => {
		server.close(() => {
			database.close();
			process.exit(signal === 'SIGINT' ? 130 : 143);
		});
	});
}

function isLoopbackHost(host) {
	return ['127.0.0.1', 'localhost', '::1'].includes(String(host).toLowerCase());
}

function cleanupImportFiles() {
	try {
		const result = importRetention.cleanup();
		if (result.filesRemoved) console.log(`Removed ${result.filesRemoved} expired import source file(s)`);
		if (result.errors) console.error(`Could not remove ${result.errors} expired import source file(s)`);
	} catch (error) {
		console.error(`Import source cleanup failed: ${error.message}`);
	}
}

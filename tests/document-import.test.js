const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { openDatabase } = require('../src/db/database');
const { ImportRepository } = require('../src/db/import-repository');
const { QuestionRepository } = require('../src/db/question-repository');
const { QuestionService } = require('../src/services/question-service');
const { ImportProcessor } = require('../src/services/import-processor');
const { ImportResultService } = require('../src/services/import-result-service');
const { ModelSettingsStore } = require('../src/services/model-settings-store');
const { AppBundleStore } = require('../src/services/app-bundle-store');
const { ImportRetentionService } = require('../src/services/import-retention-service');
const { createApiServer } = require('../src/http/api-server');

test('CSV import uses the real parser and sends missing answers to review without a model', async (context) => {
	const state = createContext(context);
	const csv = createFile(state, 'questions.csv', 'question,answer\nWhat is the first question?,correct\nWhat is the unanswered question?,\n', 'csv');
	const job = state.imports.createFiles([csv], 'upload', 'csv-no-model');
	await state.processor.process(job.id);
	const results = state.results.get(job.id);

	assert.equal(state.questions.count(), 1);
	assert.equal(results.summary.saved, 1);
	assert.equal(results.summary.pendingReview, 1);
	assert.equal(results.items.find((item) => item.question.includes('unanswered')).answerSource, 'unknown');
	assert.equal(state.imports.getById(job.id).status, 'needs_review');
});

test('document answer conflicts preserve the existing question and retain source evidence', async (context) => {
	const state = createContext(context);
	state.questions.upsert({ question: 'What is the conflicting question?', type: 'completion', answer: 'old answer' });
	const csv = createFile(state, 'conflict.csv', 'question,answer\nWhat is the conflicting question?,new answer\n', 'csv');
	const job = state.imports.createFiles([csv], 'upload', 'csv-conflict');
	await state.processor.process(job.id);

	assert.equal(state.questions.count(), 1);
	assert.equal(state.questions.findExact({ question: 'What is the conflicting question?', type: 'completion' }).answer, 'old answer');
	const items = state.results.get(job.id).items;
	assert.equal(items.length, 1, JSON.stringify({ job: state.imports.getById(job.id), units: state.imports.listDocumentUnits(csv.id), items }));
	const [item] = items;
	assert.equal(item.status, 'pending_review');
	assert.equal(item.answerConflict, true);
	assert.equal(item.source.fileName, 'conflict.csv');
	assert.match(item.source.evidence, /new answer/);
});

test('document extraction saves multiple verified candidates from one source unit', async (context) => {
	const candidates = documentCandidates();
	const state = createContext(context, { parseDocument: async () => parsedQuestionUnit(candidates, true) });
	state.modelConfig.apiKey = 'text-test-key';
	const extractionCalls = [];
	state.processor.extractDocumentQuestions = async (units) => {
		extractionCalls.push(units.map((unit) => unit.id));
		return new Map([[units[0].id, candidates]]);
	};
	const file = createFile(state, 'multiple.docx', 'document bytes', 'docx');
	const job = state.imports.createFiles([file], 'upload', 'document-multiple-candidates');
	await state.processor.process(job.id);

	const [unit] = state.imports.listDocumentUnits(file.id);
	const results = state.results.get(job.id);
	assert.deepEqual(extractionCalls, [[unit.id]]);
	assert.equal(unit.status, 'completed');
	assert.equal(unit.result.length, 2);
	assert.equal(state.questions.count(), 2);
	assert.equal(results.summary.saved, 2);
	assert.equal(state.imports.getById(job.id).status, 'completed');
	for (const candidate of candidates) {
		const item = results.items.find((result) => result.question === candidate.question);
		assert.equal(item.status, 'saved');
		assert.equal(item.answer, candidate.answer);
		assert.equal(item.answerSource, 'document');
		assert.equal(item.answerEvidence, candidate.answerEvidence);
		assert.ok(item.source.evidence.includes(candidate.answerEvidence));
		assert.equal(item.source.fileName, file.originalName);
	}
});

test('AI answer completion is opt-in, uses text-only input and keeps answers pending review', async (context) => {
	const candidate = { question: 'What is the missing document answer?', type: 'completion', options: [], answer: '', confidence: 0.95, imageUrls: ['https://untrusted.example/question.png'] };
	const state = createContext(context, { parseDocument: async () => parsedQuestionUnit([candidate]) });
	Object.assign(state.modelConfig, { apiKey: 'text-test-key', autoVisionEnabled: true });
	const calls = [];
	state.processor.askLLM = async (config, payload, options) => {
		calls.push({ config, payload, options });
		return { answer: 'generated-answer', confidence: 0.95 };
	};
	const defaultFile = createFile(state, 'default.docx', 'document bytes', 'docx');
	const defaultJob = state.imports.createFiles([defaultFile], 'upload', 'default-no-ai-fill');
	await state.processor.process(defaultJob.id);
	assert.equal(calls.length, 0);
	assert.equal(state.results.get(defaultJob.id).items[0].answerSource, 'unknown');
	assert.equal(state.results.get(defaultJob.id).items[0].proposedAnswer, '');

	const enabledFile = createFile(state, 'enabled.docx', 'document bytes', 'docx');
	const enabledJob = state.imports.createFiles([enabledFile], 'upload', 'explicit-ai-fill', { aiFillAnswers: true });
	await state.processor.process(enabledJob.id);
	const [item] = state.results.get(enabledJob.id).items;
	assert.equal(calls.length, 1);
	assert.equal(calls[0].config.autoVisionEnabled, false);
	assert.equal(state.modelConfig.autoVisionEnabled, true);
	assert.deepEqual(calls[0].payload.imageUrls, []);
	assert.equal(calls[0].payload.question, candidate.question);
	assert.ok(calls[0].options.signal instanceof AbortSignal);
	assert.equal(calls[0].options.signal.aborted, false);
	assert.equal(item.answer, '');
	assert.equal(item.proposedAnswer, 'generated-answer');
	assert.equal(item.answerSource, 'ai');
	assert.equal(item.status, 'pending_review');
	assert.equal(state.questions.count(), 0);
	assert.equal(state.imports.getById(enabledJob.id).status, 'needs_review');
});

test('saving the second candidate in one unit rolls back every question, link and result', async (context) => {
	const candidates = documentCandidates();
	const state = createContext(context, { parseDocument: async () => parsedQuestionUnit(candidates) });
	const file = createFile(state, 'unit-rollback.docx', 'document bytes', 'docx');
	const job = state.imports.createFiles([file], 'upload', 'document-unit-rollback');
	const upsert = state.questions.upsert.bind(state.questions);
	let writes = 0;
	let countsBeforeFailure;
	state.questions.upsert = (question) => {
		const saved = upsert(question);
		writes += 1;
		if (writes === 2) {
			countsBeforeFailure = {
				questions: state.questions.count(),
				links: Number(state.database.prepare('SELECT COUNT(*) AS count FROM import_questions WHERE import_id = ?').get(job.id).count)
			};
			throw new Error('simulated failure after saving second document candidate');
		}
		return saved;
	};
	await state.processor.process(job.id);

	assert.deepEqual(countsBeforeFailure, { questions: 2, links: 1 });
	assert.equal(state.questions.count(), 0);
	assert.equal(Number(state.database.prepare('SELECT COUNT(*) AS count FROM import_questions WHERE import_id = ?').get(job.id).count), 0);
	assert.equal(Number(state.database.prepare('SELECT COUNT(*) AS count FROM import_results WHERE import_id = ?').get(job.id).count), 0);
	const [failedUnit] = state.imports.listDocumentUnits(file.id);
	assert.equal(failedUnit.status, 'failed');
	assert.equal(failedUnit.result, null);
	assert.match(failedUnit.error, /second document candidate/);
	assert.equal(state.results.get(job.id).items.length, 0);

	state.questions.upsert = upsert;
	await state.processor.process(job.id);
	assert.equal(state.questions.count(), 2);
	assert.equal(state.results.get(job.id).summary.saved, 2);
	assert.equal(state.imports.getById(job.id).status, 'completed');
});

test('resuming a waiting unit preserves a manually confirmed candidate and fills only its sibling', async (context) => {
	const candidates = [
		{ question: 'What is the first manually confirmed answer?', type: 'completion', options: [], answer: '', confidence: 0.95 },
		{ question: 'What is the second waiting answer?', type: 'completion', options: [], answer: '', confidence: 0.95 }
	];
	const state = createContext(context, { parseDocument: async () => parsedQuestionUnit(candidates) });
	const file = createFile(state, 'preserve-confirmed.docx', 'document bytes', 'docx');
	const job = state.imports.createFiles([file], 'upload', 'document-confirmed-resume', { aiFillAnswers: true });
	await state.processor.process(job.id);
	const first = state.results.get(job.id).items.find((item) => item.question === candidates[0].question);
	const confirmed = state.results.confirm(job.id, { resultId: first.id, question: { answer: 'manual-answer' } });
	assert.equal(confirmed.results.summary.confirmed, 1);
	assert.equal(state.imports.listDocumentUnits(file.id)[0].status, 'waiting_configuration');
	const confirmedQuestionId = confirmed.item.id;

	state.modelConfig.apiKey = 'text-test-key';
	const generatedQuestions = [];
	state.processor.askLLM = async (config, payload) => {
		generatedQuestions.push(payload.question);
		return { answer: 'model-answer', confidence: 0.95 };
	};
	await state.processor.process(job.id);
	const results = state.results.get(job.id);
	const preserved = results.items.find((item) => item.id === first.id);
	const sibling = results.items.find((item) => item.question === candidates[1].question);
	assert.deepEqual(generatedQuestions, [candidates[1].question]);
	assert.equal(preserved.status, 'confirmed');
	assert.equal(preserved.answer, 'manual-answer');
	assert.equal(preserved.proposedAnswer, '');
	assert.equal(preserved.answerSource, 'manual');
	assert.equal(preserved.questionId, confirmedQuestionId);
	assert.equal(state.questions.getById(confirmedQuestionId).answer, 'manual-answer');
	assert.equal(sibling.status, 'pending_review');
	assert.equal(sibling.answer, '');
	assert.equal(sibling.proposedAnswer, 'model-answer');
	assert.equal(sibling.answerSource, 'ai');
	assert.equal(state.questions.count(), 1);
	assert.equal(results.summary.confirmed, 1);
	assert.equal(results.summary.pendingReview, 1);
	assert.equal(state.imports.getById(job.id).status, 'needs_review');
});

test('mixed CSV and ambiguous document keep text results when no model is configured', async (context) => {
	const state = createContext(context, {
		parseDocument: async (filePath, kind) => {
			if (kind === 'csv') return require('../src/services/document-parser').parseDocumentFile(filePath, kind);
			return {
				units: [{
					type: 'paragraph',
					locator: { type: 'paragraph', paragraph: 4 },
					text: 'A document paragraph without a fixed question format',
					candidate: null,
					requiresModel: true,
					warnings: []
				}],
				images: [], warnings: [], encoding: null
			};
		}
	});
	const csv = createFile(state, 'mixed.csv', 'question,answer\nWhat is the mixed import question?,answer\n', 'csv');
	const docx = createFile(state, 'ambiguous.docx', Buffer.from('placeholder'), 'docx');
	const job = state.imports.createFiles([csv, docx], 'upload', 'mixed-import');
	await state.processor.process(job.id);

	const result = state.results.get(job.id);
	assert.ok(result.items.some((item) => item.source.fileName === 'mixed.csv' && item.status === 'saved'));
	assert.ok(result.items.some((item) => item.source.fileName === 'ambiguous.docx' && item.status === 'pending_review'));
	assert.equal(state.imports.getById(job.id).status, 'waiting_configuration');
	assert.equal(state.imports.listDocumentUnits(docx.id)[0].status, 'waiting_configuration');
});

test('a bad document produces partial_failed while valid CSV results remain available', async (context) => {
	const state = createContext(context);
	const csv = createFile(state, 'valid.csv', 'question,answer\nWhat is the valid question?,correct\n', 'csv');
	const bad = createFile(state, 'broken.docx', Buffer.from('not a zip archive'), 'docx');
	const job = state.imports.createFiles([csv, bad], 'upload', 'partial-import');
	await state.processor.process(job.id);

	const updated = state.imports.getById(job.id);
	assert.equal(updated.status, 'partial_failed');
	assert.ok(updated.files.some((file) => file.originalName === 'broken.docx' && file.status === 'failed'));
	assert.ok(state.results.get(job.id).items.some((item) => item.source.fileName === 'valid.csv' && item.status === 'saved'));
});

test('a failed image plan preserves CSV results and still saves another image in the same batch', async (context) => {
	const state = createContext(context);
	configureImagePipeline(state);
	const csv = createFile(state, 'image-batch.csv', 'question,answer\nWhat is the independent CSV question?,correct\n', 'csv');
	const brokenImage = createFile(state, 'broken.png', 'broken image bytes', 'image');
	const validImage = createFile(state, 'valid.png', 'valid image bytes', 'image');
	const plannedImages = [];
	const recognizedImages = [];
	state.processor.planImage = async (image) => {
		plannedImages.push(image.id);
		if (image.id === brokenImage.id) throw new Error('simulated corrupt image during planning');
		return [{ sourceImageId: image.id, region: { index: 0, count: 1 } }];
	};
	state.processor.analyzeImages = async ([image]) => {
		recognizedImages.push(image.sourceImageId);
		return [{ question: '有效图片中的判断题正确吗？', type: 'judgement', options: [], answer: '正确', confidence: 0.95 }];
	};
	const job = state.imports.createFiles([csv, brokenImage, validImage], 'upload', 'mixed-image-plan-failure');
	await state.processor.process(job.id);

	const updated = state.imports.getById(job.id);
	const results = state.results.get(job.id);
	assert.equal(updated.status, 'partial_failed');
	assert.deepEqual(plannedImages.slice().sort(), [brokenImage.id, validImage.id].sort());
	assert.deepEqual(recognizedImages, [validImage.id]);
	assert.equal(updated.files.find((file) => file.id === brokenImage.id).status, 'failed');
	assert.match(updated.files.find((file) => file.id === brokenImage.id).error, /corrupt image/);
	assert.equal(updated.files.find((file) => file.id === validImage.id).status, 'completed');
	assert.equal(updated.files.find((file) => file.id === csv.id).status, 'completed');
	assert.equal(state.questions.count(), 2);
	assert.equal(results.summary.saved, 2);
	assert.equal(results.summary.pendingReview, 0);
	assert.ok(results.items.some((item) => item.source.fileName === csv.originalName && item.status === 'saved'));
	assert.ok(results.items.some((item) => item.source.fileName === validImage.originalName && item.status === 'saved'));
	assert.equal(results.items.some((item) => item.source.fileName === brokenImage.originalName), false);
});

test('mixed CSV and image import resumes waiting images after vision is configured', async (context) => {
	const state = createContext(context);
	const csv = createFile(state, 'waiting.csv', 'question,answer\nWhat is the waiting batch CSV question?,correct\n', 'csv');
	const image = createFile(state, 'waiting.png', 'image bytes', 'image');
	let recognizedImages = 0;
	state.processor.analyzeImages = async () => {
		recognizedImages += 1;
		return [{ question: '恢复图片中的判断题正确吗？', type: 'judgement', options: [], answer: '正确', confidence: 0.95 }];
	};
	const job = state.imports.createFiles([csv, image], 'upload', 'mixed-waiting-vision');
	await state.processor.process(job.id);

	const waiting = state.imports.getById(job.id);
	const firstResults = state.results.get(job.id);
	const csvResultId = firstResults.items.find((item) => item.source.fileName === csv.originalName).id;
	const csvAttempts = state.imports.listDocumentUnits(csv.id)[0].attempts;
	assert.equal(waiting.status, 'waiting_configuration');
	assert.equal(waiting.images.find((item) => item.id === image.id).status, 'waiting_configuration');
	assert.equal(waiting.files.find((item) => item.id === image.id).status, 'waiting_configuration');
	assert.equal(recognizedImages, 0);
	assert.equal(state.questions.count(), 1);

	configureImagePipeline(state);
	await state.processor.process(job.id);

	const completed = state.imports.getById(job.id);
	const results = state.results.get(job.id);
	assert.equal(completed.status, 'completed');
	assert.equal(completed.images.find((item) => item.id === image.id).status, 'completed');
	assert.equal(completed.files.find((item) => item.id === image.id).status, 'completed');
	assert.equal(recognizedImages, 1);
	assert.equal(state.questions.count(), 2);
	assert.equal(results.summary.saved, 2);
	assert.equal(results.items.find((item) => item.source.fileName === csv.originalName).id, csvResultId);
	assert.equal(state.imports.listDocumentUnits(csv.id)[0].attempts, csvAttempts);
});

test('image region checkpoint failure rolls back question writes and import links together', async (context) => {
	const state = createContext(context);
	configureImagePipeline(state);
	const existing = state.questions.upsert({ question: '已有图片判断题正确吗？', type: 'judgement', options: [], answer: '正确' });
	const newQuestion = { question: '事务回滚图片判断题正确吗？', type: 'judgement', options: [], answer: '正确', confidence: 0.95 };
	state.processor.analyzeImages = async () => [
		{ question: existing.question, type: existing.type, options: existing.options, answer: existing.answer, confidence: 0.95 },
		newQuestion
	];
	const csv = createFile(state, 'transaction.csv', 'question,answer\nWhat is the committed CSV question?,correct\n', 'csv');
	const image = createFile(state, 'transaction.png', 'image bytes', 'image');
	const job = state.imports.createFiles([csv, image], 'upload', 'mixed-image-transaction');
	const setRegionCompleted = state.imports.setRegionCompleted.bind(state.imports);
	let writesBeforeFailure;
	state.imports.setRegionCompleted = (regionId, questions) => {
		setRegionCompleted(regionId, questions);
		const persisted = state.imports.listRegions(job.id).find((region) => region.id === regionId);
		writesBeforeFailure = {
			questions: state.questions.count(),
			links: Number(state.database.prepare('SELECT COUNT(*) AS count FROM import_questions WHERE import_id = ? AND region_id = ?').get(job.id, regionId).count),
			regionStatus: persisted.status,
			regionQuestions: persisted.questions.length
		};
		throw new Error('simulated error after saving image checkpoint');
	};
	await state.processor.process(job.id);

	assert.deepEqual(writesBeforeFailure, { questions: 3, links: 2, regionStatus: 'completed', regionQuestions: 2 });
	assert.equal(state.imports.getById(job.id).status, 'partial_failed');
	assert.equal(state.questions.count(), 2);
	assert.equal(state.questions.findExact(newQuestion), null);
	assert.equal(state.questions.getById(existing.id).answer, '正确');
	assert.equal(Number(state.database.prepare('SELECT COUNT(*) AS count FROM import_questions WHERE import_id = ? AND region_id IS NOT NULL').get(job.id).count), 0);
	assert.equal(Number(state.database.prepare('SELECT COUNT(*) AS count FROM import_questions WHERE import_id = ?').get(job.id).count), 1);
	const [failedRegion] = state.imports.listRegions(job.id);
	assert.equal(failedRegion.status, 'failed');
	assert.deepEqual(failedRegion.questions, []);
	assert.match(failedRegion.error, /after saving image checkpoint/);
	assert.equal(state.results.get(job.id).summary.saved, 1);

	state.imports.setRegionCompleted = setRegionCompleted;
	await state.processor.process(job.id);
	const retried = state.results.get(job.id);
	assert.equal(state.imports.getById(job.id).status, 'completed');
	assert.equal(state.questions.count(), 3);
	assert.equal(retried.summary.saved, 2);
	assert.equal(retried.summary.duplicate, 1);
	assert.equal(Number(state.database.prepare('SELECT COUNT(*) AS count FROM import_questions WHERE import_id = ? AND region_id IS NOT NULL').get(job.id).count), 2);
});

test('retry processes only unfinished document units after a unit failure', async (context) => {
	const state = createContext(context);
	let throwOnce = true;
	let findExactCalls = 0;
	const baseQuestions = state.questions;
	const questions = new Proxy(baseQuestions, {
		get(target, property) {
			if (property === 'findExactCandidates') {
				return (...args) => {
					findExactCalls += 1;
					if (throwOnce) {
						throwOnce = false;
						throw new Error('simulated failure in one unit');
					}
					return target.findExactCandidates(...args);
				};
			}
			const value = target[property];
			return typeof value === 'function' ? value.bind(target) : value;
		}
	});
	state.processor.questions = questions;
	const csv = createFile(state, 'retry.csv', 'question,answer\nWhat is question one?,alpha\nWhat is question two?,beta\n', 'csv');
	const job = state.imports.createFiles([csv], 'upload', 'retry-import');
	await state.processor.process(job.id);
	assert.equal(state.imports.getById(job.id).status, 'partial_failed');
	const firstCalls = findExactCalls;
	state.processor = new ImportProcessor({
		imports: state.imports,
		questions,
		modelConfig: state.modelConfig,
		documentConfig: {
			uploadDir: state.config.uploadDir,
			maxFileBytes: state.config.maxFileBytes,
			maxArchiveEntries: state.config.maxOfficeArchiveEntries,
			maxExpandedBytes: state.config.maxOfficeExpandedBytes,
			maxQuestions: state.config.maxDocumentQuestions,
			maxEmbeddedImages: state.config.maxEmbeddedImages,
			parseTimeoutMs: state.config.documentParseTimeoutMs,
			extractTimeoutMs: state.config.documentExtractTimeoutMs
		}
	});
	await state.processor.process(job.id);
	assert.equal(findExactCalls - firstCalls, 1);
	assert.equal(state.imports.getById(job.id).status, 'completed');
	assert.equal(baseQuestions.count(), 2);
});

test('cancel preserves the import and unfinished file state', async (context) => {
	let markParseStarted;
	const parseStarted = new Promise((resolve) => { markParseStarted = resolve; });
	const state = createContext(context, {
		parseDocument: async (filePath, kind, options = {}) => {
			markParseStarted();
			return new Promise((resolve, reject) => {
				const abort = () => {
					const error = options.signal.reason || new Error('cancelled');
					error.code = error.code || 'IMPORT_CANCELED';
					reject(error);
				};
				if (options.signal.aborted) return abort();
				options.signal.addEventListener('abort', abort, { once: true });
			});
		}
	});
	const docx = createFile(state, 'cancel.docx', Buffer.from('placeholder'), 'docx');
	const job = state.imports.createFiles([docx], 'upload', 'cancel-import');
	const processing = state.processor.process(job.id).catch((error) => error);
	await parseStarted;
	const canceled = state.processor.cancel(job.id);
	const error = await processing;

	assert.equal(canceled.status, 'canceled');
	assert.equal(error.code, 'IMPORT_CANCELED');
	assert.equal(state.imports.getById(job.id).files[0].status, 'canceled');
});

test('embedded document images run through vision and retain their parent locator', async (context) => {
	const state = createContext(context, {
		parseDocument: async () => ({
			units: [],
			images: [{
				key: 'embedded-question-image', originalName: 'image1.png', mimeType: 'image/png',
				sizeBytes: 8, dataBase64: Buffer.from('89504e470d0a1a0a', 'hex').toString('base64'),
				locator: { type: 'paragraph', paragraph: 6 }
			}],
			warnings: [], encoding: null
		})
	});
	state.processor.modelConfig = {
		...state.modelConfig,
		visionBaseURL: 'https://vision.example.com/v1', visionApiKey: 'vision-test-key', visionModel: 'vision-test'
	};
	state.processor.planImage = async (image) => [{ sourceImageId: image.id, region: { index: 0, count: 1 } }];
	state.processor.iterateImageRegions = async function* (image) {
		yield { sourceImageId: image.id, region: { index: 0, count: 1 }, bytes: Buffer.from('image') };
	};
	state.processor.analyzeImages = async () => [{
		question: '图片中的判断题正确吗？', type: 'judgement', options: [], answer: '正确', confidence: 0.95
	}];
	const document = createFile(state, 'embedded.docx', Buffer.from('stub'), 'docx');
	const job = state.imports.createFiles([document], 'upload', 'embedded-image-import');
	await state.processor.process(job.id);

	const result = state.results.get(job.id);
	assert.equal(result.items.length, 1);
	assert.equal(result.items[0].status, 'saved');
	assert.equal(result.items[0].source.fileName, 'embedded.docx');
	assert.equal(result.items[0].source.fileKind, 'docx');
	assert.equal(result.items[0].source.locator.paragraph, 6);
	assert.equal(result.items[0].source.locator.region, 1);
	assert.equal(result.items[0].answerSource, 'document');
	assert.equal(result.items[0].extractionMethod, 'vision');
});

test('source retention applies 7-day completion and 30-day review policies while protecting active imports', async (context) => {
	const state = createContext(context);
	const uploadDir = state.config.uploadDir;
	const now = Date.now();
	const cases = [
		{ id: 'completed-old', status: 'completed', ageDays: 8, removed: true },
		{ id: 'completed-fresh', status: 'completed', ageDays: 6, removed: false },
		{ id: 'review-old', status: 'needs_review', ageDays: 31, removed: true },
		{ id: 'review-fresh', status: 'needs_review', ageDays: 29, removed: false },
		{ id: 'failed-old', status: 'failed', ageDays: 31, removed: true },
		{ id: 'partial-failed-old', status: 'partial_failed', ageDays: 31, removed: true },
		{ id: 'processing-old', status: 'processing', ageDays: 100, removed: false },
		{ id: 'waiting-old', status: 'waiting_configuration', ageDays: 100, removed: false }
	];
	const paths = new Map();
	for (const item of cases) {
		const filename = path.join(uploadDir, item.id, 'questions.csv');
		fs.mkdirSync(path.dirname(filename), { recursive: true });
		fs.writeFileSync(filename, 'question,answer\nWhat is the source question?,answer\n');
		paths.set(item.id, filename);
		state.imports.createFiles([{
			id: `${item.id}-file`, kind: 'csv', originalName: `${item.id}.csv`, storedPath: filename,
			mimeType: 'text/csv', sizeBytes: fs.statSync(filename).size
		}], 'upload', item.id);
		const updatedAt = new Date(now - item.ageDays * 24 * 60 * 60 * 1000).toISOString();
		state.database.prepare('UPDATE imports SET status = ?, updated_at = ? WHERE id = ?').run(item.status, updatedAt, item.id);
	}

	const retention = new ImportRetentionService({ imports: state.imports, uploadDir });
	const counts = retention.cleanup({ now });
	assert.equal(counts.tasks, cases.filter((item) => item.removed).length);
	for (const item of cases) assert.equal(fs.existsSync(paths.get(item.id)), !item.removed, item.id);
	assert.equal(state.imports.getById('completed-old').files[0].storedPath, null);
	assert.equal(state.imports.getById('completed-fresh').files[0].storedPath, paths.get('completed-fresh'));
});

test('source retention leaves files outside uploads untouched', async (context) => {
	const state = createContext(context);
	const outsidePath = path.join(state.dataDir, 'outside.csv');
	fs.writeFileSync(outsidePath, 'outside source');
	const externalJob = state.imports.createFiles([{
		id: 'external-file', kind: 'csv', originalName: 'outside.csv', storedPath: outsidePath,
		mimeType: 'text/csv', sizeBytes: fs.statSync(outsidePath).size
	}], 'upload', 'external-source');
	const oldDate = new Date(Date.now() - 31 * 24 * 60 * 60 * 1000).toISOString();
	state.database.prepare("UPDATE imports SET status = 'failed', updated_at = ? WHERE id = ?").run(oldDate, externalJob.id);
	const retention = new ImportRetentionService({ imports: state.imports, uploadDir: state.config.uploadDir });
	const counts = retention.cleanup();
	assert.equal(fs.readFileSync(outsidePath, 'utf8'), 'outside source');
	assert.equal(counts.skippedUnsafe, 1);
});

test('source retention does not follow or unlink an uploaded source symlink', async (context) => {
	const state = createContext(context);
	const linkTarget = path.join(state.dataDir, 'linked-target.csv');
	const linkPath = path.join(state.config.uploadDir, 'linked-source', 'questions.csv');
	fs.writeFileSync(linkTarget, 'symlink target');
	fs.mkdirSync(path.dirname(linkPath), { recursive: true });
	try {
		fs.symlinkSync(linkTarget, linkPath, 'file');
	} catch (error) {
		if (['EPERM', 'EACCES', 'ENOTSUP', 'UNKNOWN'].includes(error.code)) {
			context.skip(`symbolic links are unavailable: ${error.code}`);
			return;
		}
		throw error;
	}
	const linkedJob = state.imports.createFiles([{
		id: 'linked-file', kind: 'csv', originalName: 'linked.csv', storedPath: linkPath,
		mimeType: 'text/csv', sizeBytes: fs.statSync(linkPath).size
	}], 'upload', 'linked-source');
	state.database.prepare("UPDATE imports SET status = 'completed', updated_at = ? WHERE id = ?").run(
		new Date(Date.now() - 8 * 24 * 60 * 60 * 1000).toISOString(), linkedJob.id
	);

	const retention = new ImportRetentionService({ imports: state.imports, uploadDir: state.config.uploadDir });
	const counts = retention.cleanup();
	assert.equal(fs.readFileSync(linkTarget, 'utf8'), 'symlink target');
	assert.equal(fs.lstatSync(linkPath).isSymbolicLink(), true);
	assert.ok(counts.skippedUnsafe >= 1);
});

test('API files upload returns source metadata without exposing storedPath', async (context) => {
	const state = createContext(context);
	const server = createApiServer({
		config: state.config,
		database: state.database,
		questions: state.questions,
		imports: state.imports,
		questionService: state.questionService,
		importProcessor: { process: () => Promise.resolve(), cancel: () => null },
		importResults: state.results,
		modelSettings: state.modelSettings,
		appBundles: state.appBundles,
		modelConfig: state.modelConfig,
		staticDir: path.join(__dirname, '..', 'web')
	});
	await listen(server);
	context.after(() => new Promise((resolve) => server.close(resolve)));

	const response = await requestJson(`http://127.0.0.1:${server.address().port}/api/imports`, {
		method: 'POST',
		body: {
			files: [{ name: 'api.csv', mimeType: 'text/csv', dataBase64: Buffer.from('question,answer\nWhat is the API question?,correct\n').toString('base64') }]
		}
	});
	assert.equal(response.status, 202);
	assert.equal(response.data.files[0].originalName, 'api.csv');
	assert.equal(Object.hasOwn(response.data.files[0], 'storedPath'), false);
	assert.equal(Object.hasOwn(response.data.images?.[0] || {}, 'storedPath'), false);
});

function createContext(context, overrides = {}) {
	const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'document-import-test-'));
	const database = openDatabase(path.join(dataDir, 'test.sqlite'));
	context.after(() => {
		database.close();
		fs.rmSync(dataDir, { recursive: true, force: true });
	});
	const imports = new ImportRepository(database);
	const questions = new QuestionRepository(database);
	const modelConfig = { baseURL: 'https://api.example.com/v1', apiKey: '', model: 'test-model', accuracyGuardEnabled: false, blockLowConfidence: false, minConfidence: 0.75 };
	const config = {
		allowedOrigins: [], maxRequestBytes: 8 * 1024 * 1024, maxImagesPerImport: 20, maxFilesPerImport: 24,
		maxFileBytes: 4 * 1024 * 1024, maxOfficeExpandedBytes: 16 * 1024 * 1024,
		maxOfficeArchiveEntries: 100, maxDocumentQuestions: 100, maxEmbeddedImages: 10,
		documentParseTimeoutMs: 10000, documentExtractTimeoutMs: 10000,
		uploadDir: path.join(dataDir, 'uploads'), bundleDir: path.join(dataDir, 'bundles'), searchLimit: 10
	};
	const modelSettings = new ModelSettingsStore({ dataDir, defaults: modelConfig });
	const appBundles = new AppBundleStore({ bundleDir: config.bundleDir });
	const questionService = new QuestionService({ questions, modelConfig, searchAnswerThreshold: 0.8 });
	const processor = new ImportProcessor({
		imports, questions, modelConfig,
		documentConfig: {
			uploadDir: config.uploadDir,
			maxFileBytes: config.maxFileBytes,
			maxArchiveEntries: config.maxOfficeArchiveEntries,
			maxExpandedBytes: config.maxOfficeExpandedBytes,
			maxQuestions: config.maxDocumentQuestions,
			maxEmbeddedImages: config.maxEmbeddedImages,
			parseTimeoutMs: config.documentParseTimeoutMs,
			extractTimeoutMs: config.documentExtractTimeoutMs
		},
		...(overrides.parseDocument ? { parseDocument: overrides.parseDocument } : {})
	});
	const results = new ImportResultService({ imports, questions, questionService });
	return { dataDir, database, imports, questions, questionService, processor, results, modelConfig, config, modelSettings, appBundles };
}

function createFile(state, name, content, kind) {
	const storedPath = path.join(state.dataDir, name);
	fs.writeFileSync(storedPath, Buffer.isBuffer(content) ? content : Buffer.from(content));
	return { id: `${kind}-${name}`, kind, originalName: name, storedPath, mimeType: kind === 'csv' ? 'text/csv' : 'application/octet-stream', sizeBytes: fs.statSync(storedPath).size, status: 'pending' };
}

function configureImagePipeline(state) {
	Object.assign(state.processor.modelConfig, {
		visionBaseURL: 'https://vision.example.com/v1', visionApiKey: 'vision-test-key', visionModel: 'vision-test'
	});
	state.processor.planImage = async (image) => [{ sourceImageId: image.id, region: { index: 0, count: 1 } }];
	state.processor.iterateImageRegions = async function* (image) {
		yield { sourceImageId: image.id, region: { index: 0, count: 1 }, bytes: Buffer.from('image') };
	};
}

function documentCandidates() {
	return [
		{ question: 'What is the first verified document question?', type: 'completion', options: [], answer: 'alpha', answerSource: 'document', answerEvidence: '答案：alpha', confidence: 0.95 },
		{ question: 'What is the second verified document question?', type: 'completion', options: [], answer: 'beta', answerSource: 'document', answerEvidence: '答案：beta', confidence: 0.95 }
	];
}

function parsedQuestionUnit(candidates, requiresModel = false) {
	return {
		units: [{
			type: 'paragraph', locator: { type: 'paragraph', paragraph: 3 },
			text: candidates.map((candidate) => `${candidate.question}\n${candidate.answerEvidence || ''}`).join('\n'),
			candidate: requiresModel ? null : candidates, requiresModel, warnings: []
		}],
		images: [], warnings: [], encoding: null
	};
}

function listen(server) {
	return new Promise((resolve, reject) => {
		server.once('error', reject);
		server.listen(0, '127.0.0.1', resolve);
	});
}

async function requestJson(url, options = {}) {
	const response = await fetch(url, {
		method: options.method || 'GET',
		headers: { 'Content-Type': 'application/json' },
		body: options.body ? JSON.stringify(options.body) : undefined
	});
	return { status: response.status, data: await response.json() };
}

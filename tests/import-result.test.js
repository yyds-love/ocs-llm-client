const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { openDatabase } = require('../src/db/database');
const { ImportRepository } = require('../src/db/import-repository');
const { QuestionRepository } = require('../src/db/question-repository');
const { QuestionService } = require('../src/services/question-service');
const { ImportResultService } = require('../src/services/import-result-service');

test('image review requires an answer and is idempotent after confirmation', () => {
	const context = createContext();
	try {
		const target = createPendingImageResult(context, '待确认判断题', '错误');
		assert.throws(
			() => context.results.confirm(target.job.id, { resultId: target.resultId, question: { answer: '' } }),
			(error) => error.status === 400
		);

		const confirmed = context.results.confirm(target.job.id, {
			resultId: target.resultId,
			question: { question: '待确认判断题', answer: '错误' }
		});
		assert.equal(confirmed.item.answer, '错误');
		assert.equal(confirmed.results.summary.confirmed, 1);
		assert.equal(context.questions.count(), 1);
		assert.throws(
			() => context.results.confirm(target.job.id, { resultId: target.resultId, question: { answer: '错误' } }),
			(error) => error.status === 409
		);
	} finally {
		context.close();
	}
});

test('existing answer conflicts require explicit replacement and failed attempts roll back', () => {
	const context = createContext();
	try {
		context.questions.upsert({ question: '已有答案判断题', type: 'judgement', answer: '正确' });
		const target = createPendingImageResult(context, '已有答案判断题', '错误');

		assert.throws(
			() => context.results.confirm(target.job.id, { resultId: target.resultId, question: { answer: '错误' } }),
			(error) => error.status === 409
		);
		assert.equal(context.questions.getById(context.questions.findExact({ question: '已有答案判断题', type: 'judgement' }).id).answer, '正确');
		assert.equal(context.results.get(target.job.id).items[0].status, 'pending_review');

		const replaced = context.results.confirm(target.job.id, {
			resultId: target.resultId,
			question: { answer: '错误' },
			conflictResolution: 'replace'
		});
		assert.equal(replaced.item.answer, '错误');
		assert.equal(context.questions.findExact({ question: '已有答案判断题', type: 'judgement' }).answer, '错误');
	} finally {
		context.close();
	}
});

test('document results are returned with source metadata and can be confirmed', () => {
	const context = createContext();
	try {
		const job = context.imports.createFiles([
			{ id: 'doc-file', kind: 'docx', originalName: '试题.docx', storedPath: path.join(context.dataDir, '试题.docx'), mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', sizeBytes: 12 }
		], 'upload', 'document-import');
		const [unit] = context.imports.upsertDocumentUnits('doc-file', [{
			type: 'paragraph',
			locator: { paragraph: 8 },
			text: 'Word 中的判断题'
		}]);
		context.imports.saveDocumentUnitResult(unit, [{
			question: 'Word 中的判断题',
			type: 'judgement',
			options: [],
			answer: '正确',
			proposedAnswer: '正确',
			answerSource: 'document',
			locator: { paragraph: 8 },
			validation: { allowed: false, issues: ['待人工确认'], warnings: [] },
			importStatus: 'pending_review'
		}]);
		context.imports.setStatus(job.id, 'needs_review', { questionCount: 1, error: '待确认' });

		const listed = context.results.get(job.id);
		assert.equal(listed.items.length, 1);
		assert.equal(listed.items[0].source.fileName, '试题.docx');
		assert.equal(listed.items[0].source.locator.paragraph, 8);
		assert.equal(listed.items[0].source.answerSource, 'document');

		const confirmed = context.results.confirm(job.id, {
			resultId: listed.items[0].id,
			question: { answer: '正确' }
		});
		assert.equal(confirmed.results.items[0].status, 'confirmed');
		assert.equal(context.questions.count(), 1);
	} finally {
		context.close();
	}
});

test('confirming multiple document results preserves waiting siblings and completes with fresh file state', () => {
	const context = createContext();
	try {
		const job = context.imports.createFiles([
			{ id: 'multi-doc-file', kind: 'docx', originalName: '多题试卷.docx', storedPath: path.join(context.dataDir, '多题试卷.docx'), mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', sizeBytes: 20 }
		], 'upload', 'multi-result-document-import');
		const [unit] = context.imports.upsertDocumentUnits('multi-doc-file', [{
			type: 'paragraph',
			locator: { paragraph: 12 },
			text: '同一文档单元包含两道判断题'
		}]);
		context.imports.saveDocumentUnitResult(unit, [
			{
				question: '第一道待确认判断题', type: 'judgement', options: [], answer: '', proposedAnswer: '正确',
				answerSource: 'document', locator: { paragraph: 12 },
				validation: { allowed: false, issues: ['待人工确认'], warnings: [] }, importStatus: 'pending_review'
			},
			{
				question: '第二道待确认判断题', type: 'judgement', options: [], answer: '', proposedAnswer: '错误',
				answerSource: 'document', locator: { paragraph: 12 },
				validation: { allowed: false, issues: ['待人工确认'], warnings: [] }, importStatus: 'pending_review'
			}
		], 'waiting_configuration');
		context.imports.setImportFileStatus('multi-doc-file', 'waiting_configuration');
		context.imports.setStatus(job.id, 'waiting_configuration', { questionCount: 2, error: '等待模型配置' });

		const initial = context.results.get(job.id);
		assert.equal(initial.summary.pendingReview, 2);
		const first = initial.items.find((item) => item.question === '第一道待确认判断题');
		const second = initial.items.find((item) => item.question === '第二道待确认判断题');
		assert.ok(first);
		assert.ok(second);

		const firstConfirmed = context.results.confirm(job.id, {
			resultId: first.id,
			question: { answer: '正确' }
		});
		assert.equal(firstConfirmed.results.summary.pendingReview, 1);
		assert.equal(firstConfirmed.results.items.find((item) => item.question === first.question).status, 'confirmed');
		assert.equal(firstConfirmed.results.items.find((item) => item.question === second.question).status, 'pending_review');
		assert.equal(firstConfirmed.import.status, 'waiting_configuration');
		assert.equal(context.imports.listDocumentUnits('multi-doc-file')[0].status, 'waiting_configuration');
		assert.equal(context.imports.getImportFile('multi-doc-file').status, 'waiting_configuration');

		const secondConfirmed = context.results.confirm(job.id, {
			resultId: second.id,
			question: { answer: '错误' }
		});
		assert.equal(secondConfirmed.results.summary.pendingReview, 0);
		assert.equal(secondConfirmed.results.summary.confirmed, 2);
		assert.equal(secondConfirmed.import.status, 'completed');
		assert.equal(context.imports.listDocumentUnits('multi-doc-file')[0].status, 'completed');
		assert.equal(context.imports.getImportFile('multi-doc-file').status, 'completed');
	} finally {
		context.close();
	}
});

test('confirming document text preserves embedded image state until every image is completed', () => {
	for (const [imageStatus, initialStatus, expectedFileStatus, expectedJobStatus] of [
		['waiting_configuration', 'waiting_configuration', 'waiting_configuration', 'waiting_configuration'],
		['failed', 'partial_failed', 'partial_failed', 'partial_failed'],
		['canceled', 'canceled', 'partial_failed', 'canceled'],
		['pending', 'processing', 'pending', 'processing'],
		['processing', 'processing', 'processing', 'processing'],
		['completed', 'needs_review', 'completed', 'completed']
	]) {
		const context = createContext();
		try {
			const { job, unit } = createPendingDocumentResult(context);
			const imageId = context.imports.addEmbeddedImage(job.id, unit.fileId, {
				key: 'embedded-image', originalName: 'image.png', storedPath: path.join(context.dataDir, 'image.png'),
				mimeType: 'image/png', sizeBytes: 4, locator: { paragraph: 2 }
			});
			context.imports.setImageStatus(imageId, imageStatus, { error: imageStatus === 'failed' ? '识别失败' : null });
			context.imports.setImportFileStatus(imageId, imageStatus);
			context.imports.setImportFileStatus(unit.fileId, expectedFileStatus);
			context.imports.setStatus(job.id, initialStatus);

			const confirmed = context.results.confirm(job.id, {
				resultId: context.results.get(job.id).items[0].id, question: { answer: '正确' }
			});
			assert.equal(confirmed.import.status, expectedJobStatus, imageStatus);
			assert.equal(confirmed.import.files[0].status, expectedFileStatus, imageStatus);
			assert.equal(confirmed.import.images[0].status, imageStatus);
			assert.equal(confirmed.import.canResume, imageStatus !== 'completed');
			assert.equal(confirmed.results.summary.confirmed, 1);
			assert.equal(context.questions.count(), 1);
			if (imageStatus === 'failed') assert.equal(confirmed.import.files[0].error, '识别失败');
		} finally {
			context.close();
		}
	}
});

test('confirming one document unit preserves unfinished sibling units and their errors', () => {
	for (const [siblingStatus, expectedFileStatus, expectedJobStatus] of [
		['waiting_configuration', 'waiting_configuration', 'waiting_configuration'],
		['failed', 'partial_failed', 'partial_failed'],
		['canceled', 'partial_failed', 'partial_failed'],
		['pending', 'pending', 'processing'],
		['processing', 'processing', 'processing']
	]) {
		const context = createContext();
		try {
			const { job, unit } = createPendingDocumentResult(context);
			const units = context.imports.upsertDocumentUnits(unit.fileId, [
				{ type: 'paragraph', text: '第一道判断题', locator: { paragraph: 1 } },
				{ type: 'paragraph', text: '尚未处理的下一段', locator: { paragraph: 2 } }
			]);
			context.imports.setDocumentUnitStatus(units[1].id, siblingStatus, '下一段尚未完成');
			context.imports.setStatus(job.id, 'waiting_configuration');
			const confirmed = context.results.confirm(job.id, {
				resultId: context.results.get(job.id).items[0].id, question: { answer: '正确' }
			});
			assert.equal(confirmed.import.status, expectedJobStatus, siblingStatus);
			assert.equal(confirmed.import.files[0].status, expectedFileStatus, siblingStatus);
			assert.equal(confirmed.import.files[0].error, '下一段尚未完成');
			assert.equal(context.imports.listDocumentUnits(unit.fileId)[1].status, siblingStatus);
			assert.equal(confirmed.import.canResume, true);
		} finally {
			context.close();
		}
	}
});

test('pending review includes partial failed imports with completed results', () => {
	const context = createContext();
	try {
		const target = createPendingImageResult(context, '部分失败中的题目', '正确');
		context.imports.setStatus(target.job.id, 'partial_failed', { questionCount: 1, error: '另一个文件解析失败' });
		const listed = context.results.listPending({ limit: 10, offset: 0 });
		assert.equal(listed.total, 1);
		assert.equal(listed.items[0].importId, target.job.id);
	} finally {
		context.close();
	}
});

function createPendingDocumentResult(context) {
	const job = context.imports.createFiles([{
		id: 'source-document', kind: 'docx', originalName: '正文和图片.docx',
		storedPath: path.join(context.dataDir, 'source.docx'), sizeBytes: 4
	}]);
	const [unit] = context.imports.upsertDocumentUnits('source-document', [{
		type: 'paragraph', text: '第一道判断题', locator: { paragraph: 1 }
	}]);
	context.imports.saveDocumentUnitResult(unit, [{
		question: '第一道判断题', type: 'judgement', options: [], answer: '', proposedAnswer: '正确',
		answerSource: 'document', importStatus: 'pending_review'
	}]);
	return { job, unit };
}

function createPendingImageResult(context, question, proposedAnswer) {
	const image = {
		id: `${question}-image`,
		originalName: `${question}.png`,
		storedPath: path.join(context.dataDir, `${question}.png`),
		mimeType: 'image/png',
		sizeBytes: 4
	};
	fs.writeFileSync(image.storedPath, Buffer.from('test'));
	const job = context.imports.create([image], 'upload', `${question}-job`);
	context.imports.syncRegions(job.id, [{ sourceImageId: image.id, region: { index: 0, count: 1 } }]);
	const [region] = context.imports.listRegions(job.id);
	const resultId = `${region.id}:0`;
	context.imports.setRegionCompleted(region.id, [{
		resultId,
		question,
		type: 'judgement',
		options: [],
		answer: '',
		proposedAnswer,
		validation: { allowed: false, issues: ['待人工确认'], warnings: [] },
		importStatus: 'pending_review'
	}]);
	context.imports.setStatus(job.id, 'needs_review', { questionCount: 1, error: '待确认' });
	return { job, region, resultId };
}

function createContext() {
	const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'import-result-test-'));
	const database = openDatabase(path.join(dataDir, 'test.sqlite'));
	const imports = new ImportRepository(database);
	const questions = new QuestionRepository(database);
	const questionService = new QuestionService({ questions, modelConfig: { apiKey: '' }, searchAnswerThreshold: 0.8 });
	const results = new ImportResultService({ imports, questions, questionService });
	return {
		dataDir,
		database,
		imports,
		questions,
		results,
		close() {
			database.close();
			fs.rmSync(dataDir, { recursive: true, force: true });
		}
	};
}

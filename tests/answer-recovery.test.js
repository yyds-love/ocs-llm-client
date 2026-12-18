const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { openDatabase } = require('../src/db/database');
const { AnswerAttemptRepository } = require('../src/db/answer-attempt-repository');
const { QuestionRepository } = require('../src/db/question-repository');
const { createApiServer } = require('../src/http/api-server');
const { QuestionService } = require('../src/services/question-service');

test('failed answers persist across restarts and can be retried or manually confirmed', async () => {
	const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'answer-recovery-test-'));
	const databasePath = path.join(directory, 'test.sqlite');
	let database = openDatabase(databasePath);
	let questions = new QuestionRepository(database);
	let attempts = new AnswerAttemptRepository(database);
	let service = new QuestionService({
		questions,
		answerAttempts: attempts,
		modelConfig: { apiKey: '' },
		searchAnswerThreshold: 0.86
	});

	try {
		const oldQuestion = questions.upsert({ question: '地球是圆的吗？', type: 'judgement', answer: '正确' });
		const first = await service.answer({ question: oldQuestion.question, type: 'judgement', forceRefresh: true });
		assert.equal(first.status, 'pending');
		assert.equal(first.deliveryStatus, 'returned');
		assert.equal(first.storageStatus, 'pending');
		assert.equal(first.saved, false);
		assert.equal(questions.getById(oldQuestion.id).answer, '正确');
		assert.equal(attempts.getById(first.attemptId).previousAnswer.answer, '正确');

		database.close();
		database = openDatabase(databasePath);
		questions = new QuestionRepository(database);
		attempts = new AnswerAttemptRepository(database);
		service = new QuestionService({
			questions,
			answerAttempts: attempts,
			modelConfig: { apiKey: '' },
			searchAnswerThreshold: 0.86
		});

		const restored = attempts.list({ status: 'pending' });
		assert.equal(restored.total, 1);
		assert.equal(restored.items[0].previousAnswer.answer, '正确');
		assert.equal(attempts.beginRetry(first.attemptId).attemptCount, 2);
		assert.throws(() => service.confirmAnswerAttempt(first.attemptId, 'manual'), (error) => error?.status === 409);
		assert.equal(attempts.getById(first.attemptId).status, 'processing');
		assert.equal(attempts.confirm(first.attemptId, 'manual', oldQuestion.id, { allowed: true }), null);
		assert.equal(questions.getById(oldQuestion.id).answer, oldQuestion.answer);
		const retry = await service.retryAnswerAttempt(first.attemptId);
		assert.equal(retry.status, 'pending');
		assert.equal(attempts.getById(first.attemptId).attemptCount, 2);
		assert.equal(attempts.getById(first.attemptId).previousAnswer.answer, '正确');

		const confirmed = service.confirmAnswerAttempt(first.attemptId, '错误');
		assert.equal(confirmed.status, 'saved');
		assert.equal(confirmed.question.answer, '错误');
		assert.equal(questions.findExact({ question: oldQuestion.question, type: 'judgement' }).answer, '错误');
		assert.equal(attempts.getById(first.attemptId).previousAnswer.answer, '正确');
		assert.equal(attempts.getById(first.attemptId).status, 'saved');
		assert.deepEqual(attempts.list({ status: 'pending' }).items.map((item) => ({ id: item.id, status: item.status })), []);
		assert.equal(attempts.list({ status: 'pending' }).total, 0);
	} finally {
		database.close();
		fs.rmSync(directory, { recursive: true, force: true });
	}
});

test('answer recovery HTTP endpoints list, retry, and confirm pending attempts', async () => {
	const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'answer-recovery-api-test-'));
	const database = openDatabase(path.join(directory, 'test.sqlite'));
	const questions = new QuestionRepository(database);
	const attempts = new AnswerAttemptRepository(database);
	const questionService = new QuestionService({
		questions,
		answerAttempts: attempts,
		modelConfig: { apiKey: '' },
		searchAnswerThreshold: 0.86
	});
	const server = createApiServer({
		config: { apiToken: '', allowedOrigins: [], maxRequestBytes: 1024 * 1024 },
		questionService
	});
	await new Promise((resolve, reject) => {
		server.once('error', reject);
		server.listen(0, '127.0.0.1', resolve);
	});
	const baseURL = 'http://127.0.0.1:' + server.address().port;

	try {
		const answerResponse = await fetch(baseURL + '/api/answer', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ question: '水的化学式是什么？', type: 'completion' })
		});
		const answer = await answerResponse.json();
		assert.equal(answerResponse.status, 200);
		assert.equal(answer.status, 'pending');
		assert.equal(answer.deliveryStatus, 'returned');
		assert.equal(answer.storageStatus, 'pending');

		const listResponse = await fetch(baseURL + '/api/answer-attempts?status=pending,processing');
		const list = await listResponse.json();
		assert.equal(list.total, 1);
		assert.equal(list.items[0].id, answer.attemptId);

		const retryResponse = await fetch(baseURL + '/api/answer-attempts/' + answer.attemptId + '/retry', { method: 'POST' });
		assert.equal(retryResponse.status, 202);
		assert.equal((await retryResponse.json()).status, 'processing');
		for (let index = 0; index < 40; index += 1) {
			if (attempts.getById(answer.attemptId).status === 'pending') break;
			await new Promise((resolve) => setTimeout(resolve, 10));
		}
		assert.equal(attempts.getById(answer.attemptId).status, 'pending');

		const confirmResponse = await fetch(baseURL + '/api/answer-attempts/' + answer.attemptId + '/confirm', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ answer: 'H₂O' })
		});
		const confirmed = await confirmResponse.json();
		assert.equal(confirmResponse.status, 200);
		assert.equal(confirmed.status, 'saved');
		assert.equal(confirmed.question.answer, 'H₂O');
		assert.equal(attempts.list({ status: 'pending,processing' }).total, 0);
	} finally {
		await new Promise((resolve) => server.close(resolve));
		database.close();
		fs.rmSync(directory, { recursive: true, force: true });
	}
});

test('forced reanalysis bypasses an exact database answer and requires an agreeing review', async () => {
	const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'answer-reanalysis-test-'));
	const database = openDatabase(path.join(directory, 'test.sqlite'));
	const questions = new QuestionRepository(database);
	const attempts = new AnswerAttemptRepository(database);
	const modelConfig = {
		baseURL: 'https://api.example.com/v1',
		apiKey: 'test-key',
		model: 'test-model',
		temperature: 0,
		timeoutMs: 5000,
		maxRetries: 0,
		useJsonResponseFormat: true,
		accuracyGuardEnabled: true,
		blockLowConfidence: true,
		minConfidence: 0.75,
		reviewEnabled: false
	};
	const service = new QuestionService({ questions, answerAttempts: attempts, modelConfig, searchAnswerThreshold: 0.86 });
	const oldQuestion = questions.upsert({ question: '地球是圆的吗？', type: 'judgement', answer: '正确' });
	const originalFetch = global.fetch;
	let requestCount = 0;
	const modelAnswers = ['错误', '正确'];
	global.fetch = async () => {
		const answer = modelAnswers[requestCount++];
		return new Response(
			JSON.stringify({ choices: [{ message: { content: JSON.stringify({ answer: [answer], confidence: 0.98 }) } }] }),
			{ status: 200, headers: { 'Content-Type': 'application/json' } }
		);
	};

	try {
		const cached = await service.answer({ question: oldQuestion.question, type: 'judgement' });
		assert.equal(cached.source, 'database');
		assert.equal(requestCount, 0);

		const reanalyzed = await service.answer({ question: oldQuestion.question, type: 'judgement', forceRefresh: true });
		assert.equal(requestCount, 2);
		assert.equal(reanalyzed.status, 'pending');
		assert.equal(reanalyzed.saved, false);
		assert.equal(reanalyzed.reviewAnswer, '正确');
		assert.equal(questions.getById(oldQuestion.id).answer, '正确');
		const pending = attempts.list({ status: 'pending' }).items[0];
		assert.equal(pending.previousAnswer.answer, '正确');
		assert.equal(pending.proposedAnswer, '错误');
		assert.match(pending.lastError, /复核/);
	} finally {
		global.fetch = originalFetch;
		database.close();
		fs.rmSync(directory, { recursive: true, force: true });
	}
});

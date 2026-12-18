const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const test = require('node:test');
const { openDatabase } = require('../src/db/database');
const { QuestionRepository } = require('../src/db/question-repository');
const { createQuestionRecord, normalizeSearchText } = require('../src/domain/question-record');
const { QuestionService } = require('../src/services/question-service');

const IDENTITY_CASES = [
	{ label: 'decimal point', stored: '药品剂量为1.5毫克时是否正确？', query: '药品剂量为15毫克时是否正确？' },
	{ label: 'negative sign', stored: '数值为-5时该结论是否正确？', query: '数值为5时该结论是否正确？' },
	{ label: 'percentage', stored: '浓度达到5%时该结论是否正确？', query: '浓度达到5时该结论是否正确？' },
	{ label: 'unit', stored: '每片含量为5毫克时该结论是否正确？', query: '每片含量为5克时该结论是否正确？' },
	{ label: 'comparison operator', stored: '比较1<2的结论是否正确？', query: '比较1>2的结论是否正确？' },
	{ label: 'plus-minus symbol', stored: '误差范围为±5时结论是否正确？', query: '误差范围为5时结论是否正确？' }
];

test('identity v2 preserves decimal, sign, percentage, and unit distinctions', () => {
	for (const { label, stored, query } of IDENTITY_CASES) {
		const storedRecord = createQuestionRecord({ question: stored, type: 'judgement' });
		const queryRecord = createQuestionRecord({ question: query, type: 'judgement' });

		assert.notEqual(storedRecord.fingerprintV2, queryRecord.fingerprintV2, label);
	}

	assert.notEqual(
		createQuestionRecord({ question: '判定结果', type: 'single', options: ['结果为-5'] }).fingerprintV2,
		createQuestionRecord({ question: '判定结果', type: 'single', options: ['结果为5'] }).fingerprintV2,
		'option identity preserves a negative sign'
	);
});

test('repository keeps legacy fingerprint collisions as separate v2 questions', () => {
	const context = createContext();
	try {
		const decimal = {
			question: '药品剂量为1.5毫克时是否正确？',
			type: 'judgement',
			answer: '正确'
		};
		const integer = {
			question: '药品剂量为15毫克时是否正确？',
			type: 'judgement',
			answer: '错误'
		};
		assert.equal(
			createQuestionRecord(decimal).fingerprint,
			createQuestionRecord(integer).fingerprint,
			'the legacy identity intentionally collides for this regression case'
		);

		const savedDecimal = context.questions.upsert(decimal);
		const savedInteger = context.questions.upsert(integer);

		assert.notEqual(savedDecimal.id, savedInteger.id);
		assert.equal(context.questions.count(), 2);
		assert.equal(context.questions.findExact(decimal).answer, '正确');
		assert.equal(context.questions.findExact(integer).answer, '错误');
		assert.equal(context.questions.upsert({ ...decimal, answer: '' }).answer, '正确');
	} finally {
		context.close();
	}
});

test('old database migration backfills identity v2 and keeps search available', () => {
	const context = createLegacyContext([
		legacyQuestion({
			id: 'legacy-decimal',
			question: '药品剂量为1.5毫克时是否正确？',
			answer: '正确'
		})
	]);
	try {
		const record = createQuestionRecord({ question: '药品剂量为1.5毫克时是否正确？', type: 'judgement' });
		const row = context.database.prepare('SELECT * FROM questions WHERE id = ?').get('legacy-decimal');
		assert.equal(row.fingerprint_v2, record.fingerprintV2);
		assert.equal(row.normalized_text_v2, record.normalizedTextV2);
		assert.equal(Number(context.database.prepare('PRAGMA user_version').get().user_version), 7);

		const [match] = context.questions.search('药品剂量为1.5毫克时是否正确？', { limit: 5 });
		assert.equal(match.id, 'legacy-decimal');
		assert.equal(match.answer, '正确');
		assert.equal(context.questions.findExact({ question: '药品剂量为1.5毫克时是否正确？', type: 'judgement' }).id, 'legacy-decimal');
	} finally {
		context.close();
	}
});

test('migration records v2 collisions and repository writes refuse ambiguous identity', () => {
	const question = '数值为-5时该结论是否正确？';
	const context = createLegacyContext([
		legacyQuestion({ id: 'legacy-a', fingerprint: 'legacy-fingerprint-a', question, answer: '正确' }),
		legacyQuestion({ id: 'legacy-b', fingerprint: 'legacy-fingerprint-b', question, answer: '错误' })
	]);
	try {
		const record = createQuestionRecord({ question, type: 'judgement' });
		const conflict = context.database
			.prepare('SELECT * FROM question_identity_conflicts WHERE fingerprint_v2 = ?')
			.get(record.fingerprintV2);

		assert.equal(conflict.status, 'pending_review');
		assert.deepEqual(JSON.parse(conflict.question_ids_json).sort(), ['legacy-a', 'legacy-b']);
		assert.equal(context.questions.findExactCandidates({ question, type: 'judgement' }).length, 2);
		assert.equal(context.questions.findExact({ question, type: 'judgement' }), null);
		assert.throws(
			() => context.questions.upsert({ question, type: 'judgement', answer: '正确' }),
			(error) => error.status === 409 && error.code === 'QUESTION_IDENTITY_CONFLICT'
		);
	} finally {
		context.close();
	}
});

test('question service will not reuse an answer when legacy migration found an identity conflict', async () => {
	const question = '数值为-5时该结论是否正确？';
	const context = createLegacyContext([
		legacyQuestion({ id: 'legacy-a', fingerprint: 'legacy-fingerprint-a', question, answer: '正确' }),
		legacyQuestion({ id: 'legacy-b', fingerprint: 'legacy-fingerprint-b', question, answer: '错误' })
	]);
	try {
		await assert.rejects(
			context.questionService.answer({ question, type: 'judgement' }),
			(error) => error.status === 409 && error.code === 'QUESTION_IDENTITY_CONFLICT'
		);
	} finally {
		context.close();
	}
});

test('question service rejects answer reuse when critical numeric facts differ', async (suite) => {
	for (const { label, stored, query } of IDENTITY_CASES) {
		await suite.test(label, async () => {
			const context = createContext();
			try {
				const candidate = context.questions.upsert({ question: stored, type: 'judgement', answer: '正确' });
				context.questions.search = () => [{ ...candidate, score: 0.99 }];
				await assert.rejects(
					context.questionService.answer({ question: query, type: 'judgement' }),
					(error) => error.status === 503
				);
			} finally {
				context.close();
			}
		});
	}
});

test('search normalization remains punctuation-insensitive for retrieval', () => {
	assert.equal(normalizeSearchText('药品剂量为1.5毫克'), normalizeSearchText('药品剂量为15毫克'));
	assert.equal(normalizeSearchText('数值为-5'), normalizeSearchText('数值为5'));
});

function createContext() {
	const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'question-identity-test-'));
	const database = openDatabase(path.join(dataDir, 'test.sqlite'));
	const questions = new QuestionRepository(database);
	const modelConfig = { apiKey: '', accuracyGuardEnabled: true };
	const questionService = new QuestionService({ questions, modelConfig, searchAnswerThreshold: 0.8 });
	return {
		dataDir,
		database,
		questions,
		questionService,
		close() {
			database.close();
			fs.rmSync(dataDir, { recursive: true, force: true });
		}
	};
}

function createLegacyContext(rows) {
	const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'question-identity-migration-test-'));
	const databasePath = path.join(dataDir, 'legacy.sqlite');
	const legacyDatabase = new DatabaseSync(databasePath);
	legacyDatabase.exec(`
		CREATE TABLE questions (
			id TEXT PRIMARY KEY,
			fingerprint TEXT NOT NULL UNIQUE,
			question_text TEXT NOT NULL,
			normalized_text TEXT NOT NULL,
			type TEXT NOT NULL,
			options_json TEXT NOT NULL DEFAULT '[]',
			answer TEXT NOT NULL DEFAULT '',
			explanation TEXT NOT NULL DEFAULT '',
			confidence REAL,
			source TEXT NOT NULL DEFAULT 'manual',
			import_id TEXT,
			created_at TEXT NOT NULL,
			updated_at TEXT NOT NULL
		)
	`);
	const insert = legacyDatabase.prepare(`
		INSERT INTO questions (
			id, fingerprint, question_text, normalized_text, type, options_json,
			answer, explanation, confidence, source, import_id, created_at, updated_at
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
	`);
	for (const row of rows) {
		insert.run(
			row.id,
			row.fingerprint,
			row.question,
			row.normalizedText,
			row.type,
			JSON.stringify(row.options),
			row.answer,
			row.explanation,
			row.confidence,
			row.source,
			null,
			row.createdAt,
			row.updatedAt
		);
	}
	legacyDatabase.close();

	const database = openDatabase(databasePath);
	const questions = new QuestionRepository(database);
	const modelConfig = { apiKey: '', accuracyGuardEnabled: true };
	const questionService = new QuestionService({ questions, modelConfig, searchAnswerThreshold: 0.8 });
	return {
		dataDir,
		database,
		questions,
		questionService,
		close() {
			database.close();
			fs.rmSync(dataDir, { recursive: true, force: true });
		}
	};
}

function legacyQuestion({ id, fingerprint, question, answer }) {
	const input = { question, type: 'judgement', answer };
	const record = createQuestionRecord(input);
	return {
		id,
		fingerprint: fingerprint || record.fingerprint,
		question: record.questionText,
		normalizedText: record.normalizedText,
		type: record.type,
		options: record.options,
		answer: record.answer,
		explanation: record.explanation,
		confidence: record.confidence,
		source: record.source,
		createdAt: '2025-01-01T00:00:00.000Z',
		updatedAt: '2025-01-01T00:00:00.000Z'
	};
}

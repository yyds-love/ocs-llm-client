const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const test = require('node:test');
const { openDatabase } = require('../src/db/database');
const { createQuestionRecord } = require('../src/domain/question-record');

test('migration backfills all legacy rows and records every identity collision', () => {
	const context = createLegacyDatabase([
		legacyQuestion('legacy-a', '剂量为1.5毫克时是否正确？', '正确', 'old-a'),
		legacyQuestion('legacy-b', '剂量为1.5毫克时是否正确？', '错误', 'old-b')
	]);
	try {
		const record = createQuestionRecord({ question: '剂量为1.5毫克时是否正确？', type: 'judgement' });
		const row = context.database.prepare('SELECT fingerprint_v2, normalized_text_v2 FROM questions WHERE id = ?').get('legacy-a');
		assert.equal(row.fingerprint_v2, record.fingerprintV2);
		assert.equal(row.normalized_text_v2, record.normalizedTextV2);
		const conflict = context.database.prepare('SELECT * FROM question_identity_conflicts WHERE fingerprint_v2 = ?').get(record.fingerprintV2);
		assert.deepEqual(JSON.parse(conflict.question_ids_json).sort(), ['legacy-a', 'legacy-b']);
		assert.equal(context.database.prepare('PRAGMA user_version').get().user_version, 7);
	} finally {
		context.close();
	}
});

test('migration re-scans existing v2 identities and replaces stale conflict records', () => {
	const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'database-migration-rescan-'));
	const databasePath = path.join(directory, 'test.sqlite');
	let database = openDatabase(databasePath);
	const first = createQuestionRecord({ question: '已有身份题一', type: 'judgement' });
	const second = createQuestionRecord({ question: '已有身份题二', type: 'judgement' });
	const now = new Date().toISOString();
	const insert = database.prepare(`
		INSERT INTO questions (
			id, fingerprint, fingerprint_v2, question_text, normalized_text, normalized_text_v2, type,
			options_json, answer, explanation, confidence, source, import_id, created_at, updated_at
		) VALUES (?, ?, ?, ?, ?, ?, ?, '[]', ?, '', NULL, 'test', NULL, ?, ?)
	`);
	insert.run('v2-a', 'legacy-fingerprint-a', first.fingerprintV2, first.questionText, first.normalizedText, first.normalizedTextV2, 'judgement', '正确', now, now);
	insert.run('v2-b', 'legacy-fingerprint-b', first.fingerprintV2, second.questionText, second.normalizedText, first.normalizedTextV2, 'judgement', '错误', now, now);
	database.prepare('INSERT INTO question_identity_conflicts (fingerprint_v2, question_ids_json, status, created_at) VALUES (?, ?, ?, ?)').run(
		first.fingerprintV2,
		JSON.stringify(['stale-id']),
		'resolved',
		now
	);
	database.close();

	database = openDatabase(databasePath);
	try {
		const conflict = database.prepare('SELECT * FROM question_identity_conflicts WHERE fingerprint_v2 = ?').get(first.fingerprintV2);
		assert.equal(conflict.status, 'pending_review');
		assert.deepEqual(JSON.parse(conflict.question_ids_json).sort(), ['v2-a', 'v2-b']);
	} finally {
		database.close();
		fs.rmSync(directory, { recursive: true, force: true });
	}
});

test('migration preserves a resolved conflict while its identity members stay unchanged', () => {
	const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'database-migration-resolved-'));
	const databasePath = path.join(directory, 'test.sqlite');
	let database = openDatabase(databasePath);
	const record = createQuestionRecord({ question: '身份冲突题', type: 'judgement' });
	const now = new Date().toISOString();
	const insert = database.prepare(`
		INSERT INTO questions (
			id, fingerprint, fingerprint_v2, question_text, normalized_text, normalized_text_v2, type,
			options_json, answer, explanation, confidence, source, import_id, created_at, updated_at
		) VALUES (?, ?, ?, ?, ?, ?, ?, '[]', ?, '', NULL, 'test', NULL, ?, ?)
	`);
	for (const [id, fingerprint, answer] of [['resolved-a', 'resolved-fp-a', '正确'], ['resolved-b', 'resolved-fp-b', '错误']]) {
		insert.run(id, fingerprint, record.fingerprintV2, record.questionText, record.normalizedText, record.normalizedTextV2, 'judgement', answer, now, now);
	}
	database.prepare(`
		INSERT INTO question_identity_conflicts (fingerprint_v2, question_ids_json, status, created_at)
		VALUES (?, ?, 'resolved', ?)
	`).run(record.fingerprintV2, JSON.stringify(['resolved-a', 'resolved-b']), now);
	database.close();

	database = openDatabase(databasePath);
	try {
		assert.equal(database.prepare('SELECT status FROM question_identity_conflicts WHERE fingerprint_v2 = ?').get(record.fingerprintV2).status, 'resolved');
	} finally {
		database.close();
		fs.rmSync(directory, { recursive: true, force: true });
	}
});

test('database with a newer schema version is rejected before migration', () => {
	const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'database-migration-version-'));
	const databasePath = path.join(directory, 'test.sqlite');
	const database = new DatabaseSync(databasePath);
	database.exec('PRAGMA user_version = 999');
	database.close();

	try {
		assert.throws(() => openDatabase(databasePath), /高于当前支持版本/);
		const reopened = new DatabaseSync(databasePath);
		assert.equal(reopened.prepare('PRAGMA user_version').get().user_version, 999);
		reopened.close();
	} finally {
		fs.rmSync(directory, { recursive: true, force: true });
	}
});

test('failed migration rolls back schema changes and can be retried after repair', () => {
	const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'database-migration-rollback-'));
	const databasePath = path.join(directory, 'test.sqlite');
	const legacy = new DatabaseSync(databasePath);
	legacy.exec(`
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
		);
		INSERT INTO questions VALUES ('broken', 'broken-fingerprint', '', '', 'judgement', '[]', '', '', NULL, 'test', NULL, datetime('now'), datetime('now'));
	`);
	legacy.close();

	try {
		assert.throws(() => openDatabase(databasePath), /题目内容不能为空/);
		const afterFailure = new DatabaseSync(databasePath);
		const columns = afterFailure.prepare('PRAGMA table_info(questions)').all().map((column) => column.name);
		assert.equal(columns.includes('fingerprint_v2'), false);
		assert.equal(afterFailure.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'import_files'").get(), undefined);
		afterFailure.prepare("UPDATE questions SET question_text = ?, normalized_text = ? WHERE id = 'broken'").run('修复后的题目', '修复后的题目');
		afterFailure.close();

		const repaired = openDatabase(databasePath);
		assert.equal(repaired.prepare('SELECT COUNT(*) AS count FROM questions WHERE fingerprint_v2 IS NOT NULL').get().count, 1);
		repaired.close();
	} finally {
		fs.rmSync(directory, { recursive: true, force: true });
	}
});

function createLegacyDatabase(rows) {
	const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'database-migration-legacy-'));
	const databasePath = path.join(directory, 'test.sqlite');
	const database = new DatabaseSync(databasePath);
	database.exec(`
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
	const insert = database.prepare(`
		INSERT INTO questions VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
	`);
	for (const row of rows) insert.run(row.id, row.fingerprint, row.question, row.normalizedText, row.type, '[]', row.answer, '', null, 'test', null, row.createdAt, row.updatedAt);
	database.close();
	return {
		database: openDatabase(databasePath),
		close() {
			this.database.close();
			fs.rmSync(directory, { recursive: true, force: true });
		}
	};
}

function legacyQuestion(id, question, answer, fingerprint) {
	const record = createQuestionRecord({ question, type: 'judgement', answer });
	return {
		id,
		fingerprint,
		question: record.questionText,
		normalizedText: record.normalizedText,
		type: record.type,
		answer: record.answer,
		createdAt: '2025-01-01T00:00:00.000Z',
		updatedAt: '2025-01-01T00:00:00.000Z'
	};
}

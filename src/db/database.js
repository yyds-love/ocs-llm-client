const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { createQuestionRecord } = require('../domain/question-record');

const CURRENT_SCHEMA_VERSION = 7;

function openDatabase(databasePath) {
	fs.mkdirSync(path.dirname(databasePath), { recursive: true });
	const database = new DatabaseSync(databasePath);
	try {
		database.exec('PRAGMA foreign_keys = ON');
		database.exec('PRAGMA journal_mode = WAL');
		database.exec('PRAGMA synchronous = NORMAL');
		database.exec('PRAGMA busy_timeout = 5000');
		initializeSchema(database);
		return database;
	} catch (error) {
		database.close();
		throw error;
	}
}

function initializeSchema(database) {
	const version = Number(database.prepare('PRAGMA user_version').get().user_version) || 0;
	if (version > CURRENT_SCHEMA_VERSION) {
		throw new Error(`数据库版本 ${version} 高于当前支持版本 ${CURRENT_SCHEMA_VERSION}，拒绝降级启动`);
	}

	database.exec('BEGIN IMMEDIATE');
	try {
	database.exec(`
		CREATE TABLE IF NOT EXISTS imports (
			id TEXT PRIMARY KEY,
			status TEXT NOT NULL,
			source TEXT NOT NULL DEFAULT 'upload',
			image_count INTEGER NOT NULL DEFAULT 0,
			question_count INTEGER NOT NULL DEFAULT 0,
			progress_stage TEXT NOT NULL DEFAULT 'queued',
			progress_completed INTEGER NOT NULL DEFAULT 0,
			progress_total INTEGER NOT NULL DEFAULT 0,
			progress_message TEXT,
			error TEXT,
			created_at TEXT NOT NULL,
			updated_at TEXT NOT NULL
		);

		CREATE TABLE IF NOT EXISTS import_images (
			id TEXT PRIMARY KEY,
			import_id TEXT NOT NULL REFERENCES imports(id) ON DELETE CASCADE,
			original_name TEXT NOT NULL,
			stored_path TEXT NOT NULL,
			mime_type TEXT NOT NULL,
			size_bytes INTEGER NOT NULL,
			status TEXT NOT NULL DEFAULT 'pending',
			ocr_text TEXT,
			error TEXT,
			source_file_id TEXT,
			source_locator_json TEXT,
			created_at TEXT NOT NULL
		);

		CREATE TABLE IF NOT EXISTS import_files (
			id TEXT PRIMARY KEY,
			import_id TEXT NOT NULL REFERENCES imports(id) ON DELETE CASCADE,
			parent_file_id TEXT REFERENCES import_files(id) ON DELETE CASCADE,
			embedded_key TEXT,
			kind TEXT NOT NULL,
			original_name TEXT NOT NULL,
			stored_path TEXT,
			mime_type TEXT NOT NULL DEFAULT '',
			size_bytes INTEGER NOT NULL DEFAULT 0,
			status TEXT NOT NULL DEFAULT 'pending',
			locator_json TEXT,
			encoding TEXT,
			error TEXT,
			created_at TEXT NOT NULL,
			updated_at TEXT NOT NULL,
			UNIQUE(parent_file_id, embedded_key)
		);

		CREATE TABLE IF NOT EXISTS import_regions (
			id TEXT PRIMARY KEY,
			import_id TEXT NOT NULL REFERENCES imports(id) ON DELETE CASCADE,
			image_id TEXT NOT NULL REFERENCES import_images(id) ON DELETE CASCADE,
			region_index INTEGER NOT NULL,
			region_count INTEGER NOT NULL DEFAULT 1,
			status TEXT NOT NULL DEFAULT 'pending',
			attempts INTEGER NOT NULL DEFAULT 0,
			idempotency_key TEXT NOT NULL,
			questions_json TEXT,
			error TEXT,
			created_at TEXT NOT NULL,
			updated_at TEXT NOT NULL,
			UNIQUE(import_id, image_id, region_index)
		);

		CREATE TABLE IF NOT EXISTS questions (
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
			import_id TEXT REFERENCES imports(id) ON DELETE SET NULL,
			created_at TEXT NOT NULL,
			updated_at TEXT NOT NULL
		);

		CREATE TABLE IF NOT EXISTS import_questions (
			import_id TEXT NOT NULL REFERENCES imports(id) ON DELETE CASCADE,
			question_id TEXT NOT NULL REFERENCES questions(id) ON DELETE CASCADE,
			region_id TEXT REFERENCES import_regions(id) ON DELETE SET NULL,
			created_at TEXT NOT NULL,
			PRIMARY KEY (import_id, question_id)
		);

		CREATE TABLE IF NOT EXISTS import_units (
			id TEXT PRIMARY KEY,
			import_id TEXT NOT NULL REFERENCES imports(id) ON DELETE CASCADE,
			file_id TEXT NOT NULL REFERENCES import_files(id) ON DELETE CASCADE,
			ordinal INTEGER NOT NULL,
			unit_type TEXT NOT NULL,
			locator_json TEXT NOT NULL,
			payload_json TEXT NOT NULL,
			result_json TEXT,
			status TEXT NOT NULL DEFAULT 'pending',
			attempts INTEGER NOT NULL DEFAULT 0,
			idempotency_key TEXT NOT NULL,
			error TEXT,
			created_at TEXT NOT NULL,
			updated_at TEXT NOT NULL,
			UNIQUE(file_id, ordinal)
		);

		CREATE TABLE IF NOT EXISTS import_results (
			id TEXT PRIMARY KEY,
			import_id TEXT NOT NULL REFERENCES imports(id) ON DELETE CASCADE,
			file_id TEXT REFERENCES import_files(id) ON DELETE SET NULL,
			unit_id TEXT REFERENCES import_units(id) ON DELETE SET NULL,
			result_index INTEGER NOT NULL DEFAULT 0,
			result_json TEXT NOT NULL,
			status TEXT NOT NULL,
			question_id TEXT REFERENCES questions(id) ON DELETE SET NULL,
			created_at TEXT NOT NULL,
			updated_at TEXT NOT NULL,
			UNIQUE(unit_id, result_index)
		);

		CREATE TABLE IF NOT EXISTS question_identity_conflicts (
			fingerprint_v2 TEXT PRIMARY KEY,
			question_ids_json TEXT NOT NULL,
			status TEXT NOT NULL DEFAULT 'pending_review',
			created_at TEXT NOT NULL
		);

		CREATE TABLE IF NOT EXISTS answer_attempts (
			id TEXT PRIMARY KEY,
			status TEXT NOT NULL DEFAULT 'pending',
			mode TEXT NOT NULL DEFAULT 'answer',
			question_text TEXT NOT NULL,
			type TEXT NOT NULL,
			options_json TEXT NOT NULL DEFAULT '[]',
			image_urls_json TEXT NOT NULL DEFAULT '[]',
			previous_answer_json TEXT,
			proposed_answer TEXT NOT NULL DEFAULT '',
			review_answer TEXT NOT NULL DEFAULT '',
			confidence REAL,
			review_confidence REAL,
			guard_json TEXT,
			results_json TEXT NOT NULL DEFAULT '[]',
			last_error TEXT,
			attempt_count INTEGER NOT NULL DEFAULT 1,
			question_id TEXT REFERENCES questions(id) ON DELETE SET NULL,
			created_at TEXT NOT NULL,
			updated_at TEXT NOT NULL,
			resolved_at TEXT
		);

		CREATE INDEX IF NOT EXISTS questions_normalized_text_idx ON questions(normalized_text);
		CREATE INDEX IF NOT EXISTS questions_type_idx ON questions(type);
		CREATE INDEX IF NOT EXISTS questions_updated_at_idx ON questions(updated_at DESC);
		CREATE INDEX IF NOT EXISTS answer_attempts_status_updated_idx ON answer_attempts(status, updated_at DESC);
		CREATE INDEX IF NOT EXISTS import_images_import_id_idx ON import_images(import_id);
		CREATE INDEX IF NOT EXISTS import_regions_import_id_idx ON import_regions(import_id, status);
		CREATE INDEX IF NOT EXISTS import_regions_image_id_idx ON import_regions(image_id, region_index);
		CREATE INDEX IF NOT EXISTS import_questions_question_id_idx ON import_questions(question_id);
	`);
	ensureColumn(database, 'imports', 'progress_stage', "TEXT NOT NULL DEFAULT 'queued'");
	ensureColumn(database, 'imports', 'progress_completed', 'INTEGER NOT NULL DEFAULT 0');
	ensureColumn(database, 'imports', 'progress_total', 'INTEGER NOT NULL DEFAULT 0');
	ensureColumn(database, 'imports', 'progress_message', 'TEXT');
	ensureColumn(database, 'imports', 'import_options_json', "TEXT NOT NULL DEFAULT '{}'");
	ensureColumn(database, 'import_images', 'source_file_id', 'TEXT');
	ensureColumn(database, 'import_images', 'source_locator_json', 'TEXT');
	ensureColumn(database, 'questions', 'fingerprint_v2', 'TEXT');
	ensureColumn(database, 'questions', 'normalized_text_v2', 'TEXT');
	database.prepare("UPDATE answer_attempts SET status = 'pending' WHERE status = 'processing'").run();
	database.exec(`
		CREATE INDEX IF NOT EXISTS import_files_import_id_idx ON import_files(import_id, created_at);
		CREATE INDEX IF NOT EXISTS import_units_file_status_idx ON import_units(file_id, status, ordinal);
		CREATE INDEX IF NOT EXISTS import_results_import_status_idx ON import_results(import_id, status, created_at);
		CREATE INDEX IF NOT EXISTS questions_fingerprint_v2_idx ON questions(fingerprint_v2);
		INSERT OR IGNORE INTO import_questions (import_id, question_id, created_at)
		SELECT import_id, id, COALESCE(created_at, datetime('now'))
		FROM questions
		WHERE import_id IS NOT NULL
	`);
	backfillQuestionIdentityV2(database);

	ensureSearchIndex(database);
	database.exec(`PRAGMA user_version = ${CURRENT_SCHEMA_VERSION}`);
	database.exec('COMMIT');
	} catch (error) {
		database.exec('ROLLBACK');
		throw error;
	}
}

function backfillQuestionIdentityV2(database) {
	const rows = database
		.prepare('SELECT id, question_text, type, options_json, answer, explanation, confidence, source, import_id FROM questions WHERE fingerprint_v2 IS NULL OR normalized_text_v2 IS NULL')
		.all();

	const update = database.prepare('UPDATE questions SET fingerprint_v2 = ?, normalized_text_v2 = ? WHERE id = ?');
	for (const row of rows) {
		let options = [];
		try {
			const parsed = JSON.parse(row.options_json);
			options = Array.isArray(parsed) ? parsed : [];
		} catch {
			options = [];
		}
		const record = createQuestionRecord({
			question: row.question_text,
			type: row.type,
			options,
			answer: row.answer,
			explanation: row.explanation,
			confidence: row.confidence,
			source: row.source,
			importId: row.import_id
		});
		update.run(record.fingerprintV2, record.normalizedTextV2, row.id);
	}

	const allRows = database
		.prepare('SELECT fingerprint_v2, id FROM questions WHERE fingerprint_v2 IS NOT NULL ORDER BY fingerprint_v2, id')
		.all();
	const collisions = new Map();
	for (const row of allRows) {
		const ids = collisions.get(row.fingerprint_v2) || [];
		ids.push(row.id);
		collisions.set(row.fingerprint_v2, ids);
	}

	const insertConflict = database.prepare(`
		INSERT INTO question_identity_conflicts (fingerprint_v2, question_ids_json, status, created_at)
		VALUES (?, ?, 'pending_review', ?)
		ON CONFLICT(fingerprint_v2) DO UPDATE SET
			question_ids_json = excluded.question_ids_json,
			status = CASE
				WHEN question_identity_conflicts.question_ids_json <> excluded.question_ids_json THEN 'pending_review'
				ELSE question_identity_conflicts.status
			END
	`);
	for (const [fingerprint, ids] of collisions) {
		if (ids.length > 1) insertConflict.run(fingerprint, JSON.stringify(ids), new Date().toISOString());
	}
	const currentConflicts = [...collisions.entries()].filter(([, ids]) => ids.length > 1).map(([fingerprint]) => fingerprint);
	const currentConflictSet = new Set(currentConflicts);
	const deleteConflict = database.prepare('DELETE FROM question_identity_conflicts WHERE fingerprint_v2 = ?');
	for (const row of database.prepare('SELECT fingerprint_v2 FROM question_identity_conflicts').all()) {
		if (!currentConflictSet.has(row.fingerprint_v2)) deleteConflict.run(row.fingerprint_v2);
	}
}

function ensureColumn(database, tableName, columnName, definition) {
	const columns = database.prepare(`PRAGMA table_info(${tableName})`).all();
	if (columns.some((column) => column.name === columnName)) return;
	database.exec(`ALTER TABLE ${tableName} ADD COLUMN ${columnName} ${definition}`);
}

function ensureSearchIndex(database) {
	const existing = database.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'question_search'").get();
	if (!existing) {
		try {
			database.exec("CREATE VIRTUAL TABLE question_search USING fts5(question_id UNINDEXED, question_text, normalized_text, tokenize='trigram')");
		} catch {
			database.exec("CREATE VIRTUAL TABLE question_search USING fts5(question_id UNINDEXED, question_text, normalized_text, tokenize='unicode61')");
		}
	}

	database.exec(`
		CREATE TRIGGER IF NOT EXISTS questions_search_insert AFTER INSERT ON questions BEGIN
			INSERT INTO question_search(question_id, question_text, normalized_text)
			VALUES (new.id, new.question_text, new.normalized_text);
		END;

		CREATE TRIGGER IF NOT EXISTS questions_search_update AFTER UPDATE ON questions BEGIN
			DELETE FROM question_search WHERE question_id = old.id;
			INSERT INTO question_search(question_id, question_text, normalized_text)
			VALUES (new.id, new.question_text, new.normalized_text);
		END;

		CREATE TRIGGER IF NOT EXISTS questions_search_delete AFTER DELETE ON questions BEGIN
			DELETE FROM question_search WHERE question_id = old.id;
		END;
	`);

	const questionCount = Number(database.prepare('SELECT COUNT(*) AS count FROM questions').get().count);
	const searchCount = Number(database.prepare('SELECT COUNT(*) AS count FROM question_search').get().count);
	if (questionCount !== searchCount) {
		database.exec('DELETE FROM question_search');
		database.exec('INSERT INTO question_search(question_id, question_text, normalized_text) SELECT id, question_text, normalized_text FROM questions');
	}
}

module.exports = { openDatabase };

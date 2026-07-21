const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

function openDatabase(databasePath) {
	fs.mkdirSync(path.dirname(databasePath), { recursive: true });
	const database = new DatabaseSync(databasePath);
	database.exec('PRAGMA foreign_keys = ON');
	database.exec('PRAGMA journal_mode = WAL');
	database.exec('PRAGMA synchronous = NORMAL');
	database.exec('PRAGMA busy_timeout = 5000');
	initializeSchema(database);
	return database;
}

function initializeSchema(database) {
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
			created_at TEXT NOT NULL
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

		CREATE INDEX IF NOT EXISTS questions_normalized_text_idx ON questions(normalized_text);
		CREATE INDEX IF NOT EXISTS questions_type_idx ON questions(type);
		CREATE INDEX IF NOT EXISTS questions_updated_at_idx ON questions(updated_at DESC);
		CREATE INDEX IF NOT EXISTS import_images_import_id_idx ON import_images(import_id);
		CREATE INDEX IF NOT EXISTS import_regions_import_id_idx ON import_regions(import_id, status);
		CREATE INDEX IF NOT EXISTS import_regions_image_id_idx ON import_regions(image_id, region_index);
		CREATE INDEX IF NOT EXISTS import_questions_question_id_idx ON import_questions(question_id);
	`);
	ensureColumn(database, 'imports', 'progress_stage', "TEXT NOT NULL DEFAULT 'queued'");
	ensureColumn(database, 'imports', 'progress_completed', 'INTEGER NOT NULL DEFAULT 0');
	ensureColumn(database, 'imports', 'progress_total', 'INTEGER NOT NULL DEFAULT 0');
	ensureColumn(database, 'imports', 'progress_message', 'TEXT');
	database.exec(`
		INSERT OR IGNORE INTO import_questions (import_id, question_id, created_at)
		SELECT import_id, id, COALESCE(created_at, datetime('now'))
		FROM questions
		WHERE import_id IS NOT NULL
	`);

	ensureSearchIndex(database);
	database.exec('PRAGMA user_version = 4');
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

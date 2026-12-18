const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { openDatabase } = require('../src/db/database');
const { ImportRepository } = require('../src/db/import-repository');
const { QuestionRepository } = require('../src/db/question-repository');
const { ImportRetentionService } = require('../src/services/import-retention-service');

const NOW = Date.parse('2025-02-01T00:00:00.000Z');

test('retention removes old terminal originals once and preserves results and questions', () => {
	const context = createContext();
	try {
		const imagePath = path.join(context.uploadDir, 'completed', 'page.png');
		fs.mkdirSync(path.dirname(imagePath), { recursive: true });
		fs.writeFileSync(imagePath, 'image bytes');
		const job = addJob(context, { id: 'completed-job', status: 'completed', ageDays: 8 });
		addFile(context, job.id, { id: 'page-file', name: 'page.png', path: imagePath, kind: 'image' });
		const question = context.questions.upsert({ question: '保留题库数据', type: 'judgement', answer: '正确' });
		const resultJson = JSON.stringify({ question: '保留导入结果', source: { fileName: 'page.png' } });
		context.database.prepare(`
			INSERT INTO import_results (id, import_id, file_id, result_index, result_json, status, question_id, created_at, updated_at)
			VALUES (?, ?, ?, 0, ?, 'saved', ?, ?, ?)
		`).run('result-1', job.id, 'page-file', resultJson, question.id, job.createdAt, job.createdAt);

		const counts = context.retention.cleanup({ now: NOW });
		assert.deepEqual(counts, { tasks: 1, filesRemoved: 1, alreadyMissing: 0, skippedUnsafe: 0, retainedShared: 0, errors: 0 });
		assert.equal(fs.existsSync(imagePath), false);
		const image = context.database.prepare('SELECT stored_path, source_locator_json FROM import_images WHERE id = ?').get('page-file');
		assert.equal(image.stored_path, '');
		assert.equal(JSON.parse(image.source_locator_json).expired, true);
		const file = context.database.prepare('SELECT stored_path, locator_json FROM import_files WHERE id = ?').get('page-file');
		assert.equal(file.stored_path, null);
		assert.equal(JSON.parse(file.locator_json).expired, true);
		assert.equal(context.database.prepare('SELECT result_json FROM import_results WHERE id = ?').get('result-1').result_json, resultJson);
		assert.equal(context.questions.getById(question.id).answer, '正确');
	} finally {
		context.close();
	}
});

test('retention keeps failed deletions retryable and expires them after a later successful cleanup', () => {
	const context = createContext();
	try {
		const filePath = path.join(context.uploadDir, 'retry-job', 'source.docx');
		fs.mkdirSync(path.dirname(filePath), { recursive: true });
		fs.writeFileSync(filePath, 'original');
		const job = addJob(context, { id: 'retry-job', status: 'failed', ageDays: 31 });
		addFile(context, job.id, { id: 'retry-file', name: 'source.docx', path: filePath });
		const unlinkSync = context.retention.unlinkSync;
		let shouldFail = true;
		context.retention.unlinkSync = (target) => {
			if (shouldFail) {
				shouldFail = false;
				const error = new Error('temporary filesystem failure');
				error.code = 'EACCES';
				throw error;
			}
			return unlinkSync(target);
		};

		const failedAttempt = context.retention.cleanup({ now: NOW });
		assert.equal(failedAttempt.errors, 1);
		assert.equal(fs.readFileSync(filePath, 'utf8'), 'original');
		const retained = context.database.prepare('SELECT stored_path, locator_json FROM import_files WHERE id = ?').get('retry-file');
		assert.equal(retained.stored_path, filePath);
		assert.equal(JSON.parse(retained.locator_json).expired, undefined);

		const retry = context.retention.cleanup({ now: NOW });
		assert.equal(retry.filesRemoved, 1);
		assert.equal(retry.errors, 0);
		assert.equal(fs.existsSync(filePath), false);
		const expired = context.database.prepare('SELECT stored_path, locator_json FROM import_files WHERE id = ?').get('retry-file');
		assert.equal(expired.stored_path, null);
		assert.equal(JSON.parse(expired.locator_json).expired, true);
	} finally {
		context.close();
	}
});

test('retention periods include only eligible terminal tasks', () => {
	const context = createContext();
	try {
		const eligible = [
			['completed-old', 'completed', 8],
			['needs-review-old', 'needs_review', 31],
			['failed-old', 'failed', 31],
			['partial-failed-old', 'partial_failed', 31],
			['canceled-old', 'canceled', 31]
		];
		const protectedJobs = [
			['completed-fresh', 'completed', 6],
			['review-fresh', 'needs_review', 29],
			['pending-old', 'pending_ocr', 100],
			['processing-old', 'processing', 100],
			['waiting-old', 'waiting_configuration', 100]
		];
		for (const [id, status, ageDays] of [...eligible, ...protectedJobs]) {
			const filePath = path.join(context.uploadDir, id, 'source.docx');
			fs.mkdirSync(path.dirname(filePath), { recursive: true });
			fs.writeFileSync(filePath, id);
			const job = addJob(context, { id, status, ageDays });
			addFile(context, job.id, { id: `file-${id}`, name: 'source.docx', path: filePath });
		}

		const counts = context.retention.cleanup({ now: NOW });
		assert.equal(counts.tasks, eligible.length);
		for (const [id] of eligible) assert.equal(fs.existsSync(path.join(context.uploadDir, id, 'source.docx')), false, id);
		for (const [id] of protectedJobs) assert.equal(fs.existsSync(path.join(context.uploadDir, id, 'source.docx')), true, id);
	} finally {
		context.close();
	}
});

test('retention expires missing originals without leaving retry metadata as a raw path', () => {
	const context = createContext();
	try {
		const filePath = path.join(context.uploadDir, 'missing-job', 'gone.docx');
		const job = addJob(context, { id: 'missing-job', status: 'failed', ageDays: 31 });
		addFile(context, job.id, { id: 'missing-file', name: 'gone.docx', path: filePath });

		const counts = context.retention.cleanup({ now: NOW });
		assert.equal(counts.alreadyMissing, 1);
		const file = context.database.prepare('SELECT stored_path, locator_json FROM import_files WHERE id = ?').get('missing-file');
		assert.equal(file.stored_path, null);
		assert.equal(JSON.parse(file.locator_json).expired, true);
		assert.equal(JSON.parse(file.locator_json).expiredAt, new Date(NOW).toISOString());
		assert.equal(file.locator_json.includes(context.uploadDir), false);
	} finally {
		context.close();
	}
});

test('retention keeps a file referenced by a non-expired task', () => {
	const context = createContext();
	try {
		const storedPath = path.join(context.uploadDir, 'shared', 'source.docx');
		fs.mkdirSync(path.dirname(storedPath), { recursive: true });
		fs.writeFileSync(storedPath, 'shared');
		const expiredJob = addJob(context, { id: 'shared-expired-job', status: 'completed', ageDays: 8 });
		const activeJob = addJob(context, { id: 'shared-active-job', status: 'processing', ageDays: 100 });
		addFile(context, expiredJob.id, { id: 'expired-reference', name: 'source.docx', path: storedPath });
		addFile(context, activeJob.id, { id: 'active-reference', name: 'source.docx', path: storedPath });

		const counts = context.retention.cleanup({ now: NOW });
		assert.equal(counts.retainedShared, 1);
		assert.equal(fs.readFileSync(storedPath, 'utf8'), 'shared');
		assert.equal(context.database.prepare('SELECT stored_path FROM import_files WHERE id = ?').get('expired-reference').stored_path, null);
		assert.equal(context.database.prepare('SELECT stored_path FROM import_files WHERE id = ?').get('active-reference').stored_path, storedPath);
	} finally {
		context.close();
	}
});

test('retention refuses paths outside uploadDir and does not delete them', () => {
	const context = createContext();
	try {
		const outsidePath = path.join(context.root, 'outside.txt');
		fs.writeFileSync(outsidePath, 'keep');
		const job = addJob(context, { id: 'outside-job', status: 'completed', ageDays: 8 });
		addFile(context, job.id, { id: 'outside-file', name: 'outside.txt', path: outsidePath });

		const counts = context.retention.cleanup({ now: NOW });
		assert.equal(counts.skippedUnsafe, 1);
		assert.equal(fs.readFileSync(outsidePath, 'utf8'), 'keep');
		assert.equal(context.database.prepare('SELECT stored_path FROM import_files WHERE id = ?').get('outside-file').stored_path, null);
	} finally {
		context.close();
	}
});

test('retention does not follow or unlink a symlink stored inside uploadDir', (suite) => {
	const context = createContext();
	try {
		const outsidePath = path.join(context.root, 'linked-target.txt');
		const linkPath = path.join(context.uploadDir, 'linked-job', 'source.txt');
		fs.mkdirSync(path.dirname(linkPath), { recursive: true });
		fs.writeFileSync(outsidePath, 'keep');
		try {
			fs.symlinkSync(outsidePath, linkPath, 'file');
		} catch (error) {
			if (['EPERM', 'EACCES', 'ENOTSUP', 'UNKNOWN'].includes(error.code)) {
				suite.skip(`symbolic links are unavailable: ${error.code}`);
				return;
			}
			throw error;
		}
		const job = addJob(context, { id: 'linked-job', status: 'completed', ageDays: 8 });
		addFile(context, job.id, { id: 'linked-file', name: 'source.txt', path: linkPath });

		const counts = context.retention.cleanup({ now: NOW });
		assert.equal(counts.skippedUnsafe, 1);
		assert.equal(fs.lstatSync(linkPath).isSymbolicLink(), true);
		assert.equal(fs.readFileSync(outsidePath, 'utf8'), 'keep');
	} finally {
		context.close();
	}
});

function createContext() {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'import-retention-test-'));
	const uploadDir = path.join(root, 'uploads');
	fs.mkdirSync(uploadDir, { recursive: true });
	const database = openDatabase(path.join(root, 'test.sqlite'));
	const imports = new ImportRepository(database);
	const questions = new QuestionRepository(database);
	const retention = new ImportRetentionService({ imports, uploadDir });
	return {
		root,
		uploadDir,
		database,
		questions,
		retention,
		close() {
			database.close();
			fs.rmSync(root, { recursive: true, force: true });
		}
	};
}

function addJob(context, { id, status, ageDays }) {
	const updatedAt = new Date(NOW - ageDays * 24 * 60 * 60 * 1000).toISOString();
	context.database.prepare(`
		INSERT INTO imports (id, status, source, image_count, question_count, created_at, updated_at)
		VALUES (?, ?, 'test', 0, 0, ?, ?)
	`).run(id, status, updatedAt, updatedAt);
	return { id, createdAt: updatedAt };
}

function addFile(context, importId, { id, name, path: storedPath, kind = 'docx' }) {
	const now = new Date(NOW).toISOString();
	context.database.prepare(`
		INSERT INTO import_files (
			id, import_id, kind, original_name, stored_path, mime_type, size_bytes, status, locator_json, created_at, updated_at
		) VALUES (?, ?, ?, ?, ?, 'application/octet-stream', 4, 'completed', ?, ?, ?)
	`).run(id, importId, kind, name, storedPath, JSON.stringify({ display: '原始位置' }), now, now);
	if (kind === 'image') {
		context.database.prepare(`
			INSERT INTO import_images (
				id, import_id, original_name, stored_path, mime_type, size_bytes, status, source_file_id, source_locator_json, created_at
			) VALUES (?, ?, ?, ?, 'image/png', 4, 'completed', ?, ?, ?)
		`).run(id, importId, name, storedPath, id, JSON.stringify({ region: 1 }), now);
	}
}

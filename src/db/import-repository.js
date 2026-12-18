const crypto = require('node:crypto');

class ImportRepository {
	constructor(database) {
		this.database = database;
	}

	create(images, source = 'upload', importId = crypto.randomUUID()) {
		const id = String(importId);
		const now = new Date().toISOString();
		this.database.exec('BEGIN IMMEDIATE');
		try {
			this.database
				.prepare('INSERT INTO imports (id, status, source, image_count, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
				.run(id, 'pending_ocr', String(source || 'upload'), images.length, now, now);
			const insertImage = this.database.prepare(`
				INSERT INTO import_images (
					id, import_id, original_name, stored_path, mime_type, size_bytes, status, created_at
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
			`);
			for (const image of images) {
				insertImage.run(
					image.id || crypto.randomUUID(),
					id,
					image.originalName,
					image.storedPath,
					image.mimeType,
					image.sizeBytes,
					'pending',
					now
				);
			}
			this.database.exec('COMMIT');
		} catch (error) {
			this.database.exec('ROLLBACK');
			throw error;
		}
		return this.getById(id);
	}

	createFiles(files, source = 'upload', importId = crypto.randomUUID(), importOptions = {}) {
		if (!Array.isArray(files) || !files.length) throw new Error('至少选择一个文件');
		const id = String(importId);
		const now = new Date().toISOString();
		const images = files.filter((file) => file.kind === 'image' && file.status !== 'failed');
		this.database.exec('BEGIN IMMEDIATE');
		try {
			this.database
				.prepare(`INSERT INTO imports (id, status, source, image_count, import_options_json, created_at, updated_at)
					VALUES (?, ?, ?, ?, ?, ?, ?)`)
				.run(id, 'pending_ocr', String(source || 'upload'), images.length, JSON.stringify(sanitizeImportOptions(importOptions)), now, now);
			const insertFile = this.database.prepare(`
				INSERT INTO import_files (
					id, import_id, kind, original_name, stored_path, mime_type, size_bytes, status, error, created_at, updated_at
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
			`);
			const insertImage = this.database.prepare(`
				INSERT INTO import_images (
					id, import_id, original_name, stored_path, mime_type, size_bytes, status, source_file_id, created_at
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
			`);
			for (const file of files) {
				const fileId = String(file.id || crypto.randomUUID());
				const status = file.status === 'failed' ? 'failed' : 'pending';
				insertFile.run(
					fileId,
					id,
					String(file.kind || 'unknown'),
					String(file.originalName || '未命名文件'),
					file.storedPath || null,
					String(file.mimeType || ''),
					Math.max(0, Number(file.sizeBytes) || 0),
					status,
					file.error || null,
					now,
					now
				);
				if (file.kind === 'image' && status !== 'failed') {
					insertImage.run(
						fileId,
						id,
						String(file.originalName || 'image'),
						String(file.storedPath),
						String(file.mimeType || 'application/octet-stream'),
						Math.max(0, Number(file.sizeBytes) || 0),
						'pending',
						fileId,
						now
					);
				}
			}
			this.database.exec('COMMIT');
		} catch (error) {
			this.database.exec('ROLLBACK');
			throw error;
		}
		return this.getById(id);
	}

	getById(id) {
		const row = this.database.prepare('SELECT * FROM imports WHERE id = ?').get(String(id));
		if (!row) return null;
		const images = this.database.prepare('SELECT * FROM import_images WHERE import_id = ? ORDER BY created_at').all(row.id);
		const mappedImages = images.map(mapImage);
		const files = this.database.prepare('SELECT * FROM import_files WHERE import_id = ? AND parent_file_id IS NULL ORDER BY created_at, id').all(row.id).map(mapImportFile);
		return {
			id: row.id,
			status: row.status,
			source: row.source,
			imageCount: row.image_count,
			questionCount: row.question_count,
			progress: mapProgress(row),
			options: parseJsonObject(row.import_options_json),
			error: row.error,
			createdAt: row.created_at,
			updatedAt: row.updated_at,
			images: mappedImages,
			files,
			canResume:
				files.some((file) => Boolean(file.storedPath) && !['completed', 'expired'].includes(file.status)) ||
				mappedImages.some((image) => Boolean(image.storedPath) && !['completed', 'expired'].includes(image.status))
		};
	}

	setImportFileStatus(fileId, status, input = {}) {
		this.database
			.prepare('UPDATE import_files SET status = ?, error = ?, encoding = COALESCE(?, encoding), updated_at = ? WHERE id = ?')
			.run(String(status), input.error || null, input.encoding || null, new Date().toISOString(), String(fileId));
		return this.getImportFile(fileId);
	}

	setImportFileMetadata(fileId, input = {}) {
		this.database.prepare(`
			UPDATE import_files SET locator_json = COALESCE(?, locator_json), encoding = COALESCE(?, encoding),
				updated_at = ? WHERE id = ?
		`).run(input.locator ? JSON.stringify(input.locator) : null, input.encoding || null, new Date().toISOString(), String(fileId));
		return this.getImportFile(fileId);
	}

	setUnfinishedImportFilesStatus(importId, status, error = null) {
		this.database.prepare(`
			UPDATE import_files SET status = ?, error = ?, updated_at = ?
			WHERE import_id = ? AND parent_file_id IS NULL AND status IN ('pending', 'processing')
		`).run(String(status), error?.message || error || null, new Date().toISOString(), String(importId));
	}

	getImportFile(fileId) {
		return mapImportFile(this.database.prepare('SELECT * FROM import_files WHERE id = ?').get(String(fileId)));
	}

	addEmbeddedImage(importId, parentFileId, image) {
		const fileId = crypto.createHash('sha256').update(`${parentFileId}:${image.key}`).digest('hex').slice(0, 32);
		const now = new Date().toISOString();
		this.database.exec('BEGIN IMMEDIATE');
		try {
			this.database.prepare(`
				INSERT OR IGNORE INTO import_files (
					id, import_id, parent_file_id, embedded_key, kind, original_name, stored_path, mime_type,
					size_bytes, status, locator_json, created_at, updated_at
				) VALUES (?, ?, ?, ?, 'embedded_image', ?, ?, ?, ?, 'completed', ?, ?, ?)
			`).run(
				fileId,
				String(importId),
				String(parentFileId),
				String(image.key),
				String(image.originalName),
				String(image.storedPath),
				String(image.mimeType),
				Math.max(0, Number(image.sizeBytes) || 0),
				JSON.stringify(image.locator || {}),
				now,
				now
			);
			this.database.prepare(`
				INSERT OR IGNORE INTO import_images (
					id, import_id, original_name, stored_path, mime_type, size_bytes, status, source_file_id, source_locator_json, created_at
				) VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?)
			`).run(
				fileId,
				String(importId),
				String(image.originalName),
				String(image.storedPath),
				String(image.mimeType),
				Math.max(0, Number(image.sizeBytes) || 0),
				fileId,
				JSON.stringify(image.locator || {}),
				now
			);
			this.database.exec('COMMIT');
		} catch (error) {
			this.database.exec('ROLLBACK');
			throw error;
		}
		return fileId;
	}

	upsertDocumentUnits(fileId, units) {
		const importFile = this.getImportFile(fileId);
		if (!importFile) throw new Error('导入文件不存在');
		const insert = this.database.prepare(`
			INSERT OR IGNORE INTO import_units (
				id, import_id, file_id, ordinal, unit_type, locator_json, payload_json, status,
				attempts, idempotency_key, created_at, updated_at
			) VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', 0, ?, ?, ?)
		`);
		const now = new Date().toISOString();
		this.database.exec('BEGIN IMMEDIATE');
		try {
			for (const [ordinal, unit] of units.entries()) {
				const unitId = crypto.createHash('sha256').update(`${fileId}:${ordinal}`).digest('hex').slice(0, 32);
				insert.run(
					unitId,
					importFile.importId,
					String(fileId),
					ordinal,
					String(unit.type || 'text'),
					JSON.stringify(unit.locator || {}),
					JSON.stringify(unit),
					crypto.createHash('sha256').update(`unit:${unitId}`).digest('hex'),
					now,
					now
				);
			}
			this.database.exec('COMMIT');
		} catch (error) {
			this.database.exec('ROLLBACK');
			throw error;
		}
		return this.listDocumentUnits(fileId);
	}

	listDocumentUnits(fileId) {
		return this.database.prepare('SELECT * FROM import_units WHERE file_id = ? ORDER BY ordinal').all(String(fileId)).map(mapImportUnit);
	}

	setDocumentUnitStatus(unitId, status, error = null) {
		this.database.prepare(`
			UPDATE import_units SET status = ?, error = ?, attempts = attempts + CASE WHEN ? = 'processing' THEN 1 ELSE 0 END,
				updated_at = ? WHERE id = ?
		`).run(String(status), error?.message || error || null, String(status), new Date().toISOString(), String(unitId));
	}

	saveDocumentUnitResult(unit, results, unitStatus = 'completed') {
		const now = new Date().toISOString();
		const resultId = (index) => crypto.createHash('sha256').update(`${unit.id}:${index}`).digest('hex').slice(0, 32);
		this.database.exec('SAVEPOINT save_document_unit');
		try {
			this.database.prepare(`
				UPDATE import_units SET result_json = ?, status = ?, error = NULL, updated_at = ? WHERE id = ?
			`).run(JSON.stringify(results), String(unitStatus), now, String(unit.id));
			const upsert = this.database.prepare(`
				INSERT INTO import_results (
					id, import_id, file_id, unit_id, result_index, result_json, status, question_id, created_at, updated_at
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
				ON CONFLICT(unit_id, result_index) DO UPDATE SET
					result_json = excluded.result_json,
					status = excluded.status,
					question_id = excluded.question_id,
					updated_at = excluded.updated_at
			`);
			results.forEach((result, index) => upsert.run(
				resultId(index),
				String(unit.importId),
				String(unit.fileId),
				String(unit.id),
				index,
				JSON.stringify(result),
				String(result.importStatus || 'pending_review'),
				result.questionId || null,
				now,
				now
			));
			this.database.prepare('DELETE FROM import_results WHERE unit_id = ? AND result_index >= ?').run(String(unit.id), results.length);
			this.database.exec('RELEASE SAVEPOINT save_document_unit');
		} catch (error) {
			this.database.exec('ROLLBACK TO SAVEPOINT save_document_unit');
			this.database.exec('RELEASE SAVEPOINT save_document_unit');
			throw error;
		}
	}

	countDocumentResults(fileId, excludedUnitId) {
		return Number(this.database.prepare('SELECT COUNT(*) AS count FROM import_results WHERE file_id = ? AND unit_id <> ?')
			.get(String(fileId), String(excludedUnitId)).count);
	}

	listDocumentResults(importId) {
		return this.database.prepare(`
			SELECT result.id AS result_id, result.result_json, result.status, result.question_id,
				file.original_name, file.kind, file.locator_json AS file_locator_json,
				unit.locator_json AS unit_locator_json
			FROM import_results AS result
			LEFT JOIN import_files AS file ON file.id = result.file_id
			LEFT JOIN import_units AS unit ON unit.id = result.unit_id
			WHERE result.import_id = ?
			ORDER BY result.created_at, result.id
		`).all(String(importId)).map((row) => {
			let result = {};
			let fileLocator = {};
			let locator = {};
			try { result = JSON.parse(row.result_json); } catch { result = {}; }
			try { fileLocator = JSON.parse(row.file_locator_json || '{}'); } catch { fileLocator = {}; }
			try { locator = JSON.parse(row.unit_locator_json || '{}'); } catch { locator = {}; }
			return {
				...result,
				id: row.result_id,
				status: row.status,
				questionId: row.question_id || result.questionId || null,
				source: {
					...(result.source || {}),
					fileName: row.original_name || '',
					fileKind: row.kind || '',
					locator: result.locator || locator,
					fileLocator
				}
			};
		});
	}

	listByStatuses(statuses, limit = 100) {
		if (!Array.isArray(statuses) || statuses.length === 0) return [];
		const placeholders = statuses.map(() => '?').join(', ');
		const rows = this.database
			.prepare(`SELECT id FROM imports WHERE status IN (${placeholders}) ORDER BY created_at LIMIT ?`)
			.all(...statuses, Math.min(500, Math.max(1, Number(limit) || 100)));
		return rows.map((row) => this.getById(row.id));
	}

	updateDocumentResult(resultId, result, status, questionId = null) {
		const now = new Date().toISOString();
		this.database.exec('SAVEPOINT update_document_result');
		try {
			const row = this.database.prepare('SELECT unit_id, result_index FROM import_results WHERE id = ?').get(String(resultId));
			if (!row) {
				this.database.exec('RELEASE SAVEPOINT update_document_result');
				return false;
			}
			this.database.prepare(`
				UPDATE import_results SET result_json = ?, status = ?, question_id = ?, updated_at = ? WHERE id = ?
			`).run(JSON.stringify(result), String(status), questionId ? String(questionId) : null, now, String(resultId));
			if (row.unit_id) {
				const unit = this.database.prepare('SELECT file_id, result_json FROM import_units WHERE id = ?').get(row.unit_id);
				let results = [];
				try { results = JSON.parse(unit?.result_json || '[]'); } catch { results = []; }
				while (results.length <= row.result_index) results.push(null);
				results[row.result_index] = result;
				const remainingResults = this.database.prepare(`
					SELECT COUNT(*) AS count FROM import_results WHERE unit_id = ? AND status IN ('pending_review', 'conflict', 'answer_conflict')
				`).get(row.unit_id).count;
				const currentUnit = this.database.prepare('SELECT status FROM import_units WHERE id = ?').get(row.unit_id);
				const unitStatus = remainingResults && currentUnit?.status === 'waiting_configuration' ? 'waiting_configuration' : 'completed';
				this.database.prepare(`UPDATE import_units SET result_json = ?, status = ?, error = NULL, updated_at = ? WHERE id = ?`)
					.run(JSON.stringify(results), unitStatus, now, row.unit_id);
				// Confirming text cannot finish the document while a sibling unit or
				// embedded image is still waiting, failed, or being processed.
				const children = this.database.prepare(`
					SELECT status, error FROM import_units WHERE file_id = ?
					UNION ALL
					SELECT image.status, image.error FROM import_images AS image
					JOIN import_files AS file ON file.id = image.source_file_id
					WHERE file.parent_file_id = ?
				`).all(unit.file_id, unit.file_id);
				const fileStatus = children.some((child) => child.status === 'waiting_configuration') ? 'waiting_configuration'
					: children.some((child) => ['failed', 'partial_failed', 'canceled'].includes(child.status)) ? 'partial_failed'
						: children.some((child) => child.status === 'processing') ? 'processing'
							: children.some((child) => child.status === 'pending') ? 'pending' : 'completed';
				const fileError = children.find((child) => child.error)?.error || null;
				this.database.prepare(`
					UPDATE import_files SET status = ?, error = ?, updated_at = ? WHERE id = ?
				`).run(fileStatus, fileError, now, unit.file_id);
			}
			this.database.exec('RELEASE SAVEPOINT update_document_result');
			return true;
		} catch (error) {
			this.database.exec('ROLLBACK TO SAVEPOINT update_document_result');
			this.database.exec('RELEASE SAVEPOINT update_document_result');
			throw error;
		}
	}

	setStatus(id, status, input = {}) {
		const now = new Date().toISOString();
		this.database
			.prepare('UPDATE imports SET status = ?, question_count = COALESCE(?, question_count), error = ?, updated_at = ? WHERE id = ?')
			.run(status, input.questionCount ?? null, input.error || null, now, String(id));
		return this.getById(id);
	}

	setProgress(id, input = {}) {
		const now = new Date().toISOString();
		const completed = Math.max(0, Number.parseInt(input.completed, 10) || 0);
		const total = Math.max(0, Number.parseInt(input.total, 10) || 0);
		this.database
			.prepare(`
				UPDATE imports
				SET progress_stage = ?, progress_completed = ?, progress_total = ?, progress_message = ?, updated_at = ?
				WHERE id = ?
			`)
			.run(String(input.stage || 'queued'), Math.min(completed, total || completed), total, input.message || null, now, String(id));
		return this.getById(id);
	}

	syncRegions(importId, regions) {
		const now = new Date().toISOString();
		const insert = this.database.prepare(`
			INSERT OR IGNORE INTO import_regions (
				id, import_id, image_id, region_index, region_count, status,
				attempts, idempotency_key, created_at, updated_at
			) VALUES (?, ?, ?, ?, ?, 'pending', 0, ?, ?, ?)
		`);
		this.database.exec('BEGIN IMMEDIATE');
		try {
			for (const region of regions) {
				const imageId = String(region.sourceImageId || region.id || '');
				const regionIndex = Math.max(0, Number(region.region?.index) || 0);
				const regionCount = Math.max(1, Number(region.region?.count) || 1);
				insert.run(crypto.randomUUID(), String(importId), imageId, regionIndex, regionCount, crypto.randomUUID(), now, now);
			}
			this.database.exec('COMMIT');
		} catch (error) {
			this.database.exec('ROLLBACK');
			throw error;
		}
		return this.listRegions(importId);
	}

	listRegions(importId) {
		return this.database
			.prepare(`
				SELECT region.*
				FROM import_regions AS region
				JOIN import_images AS image ON image.id = region.image_id
				WHERE region.import_id = ?
				ORDER BY image.created_at, region.region_index
			`)
			.all(String(importId))
			.map(mapRegion);
	}

	prepareRegionsForRetry(importId) {
		const now = new Date().toISOString();
		this.database
			.prepare(`
				UPDATE import_regions
				SET status = 'pending', error = NULL, updated_at = ?
				WHERE import_id = ? AND status <> 'completed'
			`)
			.run(now, String(importId));
	}

	setRegionProcessing(regionId) {
		const now = new Date().toISOString();
		this.database
			.prepare(`
				UPDATE import_regions
				SET status = 'processing', attempts = attempts + 1, error = NULL, updated_at = ?
				WHERE id = ?
			`)
			.run(now, String(regionId));
	}

	incrementRegionAttempts(regionId) {
		const now = new Date().toISOString();
		this.database
			.prepare('UPDATE import_regions SET attempts = attempts + 1, updated_at = ? WHERE id = ?')
			.run(now, String(regionId));
	}

	setRegionCompleted(regionId, questions) {
		const now = new Date().toISOString();
		this.database
			.prepare(`
				UPDATE import_regions
				SET status = 'completed', questions_json = ?, error = NULL, updated_at = ?
				WHERE id = ?
			`)
			.run(JSON.stringify(Array.isArray(questions) ? questions : []), now, String(regionId));
	}

	setRegionQuestions(regionId, questions) {
		const now = new Date().toISOString();
		this.database
			.prepare('UPDATE import_regions SET questions_json = ?, updated_at = ? WHERE id = ?')
			.run(JSON.stringify(Array.isArray(questions) ? questions : []), now, String(regionId));
	}

	setRegionFailed(regionId, error) {
		const now = new Date().toISOString();
		this.database
			.prepare("UPDATE import_regions SET status = 'failed', error = ?, updated_at = ? WHERE id = ?")
			.run(error?.message || String(error || '识别失败'), now, String(regionId));
	}

	setUnfinishedRegionsStatus(importId, status, error = null, imageId = null) {
		const now = new Date().toISOString();
		this.database
			.prepare(`
				UPDATE import_regions
				SET status = ?, error = ?, updated_at = ?
				WHERE import_id = ? AND status <> 'completed' AND (? IS NULL OR image_id = ?)
			`)
			.run(status, error?.message || error || null, now, String(importId), imageId, imageId);
	}

	getRegionStats(importId) {
		const row = this.database
			.prepare(`
				SELECT COUNT(*) AS total,
					SUM(CASE WHEN status = 'completed' THEN 1 ELSE 0 END) AS completed
				FROM import_regions
				WHERE import_id = ?
			`)
			.get(String(importId));
		return { total: Number(row?.total) || 0, completed: Number(row?.completed) || 0 };
	}

	linkQuestions(importId, questionIds, regionId = null) {
		const ids = [...new Set((Array.isArray(questionIds) ? questionIds : []).filter(Boolean).map(String))];
		if (!ids.length) return;
		const now = new Date().toISOString();
		const insert = this.database.prepare(`
			INSERT OR IGNORE INTO import_questions (import_id, question_id, region_id, created_at)
			VALUES (?, ?, ?, ?)
		`);
		this.database.exec('SAVEPOINT link_import_questions');
		try {
			for (const questionId of ids) insert.run(String(importId), questionId, regionId ? String(regionId) : null, now);
			this.database.exec('RELEASE SAVEPOINT link_import_questions');
		} catch (error) {
			this.database.exec('ROLLBACK TO SAVEPOINT link_import_questions');
			this.database.exec('RELEASE SAVEPOINT link_import_questions');
			throw error;
		}
	}

	refreshImageStatuses(importId) {
		const rows = this.database
			.prepare(`
				SELECT image.id,
					COUNT(region.id) AS total,
					SUM(CASE WHEN region.status = 'completed' THEN 1 ELSE 0 END) AS completed
				FROM import_images AS image
				LEFT JOIN import_regions AS region ON region.image_id = image.id
				WHERE image.import_id = ?
				GROUP BY image.id
			`)
			.all(String(importId));
		const update = this.database.prepare('UPDATE import_images SET status = ?, error = NULL WHERE id = ?');
		for (const row of rows) {
			const complete = Number(row.total) > 0 && Number(row.completed) === Number(row.total);
			update.run(complete ? 'completed' : 'processing', row.id);
		}
	}

	setImageStatus(imageId, status, input = {}) {
		this.database
			.prepare('UPDATE import_images SET status = ?, ocr_text = COALESCE(?, ocr_text), error = ? WHERE id = ?')
			.run(status, input.ocrText ?? null, input.error || null, String(imageId));
	}

	setUnfinishedImagesStatus(importId, status, input = {}) {
		this.database
			.prepare(`
				UPDATE import_images
				SET status = ?, error = ?
				WHERE import_id = ? AND status IN ('pending', 'processing')
			`)
			.run(status, input.error || null, String(importId));
	}

	setNonCompletedImagesStatus(importId, status) {
		this.database
			.prepare("UPDATE import_images SET status = ?, error = NULL WHERE import_id = ? AND status <> 'completed'")
			.run(status, String(importId));
	}

	setImagesStatus(importId, status, input = {}) {
		this.database
			.prepare('UPDATE import_images SET status = ?, ocr_text = COALESCE(?, ocr_text), error = ? WHERE import_id = ?')
			.run(status, input.ocrText ?? null, input.error || null, String(importId));
	}
}

function mapRegion(row) {
	return {
		id: row.id,
		importId: row.import_id,
		imageId: row.image_id,
		regionIndex: row.region_index,
		regionCount: row.region_count,
		status: row.status,
		attempts: row.attempts,
		idempotencyKey: row.idempotency_key,
		questions: parseJsonArray(row.questions_json),
		error: row.error,
		createdAt: row.created_at,
		updatedAt: row.updated_at
	};
}

function parseJsonArray(value) {
	try {
		const parsed = JSON.parse(value);
		return Array.isArray(parsed) ? parsed : [];
	} catch {
		return [];
	}
}

function mapProgress(row) {
	const completed = Math.max(0, Number(row.progress_completed) || 0);
	const total = Math.max(0, Number(row.progress_total) || 0);
	return {
		stage: row.progress_stage || 'queued',
		completed,
		total,
		percent: total > 0 ? Math.min(100, Math.round((completed / total) * 100)) : 0,
		message: row.progress_message || ''
	};
}

function mapImage(row) {
	return {
		id: row.id,
		originalName: row.original_name,
		storedPath: row.stored_path,
		mimeType: row.mime_type,
		sizeBytes: row.size_bytes,
		status: row.status,
		ocrText: row.ocr_text,
		error: row.error,
		sourceFileId: row.source_file_id || null,
		sourceLocator: parseJsonObject(row.source_locator_json)
	};
}

function mapImportFile(row) {
	if (!row) return null;
	return {
		id: row.id,
		importId: row.import_id,
		parentFileId: row.parent_file_id || null,
		kind: row.kind,
		originalName: row.original_name,
		storedPath: row.stored_path || null,
		mimeType: row.mime_type,
		sizeBytes: row.size_bytes,
		status: row.status,
		locator: parseJsonObject(row.locator_json),
		encoding: row.encoding || null,
		error: row.error
	};
}

function mapImportUnit(row) {
	let payload = {};
	let locator = {};
	let result = null;
	try { payload = JSON.parse(row.payload_json); } catch { payload = {}; }
	try { locator = JSON.parse(row.locator_json); } catch { locator = {}; }
	try { result = row.result_json ? JSON.parse(row.result_json) : null; } catch { result = null; }
	return {
		id: row.id,
		importId: row.import_id,
		fileId: row.file_id,
		ordinal: row.ordinal,
		type: row.unit_type,
		locator,
		payload,
		result,
		status: row.status,
		attempts: row.attempts,
		idempotencyKey: row.idempotency_key,
		error: row.error
	};
}

function parseJsonObject(value) {
	try {
		const parsed = JSON.parse(value || '{}');
		return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
	} catch {
		return {};
	}
}

function sanitizeImportOptions(input) {
	return { aiFillAnswers: input?.aiFillAnswers === true };
}

module.exports = { ImportRepository };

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

	getById(id) {
		const row = this.database.prepare('SELECT * FROM imports WHERE id = ?').get(String(id));
		if (!row) return null;
		const images = this.database.prepare('SELECT * FROM import_images WHERE import_id = ? ORDER BY created_at').all(row.id);
		return {
			id: row.id,
			status: row.status,
			source: row.source,
			imageCount: row.image_count,
			questionCount: row.question_count,
			progress: mapProgress(row),
			error: row.error,
			createdAt: row.created_at,
			updatedAt: row.updated_at,
			images: images.map(mapImage)
		};
	}

	listByStatuses(statuses, limit = 100) {
		if (!Array.isArray(statuses) || statuses.length === 0) return [];
		const placeholders = statuses.map(() => '?').join(', ');
		const rows = this.database
			.prepare(`SELECT id FROM imports WHERE status IN (${placeholders}) ORDER BY created_at LIMIT ?`)
			.all(...statuses, Math.min(500, Math.max(1, Number(limit) || 100)));
		return rows.map((row) => this.getById(row.id));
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

	setUnfinishedRegionsStatus(importId, status, error = null) {
		const now = new Date().toISOString();
		this.database
			.prepare(`
				UPDATE import_regions
				SET status = ?, error = ?, updated_at = ?
				WHERE import_id = ? AND status <> 'completed'
			`)
			.run(status, error?.message || error || null, now, String(importId));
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
		this.database.exec('BEGIN IMMEDIATE');
		try {
			for (const questionId of ids) insert.run(String(importId), questionId, regionId ? String(regionId) : null, now);
			this.database.exec('COMMIT');
		} catch (error) {
			this.database.exec('ROLLBACK');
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
		error: row.error
	};
}

module.exports = { ImportRepository };

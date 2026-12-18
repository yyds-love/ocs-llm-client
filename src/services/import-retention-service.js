const fs = require('node:fs');
const path = require('node:path');

const STATUS_RETENTION = Object.freeze({
	completed: 'completed',
	needs_review: 'review',
	failed: 'review',
	partial_failed: 'review',
	canceled: 'review'
});

class ImportRetentionService {
	constructor(options) {
		this.imports = options.imports;
		this.uploadDir = path.resolve(options.uploadDir);
		this.completedDays = nonNegativeNumber(options.completedDays, 7);
		this.reviewDays = nonNegativeNumber(options.reviewDays, 30);
		this.unlinkSync = options.unlinkSync || fs.unlinkSync;
	}

	cleanup(options = {}) {
		const database = this.imports.database;
		const nowMs = parseNow(options.now);
		const counts = { tasks: 0, filesRemoved: 0, alreadyMissing: 0, skippedUnsafe: 0, retainedShared: 0, errors: 0 };
		const jobs = database.prepare(`
			SELECT id, status FROM imports
			WHERE status IN ('completed', 'needs_review', 'failed', 'partial_failed', 'canceled')
			ORDER BY updated_at, id
		`).all();

		for (const candidate of jobs) {
			database.exec('BEGIN IMMEDIATE');
			try {
				const job = database.prepare('SELECT status, updated_at FROM imports WHERE id = ?').get(candidate.id);
				const updatedAt = Date.parse(job?.updated_at || '');
				const currentRetention = STATUS_RETENTION[job?.status];
				const currentDays = currentRetention === 'completed' ? this.completedDays : this.reviewDays;
				if (!job || currentRetention === undefined || !Number.isFinite(updatedAt) || updatedAt > nowMs - currentDays * 24 * 60 * 60 * 1000) {
					database.exec('COMMIT');
					continue;
				}
				const timestamp = new Date(nowMs).toISOString();
				const fileRows = database.prepare(`
					SELECT id, stored_path, locator_json FROM import_files WHERE import_id = ? AND stored_path IS NOT NULL AND stored_path <> ''
				`).all(candidate.id);
				const imageRows = database.prepare(`
					SELECT id, stored_path, source_locator_json FROM import_images WHERE import_id = ? AND stored_path <> ''
				`).all(candidate.id);
				const referencesByPath = groupReferencesByPath(fileRows, imageRows);

				for (const [storedPath, references] of referencesByPath) {
					if (isPathReferencedOutsideImport(database, storedPath, candidate.id)) {
						expireReferences(database, references, timestamp);
						counts.retainedShared += 1;
						continue;
					}

					const safePath = this.getSafeFilePath(storedPath);
					if (!safePath) {
						expireReferences(database, references, timestamp);
						counts.skippedUnsafe += 1;
						continue;
					}
					if (safePath.missing) {
						expireReferences(database, references, timestamp);
						counts.alreadyMissing += 1;
						continue;
					}
					try {
						this.unlinkSync(safePath.path);
						counts.filesRemoved += 1;
					} catch {
						// Keep the original paths and metadata so a later cleanup can retry.
						counts.errors += 1;
						continue;
					}
					expireReferences(database, references, timestamp);
				}
				database.exec('COMMIT');
				counts.tasks += 1;
			} catch (error) {
				try { database.exec('ROLLBACK'); } catch {}
				counts.errors += 1;
				continue;
			}
		}

		return counts;
	}

	getSafeFilePath(storedPath) {
		const absolute = path.resolve(String(storedPath));
		const relative = path.relative(this.uploadDir, absolute);
		if (!relative || relative.startsWith(`..${path.sep}`) || relative === '..' || path.isAbsolute(relative)) return null;
		const rootState = inspectPathComponents(this.uploadDir, 'directory');
		if (rootState !== 'exists') return rootState === 'missing' ? { path: absolute, missing: true } : null;
		const fileState = inspectPathComponents(absolute, 'file');
		if (fileState === 'missing') return { path: absolute, missing: true };
		if (fileState !== 'exists') return null;
		return { path: absolute, missing: false };
	}
}

function groupReferencesByPath(fileRows, imageRows) {
	const groups = new Map();
	for (const row of fileRows) {
		const absolutePath = path.resolve(row.stored_path);
		if (!groups.has(absolutePath)) groups.set(absolutePath, { files: [], images: [] });
		groups.get(absolutePath).files.push(row);
	}
	for (const row of imageRows) {
		const absolutePath = path.resolve(row.stored_path);
		if (!groups.has(absolutePath)) groups.set(absolutePath, { files: [], images: [] });
		groups.get(absolutePath).images.push(row);
	}
	return groups;
}

function isPathReferencedOutsideImport(database, absolutePath, importId) {
	const filePaths = database.prepare(`
		SELECT stored_path FROM import_files
		WHERE import_id <> ? AND stored_path IS NOT NULL AND stored_path <> ''
	`).all(String(importId));
	const imagePaths = database.prepare(`
		SELECT stored_path FROM import_images
		WHERE import_id <> ? AND stored_path <> ''
	`).all(String(importId));
	return [...filePaths, ...imagePaths].some((row) => samePath(row.stored_path, absolutePath));
}

function samePath(left, right) {
	const first = path.resolve(left);
	const second = path.resolve(right);
	return process.platform === 'win32' ? first.toLowerCase() === second.toLowerCase() : first === second;
}

function expireReferences(database, references, timestamp) {
	for (const row of references.files) {
		const locator = withExpiredMetadata(row.locator_json, timestamp);
		database.prepare('UPDATE import_files SET stored_path = NULL, locator_json = ?, updated_at = ? WHERE id = ?')
			.run(JSON.stringify(locator), timestamp, row.id);
	}
	for (const row of references.images) {
		const locator = withExpiredMetadata(row.source_locator_json, timestamp);
		database.prepare('UPDATE import_images SET stored_path = ?, source_locator_json = ? WHERE id = ?')
			.run('', JSON.stringify(locator), row.id);
	}
}

function inspectPathComponents(absolutePath, finalType) {
	const parsedRoot = path.parse(absolutePath).root;
	const parts = path.relative(parsedRoot, absolutePath).split(path.sep).filter(Boolean);
	let current = parsedRoot;
	for (const [index, part] of parts.entries()) {
		current = path.join(current, part);
		let stat;
		try {
			stat = fs.lstatSync(current);
		} catch (error) {
			if (error.code === 'ENOENT') return 'missing';
			return 'unsafe';
		}
		if (stat.isSymbolicLink()) return 'unsafe';
		const final = index === parts.length - 1;
		if (!final && !stat.isDirectory()) return 'unsafe';
		if (final && finalType === 'directory' && !stat.isDirectory()) return 'unsafe';
		if (final && finalType === 'file' && !stat.isFile()) return 'unsafe';
	}
	return 'exists';
}

function withExpiredMetadata(value, timestamp) {
	let locator = {};
	try {
		const parsed = JSON.parse(value || '{}');
		if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) locator = parsed;
	} catch {}
	return { ...locator, expired: true, expiredAt: timestamp };
}

function nonNegativeNumber(value, fallback) {
	const number = Number(value);
	return Number.isFinite(number) ? Math.max(0, number) : fallback;
}

function parseNow(value) {
	if (value === undefined) return Date.now();
	if (value instanceof Date) {
		const timestamp = value.getTime();
		if (Number.isFinite(timestamp)) return timestamp;
		throw new TypeError('cleanup now 必须是有效的日期');
	}
	if (typeof value === 'number') {
		if (Number.isFinite(value)) return value;
		throw new TypeError('cleanup now 必须是有效的日期');
	}
	const parsed = Date.parse(value);
	if (!Number.isFinite(parsed)) throw new TypeError('cleanup now 必须是有效的日期');
	return parsed;
}

module.exports = { ImportRetentionService };

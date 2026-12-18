const crypto = require('node:crypto');

class AnswerAttemptRepository {
	constructor(database) {
		this.database = database;
	}

	recordOutcome(input) {
		const current = input.id ? this.getById(input.id) : null;
		const now = new Date().toISOString();
		const results = input.result ? [...(current?.results || []), input.result] : current?.results || [];
		const status = input.status === 'saved' ? 'saved' : 'pending';
		const resolvedAt = status === 'saved' ? now : null;
		const values = [
			status,
			input.mode || current?.mode || 'answer',
			input.payload.question,
			input.payload.type,
			JSON.stringify(input.payload.options || []),
			JSON.stringify(input.payload.imageUrls || []),
			String(input.proposedAnswer || current?.proposedAnswer || ''),
			String(input.reviewAnswer || current?.reviewAnswer || ''),
			numberOrNull(input.confidence) ?? current?.confidence ?? null,
			numberOrNull(input.reviewConfidence) ?? current?.reviewConfidence ?? null,
			serialize(input.guard) || serialize(current?.guard),
			JSON.stringify(results),
			input.lastError ? String(input.lastError).slice(0, 2000) : null,
			input.questionId || current?.questionId || null,
			now,
			resolvedAt
		];

		if (current) {
			this.database
				.prepare(
					'UPDATE answer_attempts SET status = ?, mode = ?, question_text = ?, type = ?, options_json = ?, image_urls_json = ?, ' +
						'proposed_answer = ?, review_answer = ?, confidence = ?, review_confidence = ?, guard_json = ?, results_json = ?, ' +
						'last_error = ?, question_id = ?, updated_at = ?, resolved_at = ? WHERE id = ?'
				)
				.run(...values, current.id);
			return this.getById(current.id);
		}

		const id = input.id || crypto.randomUUID();
		this.database
			.prepare(
				'INSERT INTO answer_attempts (' +
					'id, status, mode, question_text, type, options_json, image_urls_json, previous_answer_json, ' +
					'proposed_answer, review_answer, confidence, review_confidence, guard_json, results_json, last_error, ' +
					'attempt_count, question_id, created_at, updated_at, resolved_at' +
					') VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?)'
			)
			.run(
				id,
				...values.slice(0, 6),
				serialize(input.previousAnswer),
				...values.slice(6, 14),
				input.createdAt || now,
				values[14],
				values[15]
			);
		return this.getById(id);
	}

	beginRetry(id) {
		const now = new Date().toISOString();
		const result = this.database
			.prepare("UPDATE answer_attempts SET status = 'processing', attempt_count = attempt_count + 1, last_error = NULL, updated_at = ? WHERE id = ? AND status = 'pending'")
			.run(now, String(id));
		return result.changes ? this.getById(id) : null;
	}

	confirm(id, answer, questionId, guard) {
		const now = new Date().toISOString();
		const current = this.getById(id);
		if (!current) return null;
		const results = [...current.results, { kind: 'manual_confirmation', answer, at: now }];
		const result = this.database
			.prepare("UPDATE answer_attempts SET status = 'saved', proposed_answer = ?, review_answer = '', guard_json = ?, results_json = ?, last_error = NULL, question_id = ?, updated_at = ?, resolved_at = ? WHERE id = ? AND status = 'pending'")
			.run(String(answer), serialize(guard), JSON.stringify(results), questionId || null, now, now, String(id));
		if (!result.changes) return null;
		return this.getById(id);
	}

	getById(id) {
		return mapAttempt(this.database.prepare('SELECT * FROM answer_attempts WHERE id = ?').get(String(id)));
	}

	list(options = {}) {
		const limit = Math.min(200, Math.max(1, Number.parseInt(options.limit, 10) || 50));
		const offset = Math.max(0, Number.parseInt(options.offset, 10) || 0);
		const statuses = normalizeStatuses(options.status);
		const placeholders = statuses.map(() => '?').join(', ');
		const where = 'status IN (' + placeholders + ')';
		const total = Number(this.database.prepare('SELECT COUNT(*) AS total FROM answer_attempts WHERE ' + where).get(...statuses).total);
		const items = this.database
			.prepare('SELECT * FROM answer_attempts WHERE ' + where + ' ORDER BY updated_at DESC LIMIT ? OFFSET ?')
			.all(...statuses, limit, offset)
			.map(mapAttempt);
		return { items, total, limit, offset };
	}
}

function normalizeStatuses(value) {
	const allowed = new Set(['pending', 'processing', 'saved']);
	const requested = (Array.isArray(value) ? value : String(value || 'pending').split(','))
		.map((item) => String(item).trim())
		.filter((item) => allowed.has(item));
	return requested.length ? [...new Set(requested)] : ['pending'];
}

function mapAttempt(row) {
	if (!row) return null;
	return {
		id: row.id,
		status: row.status,
		mode: row.mode,
		question: row.question_text,
		type: row.type,
		options: parseJson(row.options_json, []),
		imageUrls: parseJson(row.image_urls_json, []),
		previousAnswer: parseJson(row.previous_answer_json, null),
		proposedAnswer: row.proposed_answer,
		reviewAnswer: row.review_answer,
		confidence: row.confidence,
		reviewConfidence: row.review_confidence,
		guard: parseJson(row.guard_json, null),
		results: parseJson(row.results_json, []),
		lastError: row.last_error,
		attemptCount: row.attempt_count,
		questionId: row.question_id,
		createdAt: row.created_at,
		updatedAt: row.updated_at,
		resolvedAt: row.resolved_at
	};
}

function serialize(value) {
	return value === undefined || value === null ? null : JSON.stringify(value);
}

function numberOrNull(value) {
	const number = Number(value);
	return value === undefined || value === null || value === '' || !Number.isFinite(number) ? null : number;
}

function parseJson(value, fallback) {
	try {
		return value ? JSON.parse(value) : fallback;
	} catch {
		return fallback;
	}
}

module.exports = { AnswerAttemptRepository };

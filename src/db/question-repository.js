const crypto = require('node:crypto');
const { createQuestionRecord, normalizeSearchText } = require('../domain/question-record');

class QuestionRepository {
	constructor(database) {
		this.database = database;
	}

	upsert(input) {
		const record = createQuestionRecord(input);
		const matches = this.database.prepare('SELECT * FROM questions WHERE fingerprint_v2 = ? LIMIT 2').all(record.fingerprintV2);
		if (matches.length > 1) {
			const error = new Error('该题目与题库中的多道历史题目存在规范化冲突，需要人工核对');
			error.status = 409;
			error.code = 'QUESTION_IDENTITY_CONFLICT';
			throw error;
		}
		const legacyMatch = matches.length ? null : this.database.prepare('SELECT * FROM questions WHERE fingerprint = ?').get(record.fingerprint);
		const existing = matches[0] || (legacyMatch?.fingerprint_v2 === record.fingerprintV2 ? legacyMatch : null);
		const now = new Date().toISOString();

		if (existing) {
			this.database
				.prepare(`
					UPDATE questions
					SET question_text = ?, normalized_text = ?, normalized_text_v2 = ?, fingerprint_v2 = ?, type = ?, options_json = ?,
						answer = ?, explanation = ?, confidence = ?, source = ?,
						import_id = COALESCE(?, import_id), updated_at = ?
					WHERE id = ?
				`)
				.run(
					record.questionText,
					record.normalizedText,
					record.normalizedTextV2,
					record.fingerprintV2,
					record.type,
					JSON.stringify(record.options),
					record.answer || existing.answer,
					record.explanation || existing.explanation,
					record.confidence ?? existing.confidence,
					record.source,
					record.importId,
					now,
					existing.id
				);
			return this.getById(existing.id);
		}

		if (legacyMatch) {
			record.fingerprint = crypto
				.createHash('sha256')
				.update(`identity-v2:${record.fingerprint}:${record.fingerprintV2}`)
				.digest('hex');
		}

		this.database
			.prepare(`
				INSERT INTO questions (
					id, fingerprint, fingerprint_v2, question_text, normalized_text, normalized_text_v2, type, options_json,
					answer, explanation, confidence, source, import_id, created_at, updated_at
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
			`)
			.run(
				record.id,
				record.fingerprint,
				record.fingerprintV2,
				record.questionText,
				record.normalizedText,
				record.normalizedTextV2,
				record.type,
				JSON.stringify(record.options),
				record.answer,
				record.explanation,
				record.confidence,
				record.source,
				record.importId,
				now,
				now
			);

		return this.getById(record.id);
	}

	bulkUpsert(items) {
		if (!Array.isArray(items)) throw new Error('questions 必须是数组');
		this.database.exec('BEGIN IMMEDIATE');
		try {
			const result = items.map((item) => this.upsert(item));
			this.database.exec('COMMIT');
			return result;
		} catch (error) {
			this.database.exec('ROLLBACK');
			throw error;
		}
	}

	getById(id) {
		return mapQuestion(this.database.prepare('SELECT * FROM questions WHERE id = ?').get(String(id)));
	}

	list(options = {}) {
		const limit = Math.min(200, Math.max(1, Number.parseInt(options.limit, 10) || 50));
		const offset = Math.max(0, Number.parseInt(options.offset, 10) || 0);
		return this.database
			.prepare('SELECT * FROM questions ORDER BY updated_at DESC LIMIT ? OFFSET ?')
			.all(limit, offset)
			.map(mapQuestion);
	}

	delete(id) {
		return this.database.prepare('DELETE FROM questions WHERE id = ?').run(String(id)).changes > 0;
	}

	clear() {
		return Number(this.database.prepare('DELETE FROM questions').run().changes) || 0;
	}


	findExact(input) {
		const matches = this.findExactCandidates(input);
		return matches.length === 1 ? matches[0] : null;
	}

	findExactCandidates(input) {
		const record = createQuestionRecord(input);
		const matches = this.database
			.prepare('SELECT * FROM questions WHERE fingerprint_v2 = ? LIMIT 3')
			.all(record.fingerprintV2)
			.map(mapQuestion);
		if (matches.length) return matches;
		const legacy = this.database.prepare('SELECT * FROM questions WHERE fingerprint = ?').get(record.fingerprint);
		return legacy?.fingerprint_v2 === record.fingerprintV2 ? [mapQuestion(legacy)] : [];
	}

	search(query, options = {}) {
		const normalizedQuery = normalizeSearchText(query);
		if (!normalizedQuery) return [];
		const limit = Math.min(50, Math.max(1, Number.parseInt(options.limit, 10) || 10));
		const candidates = new Map();

		const exactRows = this.database
			.prepare('SELECT * FROM questions WHERE normalized_text = ? LIMIT ?')
			.all(normalizedQuery, limit);
		for (const row of exactRows) candidates.set(row.id, { row, score: 1 });

		if (normalizedQuery.length >= 3 && candidates.size < limit) {
			try {
				const ftsRows = this.database
					.prepare(`
						SELECT questions.*
						FROM question_search
						JOIN questions ON questions.id = question_search.question_id
						WHERE question_search MATCH ?
						LIMIT ?
					`)
					.all(buildFtsQuery(normalizedQuery), Math.max(limit * 8, 40));
			for (const row of ftsRows) addCandidate(candidates, row, normalizedQuery);
			} catch {
				// LIKE fallback below still supports databases without trigram tokenization.
			}
		}

		if (candidates.size < limit) {
			const like = `%${normalizedQuery}%`;
			const likeRows = this.database
				.prepare('SELECT * FROM questions WHERE normalized_text LIKE ? LIMIT ?')
				.all(like, Math.max(limit * 4, 20));
			for (const row of likeRows) addCandidate(candidates, row, normalizedQuery);
		}

		return [...candidates.values()]
			.sort((left, right) => right.score - left.score || right.row.updated_at.localeCompare(left.row.updated_at))
			.slice(0, limit)
			.map(({ row, score }) => ({ ...mapQuestion(row), score: Number(score.toFixed(4)) }));
	}

	count() {
		return Number(this.database.prepare('SELECT COUNT(*) AS count FROM questions').get().count);
	}

	countByImport(importId) {
		return Number(this.database.prepare('SELECT COUNT(*) AS count FROM import_questions WHERE import_id = ?').get(String(importId)).count);
	}
}

function addCandidate(candidates, row, query) {
	const score = similarityScore(query, row.normalized_text);
	const existing = candidates.get(row.id);
	if (!existing || score > existing.score) candidates.set(row.id, { row, score });
}

function buildFtsQuery(value) {
	const grams = new Set();
	for (let index = 0; index <= value.length - 3; index += 1) grams.add(value.slice(index, index + 3));
	return [...grams]
		.slice(0, 24)
		.map((gram) => `"${gram.replace(/"/g, '""')}"`)
		.join(' OR ');
}

function similarityScore(query, candidate) {
	if (query === candidate) return 1;
	if (candidate.includes(query) || query.includes(candidate)) {
		const lengthRatio = Math.min(query.length, candidate.length) / Math.max(query.length, candidate.length);
		return 0.88 + lengthRatio * 0.1;
	}
	return diceCoefficient(query, candidate);
}

function diceCoefficient(left, right) {
	const leftPairs = ngrams(left, 2);
	const rightPairs = ngrams(right, 2);
	if (!leftPairs.length || !rightPairs.length) return left === right ? 1 : 0;
	let overlap = 0;
	const remaining = new Map();
	for (const value of rightPairs) remaining.set(value, (remaining.get(value) || 0) + 1);
	for (const value of leftPairs) {
		const count = remaining.get(value) || 0;
		if (count > 0) {
			overlap += 1;
			remaining.set(value, count - 1);
		}
	}
	return (2 * overlap) / (leftPairs.length + rightPairs.length);
}

function ngrams(value, size) {
	const result = [];
	for (let index = 0; index <= value.length - size; index += 1) result.push(value.slice(index, index + size));
	return result;
}

function mapQuestion(row) {
	if (!row) return null;
	return {
		id: row.id,
		fingerprintV2: row.fingerprint_v2 || null,
		question: row.question_text,
		type: row.type,
		options: parseJsonArray(row.options_json),
		answer: row.answer,
		explanation: row.explanation,
		confidence: row.confidence,
		source: row.source,
		importId: row.import_id,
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

module.exports = { QuestionRepository, similarityScore };

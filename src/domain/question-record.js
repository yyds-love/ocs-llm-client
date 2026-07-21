const crypto = require('node:crypto');
const { normalizeQuestionPayload } = require('../lib/answer-normalizer');

function createQuestionRecord(input = {}) {
	const payload = normalizeQuestionPayload(input);
	const normalizedText = normalizeSearchText(payload.question);
	if (!normalizedText) throw new Error('题目内容不能为空');

	const options = payload.options;
	const fingerprintSource = JSON.stringify({
		question: normalizedText,
		type: payload.type,
		options: options.map(normalizeSearchText)
	});

	return {
		id: String(input.id || crypto.randomUUID()),
		fingerprint: crypto.createHash('sha256').update(fingerprintSource).digest('hex'),
		questionText: payload.question,
		normalizedText,
		type: payload.type,
		options,
		answer: normalizeAnswer(input.answer),
		explanation: String(input.explanation || '').trim(),
		confidence: normalizeConfidence(input.confidence),
		source: String(input.source || 'manual').trim() || 'manual',
		importId: input.importId ? String(input.importId) : null
	};
}

function normalizeSearchText(value) {
	return String(value || '')
		.normalize('NFKC')
		.toLowerCase()
		.replace(/^\s*\d{1,6}\s*[.、)）:]\s*/, '')
		.replace(/^\s*[【[]?(?:单选|多选|判断|填空|简答|阅读理解|完形填空)题?[】\]]?\s*/, '')
		.replace(/[^\p{L}\p{N}]+/gu, '');
}

function normalizeAnswer(value) {
	if (Array.isArray(value)) return value.map((item) => String(item).trim()).filter(Boolean).join(';');
	return String(value || '').trim();
}

function normalizeConfidence(value) {
	if (value === '' || value === undefined || value === null) return null;
	const parsed = Number(value);
	return Number.isFinite(parsed) ? Math.min(1, Math.max(0, parsed)) : null;
}

module.exports = { createQuestionRecord, normalizeSearchText };

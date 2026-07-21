const { evaluateAnswerGuard } = require('../lib/answer-guard');
const { askLLM } = require('../lib/llm-provider');
const { normalizeQuestionPayload } = require('../lib/answer-normalizer');
const { normalizeSearchText } = require('../domain/question-record');

const CHOICE_TYPES = new Set(['single', 'multiple', 'reader', 'fill']);
const CRITICAL_PHRASES = [
	'不属于',
	'属于',
	'不包括',
	'包括',
	'不正确',
	'正确',
	'错误',
	'不可以',
	'可以',
	'不能',
	'不得',
	'禁止',
	'允许',
	'不应',
	'应该',
	'没有',
	'除外',
	'至少',
	'至多',
	'不大于',
	'不小于',
	'大于',
	'小于'
];

class QuestionService {
	constructor(options) {
		this.questions = options.questions;
		this.modelConfig = options.modelConfig;
		this.searchAnswerThreshold = options.searchAnswerThreshold;
	}

	findAnswers(query, limit) {
		return this.questions.search(query, { limit });
	}

	save(input) {
		return this.questions.upsert(input);
	}

	saveMany(items, defaults = {}) {
		return this.questions.bulkUpsert(items.map((item) => ({ ...defaults, ...item })));
	}

	async answer(input) {
		const payload = normalizeQuestionPayload(input);
		if (!payload.question) throw httpError(400, 'question 不能为空');

		const exact = this.questions.findExact(payload);
		if (exact?.answer) return { source: 'database', matched: exact, score: 1 };

		const [similar] = this.questions.search(payload.question, { limit: 1 });
		if (
			similar?.answer &&
			similar.score >= this.searchAnswerThreshold &&
			isSafeReusableMatch(payload, similar)
		) {
			return { source: 'database', matched: similar, score: similar.score };
		}

		if (!this.modelConfig.apiKey) throw httpError(503, '尚未配置 LLM_API_KEY，数据库中也没有匹配答案');
		const result = await askLLM(this.modelConfig, payload);
		const guard = evaluateAnswerGuard(this.modelConfig, payload, result);
		if (!guard.allowed) {
			return {
				source: 'ai',
				answer: '',
				proposedAnswer: result.answer,
				confidence: result.confidence,
				guard
			};
		}

		const saved = this.questions.upsert({
			...payload,
			answer: result.answer,
			confidence: result.confidence,
			source: 'ai'
		});
		return { source: 'ai', matched: saved, score: 1, guard };
	}
}

function isSafeReusableMatch(payload, candidate) {
	if (!candidate || payload.type !== candidate.type) return false;
	if (!sameCriticalFacts(payload.question, candidate.question)) return false;

	if (CHOICE_TYPES.has(payload.type)) {
		if (!payload.options.length || !candidate.options?.length) return false;
		const requestedOptions = payload.options.map(normalizeSearchText);
		const storedOptions = candidate.options.map(normalizeSearchText);
		if (requestedOptions.length !== storedOptions.length) return false;
		if (requestedOptions.some((option, index) => option !== storedOptions[index])) return false;
	}

	return true;
}

function sameCriticalFacts(left, right) {
	const leftText = normalizeSearchText(left);
	const rightText = normalizeSearchText(right);
	return JSON.stringify(extractCriticalFacts(leftText)) === JSON.stringify(extractCriticalFacts(rightText));
}

function extractCriticalFacts(text) {
	const phrases = CRITICAL_PHRASES.filter((phrase) => text.includes(phrase));
	const numbers = text.match(/\d+(?:\.\d+)?/g) || [];
	return { phrases, numbers };
}

function httpError(status, message) {
	const error = new Error(message);
	error.status = status;
	return error;
}

module.exports = { QuestionService, isSafeReusableMatch };

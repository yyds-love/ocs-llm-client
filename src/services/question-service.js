const { evaluateAnswerGuard, shouldRunAnswerReview } = require('../lib/answer-guard');
const { askLLM, reviewLLMAnswer } = require('../lib/llm-provider');
const { normalizeQuestionPayload } = require('../lib/answer-normalizer');
const { normalizeIdentityText } = require('../domain/question-record');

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
		this.answerAttempts = options.answerAttempts || null;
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

	async answer(input, runOptions = {}) {
		const payload = normalizeQuestionPayload(input);
		if (!payload.question) throw httpError(400, 'question 不能为空');
		const forceRefresh = Boolean(runOptions.forceRefresh || input.forceRefresh || input.reanalyze);
		const attemptId = runOptions.attemptId || null;
		const mode = forceRefresh ? 'reanalyze' : 'answer';

		const exactCandidates = this.questions.findExactCandidates(payload);
		if (exactCandidates.length > 1) {
			const message = '该题目与多道历史题目存在身份冲突，请先人工核对，暂不能复用题库答案';
			if (this.answerAttempts) {
				return this.recordPending({
					attemptId,
					mode,
					payload,
					previousAnswer: null,
					lastError: message,
					guard: { allowed: false, issues: [message], warnings: [] }
				});
			}
			const error = httpError(409, message);
			error.code = 'QUESTION_IDENTITY_CONFLICT';
			throw error;
		}
		const exact = exactCandidates[0] || null;
		if (!forceRefresh && exact?.answer) return databaseAnswer(exact, 1);

		const [similar] = exactCandidates.length ? [] : this.questions.search(payload.question, { limit: 1 });
		if (
			!forceRefresh &&
			similar?.answer &&
			similar.score >= this.searchAnswerThreshold &&
			isSafeReusableMatch(payload, similar)
		) {
			return databaseAnswer(similar, similar.score);
		}

		const previousAnswer = exact?.answer
			? exact
			: similar?.answer &&
				similar.score >= this.searchAnswerThreshold &&
				isSafeReusableMatch(payload, similar)
			? similar
			: null;
		if (!this.modelConfig.apiKey) {
			const message = '尚未配置 LLM_API_KEY，数据库中也没有匹配答案';
			if (this.answerAttempts) return this.recordPending({ attemptId, mode, payload, previousAnswer, lastError: message });
			throw httpError(503, message);
		}

		let result;
		try {
			result = await askLLM(this.modelConfig, payload);
		} catch (error) {
			if (this.answerAttempts) {
				return this.recordPending({
					attemptId,
					mode,
					payload,
					previousAnswer,
					lastError: error.message || '模型请求失败',
					result: { kind: 'model_error', error: error.message || '模型请求失败', at: new Date().toISOString() }
				});
			}
			throw error;
		}

		const shouldReview =
			forceRefresh || shouldRunAnswerReview({ ...this.modelConfig, reviewEnabled: true }, payload, result);
		let review;
		if (shouldReview) {
			try {
				review = await reviewLLMAnswer(this.modelConfig, payload, result);
			} catch (error) {
				review = { checked: true, passed: false, error: error.message || '独立复核调用失败' };
			}
		}
		const guard = evaluateAnswerGuard(
			{ ...this.modelConfig, reviewEnabled: shouldReview || this.modelConfig.reviewEnabled },
			payload,
			result,
			review
		);
		if (forceRefresh && (!review?.checked || review.error || !review.passed)) {
			guard.allowed = false;
			guard.issues = [...guard.issues, review?.error ? '独立复核调用失败：' + review.error : '强制重分析未通过独立复核'];
			guard.review = review || { checked: false, passed: false };
		}
		if (!guard.allowed) {
			return this.recordPending({
				attemptId,
				mode,
				payload,
				previousAnswer,
				proposedAnswer: result.answer,
				reviewAnswer: review?.answer,
				confidence: result.confidence,
				reviewConfidence: review?.confidence,
				guard,
				result: summarizeResult(result, review, guard),
				lastError: guard.issues.join('；') || null
			});
		}

		let saved;
		let attempt;
		this.withTransaction(() => {
			saved = this.questions.upsert({
				...payload,
				answer: result.answer,
				confidence: result.confidence,
				source: 'ai'
			});
			if (this.answerAttempts) {
				attempt = this.answerAttempts.recordOutcome({
					id: attemptId,
					status: 'saved',
					mode,
					payload,
					previousAnswer,
					proposedAnswer: result.answer,
					reviewAnswer: review?.answer,
					confidence: result.confidence,
					reviewConfidence: review?.confidence,
					guard,
					questionId: saved.id,
					result: summarizeResult(result, review, guard)
				});
			}
		});
		return {
			source: 'ai',
			answer: saved.answer,
			matched: saved,
			score: 1,
			guard,
			status: 'saved',
			deliveryStatus: 'returned',
			storageStatus: 'saved',
			saved: true,
			pending: false,
			attemptId: attempt?.id || attemptId || undefined
		};
	}

	listAnswerAttempts(options) {
		if (!this.answerAttempts) throw httpError(503, '答题恢复队列不可用');
		return this.answerAttempts.list(options);
	}

	queueAnswerRetry(id) {
		if (!this.answerAttempts) throw httpError(503, '答题恢复队列不可用');
		if (!this.answerAttempts.getById(id)) throw httpError(404, '答题记录不存在');
		const attempt = this.answerAttempts.beginRetry(id);
		if (!attempt) throw httpError(409, '该答题记录当前不能重新分析');
		return attempt;
	}

	async retryAnswerAttempt(id) {
		const attempt = this.answerAttempts?.getById(id);
		if (!attempt) throw httpError(404, '答题记录不存在');
		return this.answer(
			{
				question: attempt.question,
				type: attempt.type,
				options: attempt.options,
				imageUrls: attempt.imageUrls
			},
			{ attemptId: attempt.id, forceRefresh: true }
		);
	}

	failAnswerAttempt(id, error) {
		const attempt = this.answerAttempts?.getById(id);
		if (!attempt || attempt.status !== 'processing') return null;
		return this.answerAttempts.recordOutcome({
			id: attempt.id,
			mode: 'reanalyze',
			payload: attempt,
			previousAnswer: attempt.previousAnswer,
			proposedAnswer: attempt.proposedAnswer,
			reviewAnswer: attempt.reviewAnswer,
			confidence: attempt.confidence,
			reviewConfidence: attempt.reviewConfidence,
			guard: attempt.guard,
			lastError: error?.message || '重新分析失败'
		});
	}

	confirmAnswerAttempt(id, answer) {
		if (!this.answerAttempts) throw httpError(503, '答题恢复队列不可用');
		const attempt = this.answerAttempts.getById(id);
		if (!attempt) throw httpError(404, '答题记录不存在');
		if (attempt.status === 'processing') throw httpError(409, '该答题记录正在重新分析，请等待本次处理完成后再确认');
		if (attempt.status !== 'pending') throw httpError(409, '该答题记录已处理');
		const normalizedAnswer = String(answer || '').trim();
		if (!normalizedAnswer) throw httpError(400, '确认答案不能为空');

		let saved;
		let updated;
		this.withTransaction(() => {
			saved = this.questions.upsert({
				question: attempt.question,
				type: attempt.type,
				options: attempt.options,
				answer: normalizedAnswer,
				source: 'manual-answer-review'
			});
			updated = this.answerAttempts.confirm(id, normalizedAnswer, saved.id, {
				allowed: true,
				manual: true,
				issues: [],
				warnings: []
			});
			if (!updated) throw httpError(409, '该答题记录已被其他操作处理，请刷新后重试');
		});
		return { status: 'saved', question: saved, attempt: updated };
	}

	recordPending(input) {
		const attempt = this.answerAttempts?.recordOutcome({ ...input, id: input.attemptId || undefined, status: 'pending' });
		return {
			source: 'ai',
			answer: '',
			proposedAnswer: input.proposedAnswer || '',
			reviewAnswer: input.reviewAnswer || '',
			confidence: input.confidence,
			reviewConfidence: input.reviewConfidence,
			guard: input.guard,
			status: 'pending',
			deliveryStatus: 'returned',
			storageStatus: 'pending',
			saved: false,
			pending: true,
			attemptId: attempt?.id || input.attemptId || undefined,
			error: input.lastError || undefined
		};
	}

	withTransaction(callback) {
		const database = this.answerAttempts?.database;
		if (!database) return callback();
		database.exec('BEGIN IMMEDIATE');
		try {
			const result = callback();
			database.exec('COMMIT');
			return result;
		} catch (error) {
			database.exec('ROLLBACK');
			throw error;
		}
	}
}

function databaseAnswer(matched, score) {
	return {
		source: 'database',
		answer: matched.answer,
		matched,
		score,
		status: 'saved',
		deliveryStatus: 'returned',
		storageStatus: 'saved',
		saved: true,
		pending: false
	};
}

function summarizeResult(result, review, guard) {
	return {
		kind: 'model_result',
		answer: result.answer,
		confidence: result.confidence,
		model: result.model,
		modelMode: result.modelMode,
		fallback: result.fallback,
		review: review
			? { checked: review.checked, passed: review.passed, answer: review.answer, confidence: review.confidence, error: review.error }
			: null,
		guard,
		at: new Date().toISOString()
	};
}

function isSafeReusableMatch(payload, candidate) {
	if (!candidate || payload.type !== candidate.type) return false;
	if (!sameCriticalFacts(payload.question, candidate.question)) return false;

	if (CHOICE_TYPES.has(payload.type)) {
		if (!payload.options.length || !candidate.options?.length) return false;
		const requestedOptions = payload.options.map(normalizeIdentityText);
		const storedOptions = candidate.options.map(normalizeIdentityText);
		if (requestedOptions.length !== storedOptions.length) return false;
		if (requestedOptions.some((option, index) => option !== storedOptions[index])) return false;
	}

	return true;
}

function sameCriticalFacts(left, right) {
	const leftText = normalizeIdentityText(left);
	const rightText = normalizeIdentityText(right);
	return JSON.stringify(extractCriticalFacts(leftText)) === JSON.stringify(extractCriticalFacts(rightText));
}

function extractCriticalFacts(text) {
	const phrases = CRITICAL_PHRASES.filter((phrase) => text.includes(phrase));
	const numbers = text.match(/[+-]?\d+(?:[.,]\d+)?(?:%|‰)?[\p{L}°℃℉]*/gu) || [];
	const operators = text.match(/[+\-×÷±=<>≤≥≠≈]/gu) || [];
	return { phrases, numbers, operators };
}

function httpError(status, message) {
	const error = new Error(message);
	error.status = status;
	return error;
}

module.exports = { QuestionService, isSafeReusableMatch };

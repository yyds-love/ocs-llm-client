const { normalizeQuestionPayload } = require('../lib/answer-normalizer');

class ImportResultService {
	constructor(options) {
		this.imports = options.imports;
		this.questions = options.questions;
		this.questionService = options.questionService;
	}

	get(importId) {
		const job = this.imports.getById(importId);
		if (!job) throw httpError(404, '导入任务不存在');
		const regions = this.imports.listRegions(importId);
		const items = regions.flatMap((region) => region.questions.map((question, index) => this.mapResult(region, question, index)));
		return {
			importId: job.id,
			items,
			summary: summarize(items, regions)
		};
	}

	listPending(options = {}) {
		const limit = Math.min(100, Math.max(1, Number.parseInt(options.limit, 10) || 10));
		const offset = Math.max(0, Number.parseInt(options.offset, 10) || 0);
		const jobs = this.imports
			.listByStatuses(['needs_review'], 500)
			.sort((left, right) => String(right.updatedAt).localeCompare(String(left.updatedAt)));
		const items = jobs.flatMap((job) => this.get(job.id).items
			.filter((item) => item.status === 'pending_review')
			.map((item) => ({
				...item,
				importId: job.id,
				importCreatedAt: job.createdAt,
				importUpdatedAt: job.updatedAt
			})));
		return {
			total: items.length,
			count: Math.min(limit, Math.max(0, items.length - offset)),
			items: items.slice(offset, offset + limit)
		};
	}

	confirm(importId, input = {}) {
		const job = this.imports.getById(importId);
		if (!job) throw httpError(404, '导入任务不存在');
		const resultId = String(input.resultId || '');
		const regions = this.imports.listRegions(importId);
		let target;
		for (const region of regions) {
			const index = region.questions.findIndex((question, questionIndex) => getResultId(region, question, questionIndex) === resultId);
			if (index >= 0) {
				target = { region, index, question: region.questions[index] };
				break;
			}
		}
		if (!target) throw httpError(404, '待确认题目不存在');
		if (getImportStatus(target.question) !== 'pending_review') throw httpError(409, '该题目已经处理');

		const correction = input.question || {};
		const payload = normalizeQuestionPayload({
			...target.question,
			...correction,
			answer: correction.answer ?? target.question.proposedAnswer ?? target.question.answer
		});
		const answer = String(correction.answer ?? target.question.proposedAnswer ?? target.question.answer ?? '').trim();
		if (!payload.question) throw httpError(400, '题目内容不能为空');
		if (!answer) throw httpError(400, '确认答案不能为空');

		const saved = this.questionService.save({
			...payload,
			answer,
			explanation: correction.explanation ?? target.question.explanation,
			confidence: correction.confidence ?? target.question.confidence,
			importId: job.id,
			source: 'image-confirmed'
		});
		this.imports.linkQuestions(job.id, [saved.id], target.region.id);
		const updatedQuestion = {
			...target.question,
			...payload,
			answer,
			explanation: correction.explanation ?? target.question.explanation,
			proposedAnswer: undefined,
			importStatus: 'confirmed',
			questionId: saved.id,
			confirmedAt: new Date().toISOString(),
			validation: { ...(target.question.validation || {}), allowed: true, issues: [] }
		};
		target.region.questions[target.index] = updatedQuestion;
		this.imports.setRegionQuestions(target.region.id, target.region.questions);

		const results = this.get(job.id);
		const pending = results.summary.pendingReview;
		const emptyRegions = results.summary.emptyRegions;
		const status = pending > 0 || emptyRegions > 0 ? 'needs_review' : 'completed';
		const error = pending > 0
			? `${pending} 道题的答案需要人工确认`
			: emptyRegions > 0
				? `${emptyRegions} 个图片区域未识别出题目，请检查是否漏题`
				: null;
		this.imports.setStatus(job.id, status, { questionCount: results.summary.total, error });
		const updated = this.imports.setProgress(job.id, {
			stage: 'completed',
			completed: 1,
			total: 1,
			message: pending > 0
				? `已确认入库，剩余 ${pending} 道待确认`
				: `确认完成：入库 ${results.summary.saved + results.summary.confirmed}，重复跳过 ${results.summary.duplicate}`
		});
		return { import: updated, results: this.get(job.id), item: saved };
	}

	mapResult(region, question, index) {
		const status = getImportStatus(question);
		const matched = question.questionId ? this.questions.getById(question.questionId) : this.questions.findExact(question);
		return {
			id: getResultId(region, question, index),
			sourceRow: question.sourceRow || '',
			regionId: region.id,
			imageId: region.imageId,
			regionIndex: region.regionIndex,
			status,
			question: question.question,
			type: question.type,
			options: Array.isArray(question.options) ? question.options : [],
			answer: question.answer || '',
			proposedAnswer: question.proposedAnswer || '',
			explanation: question.explanation || '',
			confidence: question.confidence,
			validation: question.validation || { allowed: true, issues: [], warnings: [] },
			questionId: question.questionId || matched?.id || null,
			matchedQuestion: status === 'duplicate' ? matched : null
		};
	}
}

function summarize(items, regions) {
	return {
		total: items.length,
		saved: items.filter((item) => item.status === 'saved').length,
		confirmed: items.filter((item) => item.status === 'confirmed').length,
		duplicate: items.filter((item) => item.status === 'duplicate').length,
		pendingReview: items.filter((item) => item.status === 'pending_review').length,
		emptyRegions: regions.filter((region) => region.status === 'completed' && region.questions.length === 0).length
	};
}

function getResultId(region, question, index) {
	return question.resultId || `${region.id}:${index}`;
}

function getImportStatus(question) {
	if (question.importStatus) return question.importStatus;
	return question.validation?.allowed === false ? 'pending_review' : 'saved';
}

function httpError(status, message) {
	const error = new Error(message);
	error.status = status;
	return error;
}

module.exports = { ImportResultService };

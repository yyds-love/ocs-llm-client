const { normalizeModelAnswer, normalizeQuestionPayload } = require('../lib/answer-normalizer');
const { evaluateAnswerGuard } = require('../lib/answer-guard');

const REVIEW_STATUSES = new Set(['pending_review', 'conflict', 'answer_conflict']);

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
		const images = new Map((job.images || []).map((image) => [image.id, image]));
		const items = regions.flatMap((region) => region.questions.map((question, index) => this.mapResult(region, question, index, images.get(region.imageId))));
		for (const result of this.imports.listDocumentResults(importId)) items.push(this.mapDocumentResult(result));
		return { importId: job.id, items, summary: summarize(items, regions) };
	}

	listPending(options = {}) {
		const limit = Math.min(100, Math.max(1, Number.parseInt(options.limit, 10) || 10));
		const offset = Math.max(0, Number.parseInt(options.offset, 10) || 0);
		const jobs = this.imports
			.listByStatuses(['needs_review', 'partial_failed', 'failed', 'canceled', 'waiting_configuration'], 500)
			.sort((left, right) => String(right.updatedAt).localeCompare(String(left.updatedAt)));
		const items = jobs.flatMap((job) => this.get(job.id).items
			.filter((item) => REVIEW_STATUSES.has(item.status))
			.map((item) => ({ ...item, importId: job.id, importCreatedAt: job.createdAt, importUpdatedAt: job.updatedAt })));
		return { total: items.length, count: items.slice(offset, offset + limit).length, items: items.slice(offset, offset + limit) };
	}

	confirm(importId, input = {}) {
		const database = this.imports.database;
		database.exec('SAVEPOINT confirm_import_result');
		try {
			const job = this.imports.getById(importId);
			if (!job) throw httpError(404, '导入任务不存在');
			const target = this.findTarget(job.id, String(input.resultId || ''));
			if (!target) throw httpError(404, '待确认题目不存在');
			if (!REVIEW_STATUSES.has(target.status)) throw httpError(409, '该题目已经处理');

			const correction = input.question || {};
			const payload = normalizeQuestionPayload({ ...target.question, ...correction });
			const rawAnswer = correction.answer ?? target.question.proposedAnswer ?? target.question.answer;
			if (!payload.question) throw httpError(400, '题目内容不能为空');
			if (rawAnswer === null || rawAnswer === undefined || !String(rawAnswer).trim()) throw httpError(400, '确认答案不能为空');

			let normalized;
			try {
				normalized = normalizeModelAnswer({ answer: rawAnswer }, payload);
				const guard = evaluateAnswerGuard({
					accuracyGuardEnabled: true,
					blockLowConfidence: false,
					validateReaderAnswerCount: true,
					validateCompletionAnswerCount: true
				}, payload, normalized);
				if (!guard.allowed) throw new Error(guard.issues.join('；'));
			} catch (error) {
				throw httpError(400, `确认答案格式错误：${error.message}`);
			}

			const matches = this.questions.findExactCandidates(payload);
			if (matches.length > 1) throw httpError(409, '题库中存在多道身份冲突题目，请先人工核对历史记录');
			const existing = matches[0];
			if (existing?.answer && !sameAnswer(existing.answer, normalized.answer, payload) && input.conflictResolution !== 'replace') {
				throw httpError(409, '确认答案与题库已有答案不同，请明确选择替换已有答案后重试');
			}
			const saved = this.questionService.save({
				...payload,
				answer: normalized.answer,
				explanation: correction.explanation ?? target.question.explanation,
				confidence: correction.confidence ?? target.question.confidence,
				importId: job.id,
				source: target.document ? 'document-confirmed' : 'image-confirmed'
			});
			database.prepare(`
				INSERT OR IGNORE INTO import_questions (import_id, question_id, region_id, created_at)
				VALUES (?, ?, ?, ?)
			`).run(job.id, saved.id, target.region?.id || null, new Date().toISOString());

			const updatedQuestion = {
				...target.question,
				...payload,
				answer: normalized.answer,
				explanation: correction.explanation ?? target.question.explanation,
				proposedAnswer: undefined,
				answerConflict: false,
				conflict: false,
				answerSource: 'manual',
				source: { ...asObject(target.question.source), answerSource: 'manual', conflict: false },
				importStatus: 'confirmed',
				status: 'confirmed',
				questionId: saved.id,
				confirmedAt: new Date().toISOString(),
				validation: { ...asObject(target.question.validation), allowed: true, issues: [], conflict: false }
			};
			if (target.document) {
				if (!this.imports.updateDocumentResult(target.question.id, updatedQuestion, 'confirmed', saved.id)) throw httpError(409, '导入结果已变化，请刷新后重试');
			} else {
				target.region.questions[target.index] = updatedQuestion;
				this.imports.setRegionQuestions(target.region.id, target.region.questions);
			}

			const results = this.get(job.id);
			const updatedJob = this.imports.getById(job.id);
			const updated = this.updateJobAfterConfirmation(updatedJob, results);
			database.exec('RELEASE SAVEPOINT confirm_import_result');
			return { import: updated, results, item: saved };
		} catch (error) {
			database.exec('ROLLBACK TO SAVEPOINT confirm_import_result');
			database.exec('RELEASE SAVEPOINT confirm_import_result');
			throw error;
		}
	}

	findTarget(importId, resultId) {
		const document = this.imports.listDocumentResults(importId).find((result) => result.id === resultId);
		if (document) return { document: true, question: document, status: document.status };
		for (const region of this.imports.listRegions(importId)) {
			const index = region.questions.findIndex((question, questionIndex) => getResultId(region, question, questionIndex) === resultId);
			if (index >= 0) return { region, index, question: region.questions[index], status: getImportStatus(region.questions[index]) };
		}
		return null;
	}

	updateJobAfterConfirmation(job, results) {
		const files = job.files || [];
		const sources = [...files, ...(job.images || [])];
		const pending = results.summary.pendingReview;
		const empty = results.summary.emptyRegions;
		let status;
		if (['processing', 'pending_ocr', 'canceled'].includes(job.status)) status = job.status;
		else if (sources.some((file) => file.status === 'waiting_configuration')) status = 'waiting_configuration';
		else if (sources.some((file) => ['failed', 'partial_failed', 'canceled'].includes(file.status))) status = 'partial_failed';
		else if (['failed', 'partial_failed'].includes(job.status)) status = job.status;
		else if (sources.some((file) => ['pending', 'processing'].includes(file.status))) status = 'processing';
		else status = pending > 0 || empty > 0 ? 'needs_review' : 'completed';
		const finished = ['completed', 'needs_review'].includes(status);
		const error = !finished ? job.error : pending > 0
			? `${pending} 道题的答案需要人工确认`
			: empty > 0 ? `${empty} 个图片区域未识别出题目，请检查是否漏题` : null;
		this.imports.setStatus(job.id, status, { questionCount: results.summary.total, error });
		return this.imports.setProgress(job.id, {
			stage: finished ? 'completed' : job.progress.stage,
			completed: finished ? 1 : job.progress.completed,
			total: finished ? 1 : job.progress.total,
			message: pending > 0
				? `已确认入库，剩余 ${pending} 道待确认`
				: finished ? `确认完成：入库 ${results.summary.saved + results.summary.confirmed}，重复跳过 ${results.summary.duplicate}` : job.progress.message
		});
	}

	mapDocumentResult(result) {
		const source = asObject(result.source);
		const answerSource = result.answerSource || source.answerSource || 'unknown';
		return this.attachMatch({
			...result,
			options: Array.isArray(result.options) ? result.options : [],
			answer: result.answer || '',
			proposedAnswer: result.proposedAnswer || '',
			answerSource,
			source: { ...source, answerSource },
			validation: result.validation || { allowed: true, issues: [], warnings: [] }
		});
	}

	mapResult(region, question, index, image) {
		const sourceFile = image?.sourceFileId ? this.imports.getImportFile(image.sourceFileId) : null;
		const parentFile = sourceFile?.parentFileId ? this.imports.getImportFile(sourceFile.parentFileId) : null;
		const source = asObject(question.source);
		const answerSource = question.answerSource || source.answerSource ||
			(typeof question.source === 'string' && /ai/i.test(question.source) ? 'ai' : 'unknown');
		return this.attachMatch({
			...question,
			id: getResultId(region, question, index),
			sourceRow: question.sourceRow || '',
			regionId: region.id,
			imageId: region.imageId,
			regionIndex: region.regionIndex,
			status: getImportStatus(question),
			options: Array.isArray(question.options) ? question.options : [],
			answer: question.answer || '',
			proposedAnswer: question.proposedAnswer || '',
			explanation: question.explanation || '',
			validation: question.validation || { allowed: true, issues: [], warnings: [] },
			source: {
				...source,
				fileName: parentFile?.originalName || sourceFile?.originalName || image?.sourceLocator?.fileName || image?.originalName || '',
				fileKind: parentFile?.kind || sourceFile?.kind || 'image',
				locator: { ...asObject(image?.sourceLocator), regionIndex: region.regionIndex, region: region.regionIndex + 1 },
				answerSource
			},
			answerSource
		});
	}

	attachMatch(item) {
		const matched = item.questionId ? this.questions.getById(item.questionId) : this.questions.findExact(item);
		const payload = normalizeQuestionPayload(item);
		const proposed = item.proposedAnswer || item.answer;
		const conflict = REVIEW_STATUSES.has(item.status) && matched?.answer && proposed && !sameAnswer(matched.answer, proposed, payload);
		return {
			...item,
			questionId: item.questionId || matched?.id || null,
			matchedQuestion: item.status === 'duplicate' || conflict ? matched : null,
			answerConflict: Boolean(item.answerConflict || conflict)
		};
	}
}

function sameAnswer(left, right, payload) {
	const normalize = (answer) => {
		try { return normalizeModelAnswer({ answer }, payload).answer; } catch { return String(answer || '').trim(); }
	};
	const a = normalize(left);
	const b = normalize(right);
	return payload.type === 'multiple' ? a.split(';').sort().join(';') === b.split(';').sort().join(';') : a === b;
}

function summarize(items, regions) {
	return {
		total: items.length,
		saved: items.filter((item) => item.status === 'saved').length,
		confirmed: items.filter((item) => item.status === 'confirmed').length,
		duplicate: items.filter((item) => item.status === 'duplicate').length,
		pendingReview: items.filter((item) => REVIEW_STATUSES.has(item.status)).length,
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

function asObject(value) {
	return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

function httpError(status, message) {
	const error = new Error(message);
	error.status = status;
	return error;
}

module.exports = { ImportResultService };

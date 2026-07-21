const { analyzeQuestionImages } = require('./image-analysis-service');
const { iterateQuestionImageRegions, planQuestionImageRegions, preprocessQuestionImage } = require('./image-preprocessor');
const { evaluateAnswerGuard } = require('../lib/answer-guard');
const { normalizeModelAnswer, normalizeQuestionPayload } = require('../lib/answer-normalizer');

class ImportProcessor {
	constructor(options) {
		this.imports = options.imports;
		this.questions = options.questions;
		this.modelConfig = options.modelConfig;
		this.analyzeImages = options.analyzeImages || analyzeQuestionImages;
		this.preprocessImage = options.preprocessImage || preprocessQuestionImage;
		this.planImage =
			options.planImage ||
			(options.preprocessImage
				? async (image) => (await this.preprocessImage(image)).map(({ bytes, ...region }) => ({ ...region, sourceImageId: region.sourceImageId || image.id }))
				: planQuestionImageRegions);
		this.iterateImageRegions =
			options.iterateImageRegions ||
			(options.preprocessImage ? (image) => iteratePreprocessed(this.preprocessImage, image) : iterateQuestionImageRegions);
		this.running = new Map();
		this.controllers = new Map();
		this.queue = [];
		this.activeCount = 0;
		this.maxConcurrentImports = Math.max(1, Number(options.maxConcurrentImports) || 1);
	}

	process(importId) {
		const id = String(importId);
		if (this.running.has(id)) return this.running.get(id);
		let resolveTask;
		let rejectTask;
		const promise = new Promise((resolve, reject) => {
			resolveTask = resolve;
			rejectTask = reject;
		});
		this.running.set(id, promise);
		this.queue.push({ id, resolveTask, rejectTask });
		this.drainQueue();
		return promise;
	}

	resumePending() {
		const statuses = ['pending_ocr', 'processing'];
		if (hasVisionConfiguration(this.modelConfig)) statuses.push('waiting_configuration');
		const jobs = this.imports.listByStatuses(statuses);
		for (const job of jobs) this.process(job.id).catch(() => {});
		return jobs.map((job) => job.id);
	}

	cancel(importId) {
		const id = String(importId);
		const job = this.imports.getById(id);
		if (!job) throw httpError(404, '导入任务不存在');
		if (isTerminalStatus(job.status)) return job;
		const error = canceledError();
		const queueIndex = this.queue.findIndex((item) => item.id === id);
		if (queueIndex >= 0) {
			const [item] = this.queue.splice(queueIndex, 1);
			this.running.delete(id);
			item.rejectTask(error);
			this.markCanceled(id, error);
			this.drainQueue();
			return this.imports.getById(id);
		}
		this.markCanceled(id, error);
		this.controllers.get(id)?.abort(error);
		return this.imports.getById(id);
	}

	markCanceled(importId, error) {
		const stats = this.imports.getRegionStats(importId);
		this.imports.setUnfinishedRegionsStatus(importId, 'canceled', error);
		this.imports.setUnfinishedImagesStatus(importId, 'canceled', { error: error.message });
		this.imports.setStatus(importId, 'canceled', { error: error.message });
		this.imports.setProgress(importId, {
			stage: 'canceled',
			completed: stats.completed,
			total: stats.total,
			message: '任务已取消，已完成区域和已入库题目均已保留'
		});
	}

	drainQueue() {
		while (this.activeCount < this.maxConcurrentImports && this.queue.length > 0) {
			const item = this.queue.shift();
			const controller = new AbortController();
			this.controllers.set(item.id, controller);
			this.activeCount += 1;
			this.run(item.id, controller.signal)
				.then(item.resolveTask, item.rejectTask)
				.finally(() => {
					this.running.delete(item.id);
					this.controllers.delete(item.id);
					this.activeCount -= 1;
					this.drainQueue();
				});
		}
	}

	async run(importId, signal) {
		const job = this.imports.getById(importId);
		if (!job) throw httpError(404, '导入任务不存在');

		this.imports.setStatus(importId, 'processing');
		this.imports.setNonCompletedImagesStatus(importId, 'processing');
		let progress = { stage: 'preprocessing', completed: 0, total: job.images.length };
		const updateProgress = (stage, completed, total, message) => {
			progress = { stage, completed, total };
			return this.imports.setProgress(importId, { stage, completed, total, message });
		};
		try {
			if (!hasVisionConfiguration(this.modelConfig)) throw visionConfigurationError();
			throwIfCanceled(signal);
			updateProgress('preprocessing', 0, job.images.length, `正在规划第 1/${job.images.length} 张图片`);
			const plannedRegions = [];
			for (const [index, image] of job.images.entries()) {
				throwIfCanceled(signal);
				const planned = await this.planImage(image);
				plannedRegions.push(...planned.map((item) => ({ ...item, sourceImageId: item.sourceImageId || image.id })));
				const completed = index + 1;
				const message =
					completed < job.images.length
						? `已规划 ${completed}/${job.images.length} 张图片，正在检查下一张`
						: `图片规划完成，共生成 ${plannedRegions.length} 个识别区域`;
				updateProgress('preprocessing', completed, job.images.length, message);
			}

			this.imports.syncRegions(importId, plannedRegions);
			this.imports.prepareRegionsForRetry(importId);
			this.imports.refreshImageStatuses(importId);
			let regions = this.imports.listRegions(importId);
			const regionsByKey = new Map(regions.map((region) => [regionKey(region.imageId, region.regionIndex), region]));
			let stats = this.imports.getRegionStats(importId);
			updateProgress(
				'recognizing',
				stats.completed,
				stats.total,
				stats.completed ? `已恢复 ${stats.completed}/${stats.total} 个区域，继续处理未完成部分` : `准备识别 ${stats.total} 个图片区域`
			);

			const recognizeRegion = async (region, preparedImage) => {
				throwIfCanceled(signal);
				this.imports.setRegionProcessing(region.id);
				updateProgress(
					'recognizing',
					stats.completed,
					stats.total,
					`区域 ${stats.completed + 1}/${stats.total} 已提交，模型可持续思考，任务不会因耗时自动中断`
				);
				try {
					const extracted = await this.analyzeImages([preparedImage], { ...this.modelConfig, visionTimeoutMs: 0 }, {
						signal,
						requestId: region.idempotencyKey,
						onRetry: ({ attempt, maxAttempts, delayMs, error }) => {
							this.imports.incrementRegionAttempts(region.id);
							updateProgress(
								'recognizing',
								stats.completed,
								stats.total,
								`中转连接失败：${error.message}；${formatDelay(delayMs)}后串行重试 ${attempt}/${maxAttempts - 1}`
							);
						}
					});
					throwIfCanceled(signal);
					const validated = extracted.map((question) => validateExtractedQuestion(question, this.modelConfig));
					const results = validated.map((question, index) => {
						const resultId = `${region.id}:${index}`;
						if (question.validation?.allowed === false) {
							return { ...question, resultId, importStatus: 'pending_review' };
						}
						const existing = this.questions.findExact(question);
						if (existing) {
							this.imports.linkQuestions(importId, [existing.id], region.id);
							return { ...question, resultId, importStatus: 'duplicate', questionId: existing.id };
						}
						const saved = this.questions.upsert({ ...question, importId, source: 'image-ai' });
						this.imports.linkQuestions(importId, [saved.id], region.id);
						return { ...question, resultId, importStatus: 'saved', questionId: saved.id };
					});
					this.imports.setRegionCompleted(region.id, results);
					region.status = 'completed';
					this.imports.refreshImageStatuses(importId);
					stats = this.imports.getRegionStats(importId);
					const questionCount = countRecognizedQuestions(this.imports.listRegions(importId));
					this.imports.setStatus(importId, 'processing', { questionCount });
					updateProgress(
						'recognizing',
						stats.completed,
						stats.total,
						stats.completed < stats.total
							? `已保存 ${stats.completed}/${stats.total} 个区域，当前共 ${questionCount} 道题`
							: `全部区域识别完成，共保存 ${questionCount} 道题`
					);
				} catch (error) {
					if (error.code !== 'IMPORT_CANCELED') this.imports.setRegionFailed(region.id, error);
					throw error;
				}
			};

			for (const sourceImage of job.images) {
				const sourceRegions = regions.filter((region) => region.imageId === sourceImage.id);
				if (sourceRegions.length > 0 && sourceRegions.every((region) => region.status === 'completed')) continue;
				for await (const prepared of this.iterateImageRegions(sourceImage)) {
					throwIfCanceled(signal);
					const preparedImage = { ...prepared, sourceImageId: prepared.sourceImageId || sourceImage.id };
					const region = regionsByKey.get(regionKey(preparedImage.sourceImageId, preparedImage.region?.index));
					if (!region) throw new Error(`图片区域检查点不一致：${sourceImage.originalName}`);
					if (region.status === 'completed') continue;
					await recognizeRegion(region, preparedImage);
				}
			}

			stats = this.imports.getRegionStats(importId);
			if (stats.completed !== stats.total) {
				throw new Error(`图片区域处理不完整：已完成 ${stats.completed}/${stats.total}，任务已保留等待继续`);
			}
			updateProgress('saving', 0, 1, '正在汇总检查点并完成任务');
			regions = this.imports.listRegions(importId);
			const validated = regions.flatMap((region) => region.questions);
			const questionCount = validated.length;
			const reviewCount = validated.filter((question) => getImportStatus(question) === 'pending_review').length;
			const duplicateCount = validated.filter((question) => getImportStatus(question) === 'duplicate').length;
			const savedCount = validated.filter((question) => ['saved', 'confirmed'].includes(getImportStatus(question))).length;
			const emptyRegionCount = regions.filter((region) => region.status === 'completed' && region.questions.length === 0).length;
			const needsReview = questionCount === 0 || reviewCount > 0 || emptyRegionCount > 0;
			const status = needsReview ? 'needs_review' : 'completed';
			const error =
				questionCount === 0
					? '没有识别出可保存的题目，请人工检查图片'
					: reviewCount > 0
						? `${reviewCount} 道题的答案需要人工确认`
						: emptyRegionCount > 0
							? `${emptyRegionCount} 个图片区域未识别出题目，请检查是否漏题`
							: null;
			for (const image of job.images) {
				const imageQuestions = regions.filter((region) => region.imageId === image.id).flatMap((region) => region.questions);
				this.imports.setImageStatus(image.id, 'completed', { ocrText: JSON.stringify(imageQuestions) });
			}
			this.imports.setStatus(importId, status, { questionCount, error });
			return updateProgress(
				'completed',
				1,
				1,
				needsReview
					? `识别 ${questionCount} 道：入库 ${savedCount}，重复 ${duplicateCount}，待确认 ${reviewCount}`
					: `识别 ${questionCount} 道：入库 ${savedCount}，重复跳过 ${duplicateCount}`
			);
		} catch (error) {
			const status = error.code === 'VISION_NOT_CONFIGURED' ? 'waiting_configuration' : error.code === 'IMPORT_CANCELED' ? 'canceled' : 'failed';
			this.imports.setUnfinishedRegionsStatus(importId, status, error);
			this.imports.setUnfinishedImagesStatus(importId, status, { error: error.message });
			const questionCount = this.questions.countByImport(importId);
			this.imports.setStatus(importId, status, { questionCount, error: error.message });
			const stats = this.imports.getRegionStats(importId);
			updateProgress(
				status,
				stats.completed || progress.completed,
				stats.total || progress.total,
				status === 'canceled' ? '任务已取消，已完成区域和已入库题目均已保留' : error.message
			);
			throw error;
		}
	}
}

async function* iteratePreprocessed(preprocessImage, image) {
	for (const region of await preprocessImage(image)) {
		yield { ...region, sourceImageId: region.sourceImageId || image.id };
	}
}

function regionKey(imageId, index) {
	return `${imageId}:${Math.max(0, Number(index) || 0)}`;
}

function countRecognizedQuestions(regions) {
	return regions.reduce((total, region) => total + region.questions.length, 0);
}

function getImportStatus(question) {
	if (question.importStatus) return question.importStatus;
	return question.validation?.allowed === false ? 'pending_review' : 'saved';
}

function formatDelay(milliseconds) {
	if (!milliseconds) return '立即';
	return `${Math.max(1, Math.ceil(milliseconds / 1000))} 秒`;
}

function throwIfCanceled(signal) {
	if (!signal?.aborted) return;
	throw signal.reason instanceof Error ? signal.reason : canceledError();
}

function canceledError() {
	const error = new Error('识别任务已取消，已完成的区域会保留');
	error.code = 'IMPORT_CANCELED';
	return error;
}

function isTerminalStatus(status) {
	return ['completed', 'failed', 'needs_review', 'waiting_configuration', 'canceled'].includes(status);
}

function validateExtractedQuestion(question, config) {
	const payload = normalizeQuestionPayload(question);
	try {
		const result = normalizeModelAnswer(
			{ answer: question.answer, confidence: question.confidence, raw: question },
			payload
		);
		const guard = evaluateAnswerGuard(config, payload, result);
		return {
			...question,
			...payload,
			answer: guard.allowed ? result.answer : '',
			proposedAnswer: guard.allowed ? undefined : result.answer,
			confidence: result.confidence,
			validation: guard
		};
	} catch (error) {
		return {
			...question,
			...payload,
			answer: '',
			proposedAnswer: question.answer,
			validation: { allowed: false, issues: [error.message], warnings: [] }
		};
	}
}

function hasVisionConfiguration(config) {
	return Boolean(
		(config.visionBaseURL || config.baseURL) &&
		(config.visionApiKey || config.apiKey) &&
		(config.visionModel || config.model)
	);
}

function visionConfigurationError() {
	const error = new Error('尚未配置视觉模型，请设置 VISION_MODEL 和对应 API Key');
	error.code = 'VISION_NOT_CONFIGURED';
	return error;
}

function httpError(status, message) {
	const error = new Error(message);
	error.status = status;
	return error;
}

module.exports = { ImportProcessor, validateExtractedQuestion, hasVisionConfiguration };

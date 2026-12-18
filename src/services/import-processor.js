const { analyzeQuestionImages } = require('./image-analysis-service');
const { iterateQuestionImageRegions, planQuestionImageRegions, preprocessQuestionImage } = require('./image-preprocessor');
const { evaluateAnswerGuard } = require('../lib/answer-guard');
const { normalizeModelAnswer, normalizeQuestionPayload } = require('../lib/answer-normalizer');
const { parseDocumentFile } = require('./document-parser');
const { extractDocumentQuestions } = require('./document-extraction-service');
const { askLLM } = require('../lib/llm-provider');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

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
		this.parseDocument = options.parseDocument || parseDocumentFile;
		this.extractDocumentQuestions = options.extractDocumentQuestions || extractDocumentQuestions;
		this.askLLM = options.askLLM || askLLM;
		this.documentConfig = options.documentConfig || {};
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
		const statuses = ['pending_ocr', 'processing', 'partial_failed'];
		if (hasVisionConfiguration(this.modelConfig) || hasTextConfiguration(this.modelConfig)) statuses.push('waiting_configuration');
		const jobs = this.imports.listByStatuses(statuses).filter((job) => job.canResume);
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
		if (this.imports.setUnfinishedImportFilesStatus) this.imports.setUnfinishedImportFilesStatus(importId, 'canceled', error);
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
			const finish = () => {
					this.running.delete(item.id);
					this.controllers.delete(item.id);
					this.activeCount -= 1;
					this.drainQueue();
			};
			this.run(item.id, controller.signal).then(
				(value) => { finish(); item.resolveTask(value); },
				(error) => { finish(); item.rejectTask(error); }
			);
		}
	}

	async run(importId, signal) {
		const job = this.imports.getById(importId);
		if (!job) throw httpError(404, '导入任务不存在');
		if ([...(job.files || []), ...(job.images || [])].some((file) => file.status === 'expired' || file.locator?.expired || file.sourceLocator?.expired)) {
			const error = httpError(410, '原始文件已超过保留期限，已保存的题目和来源记录仍可查看，但不能重新处理');
			error.code = 'IMPORT_SOURCE_EXPIRED';
			throw error;
		}
		if (job.files?.length) return this.runFileImport(importId, signal);
		return this.runImageImport(importId, signal);
	}

	async runFileImport(importId, signal) {
		const errors = [];
		this.imports.setStatus(importId, 'processing');
		this.imports.setProgress(importId, { stage: 'validating', completed: 0, total: 0, message: '正在准备文件导入' });
		const job = this.imports.getById(importId);
		for (const [index, file] of job.files.entries()) {
			if (file.kind === 'image' || file.kind === 'unknown' || !file.storedPath || file.status === 'completed') continue;
			try {
				throwIfCanceled(signal);
				await this.processDocument(file, job, signal);
			} catch (error) {
				if (error.code === 'IMPORT_CANCELED') throw error;
				errors.push({ fileId: file.id, message: error.message });
				this.imports.setImportFileStatus(file.id, 'failed', { error: error.message });
			}
			this.imports.setProgress(importId, {
				stage: 'extracting', completed: index + 1, total: job.files.length,
				message: `已处理 ${index + 1}/${job.files.length} 个文件`
			});
		}
		throwIfCanceled(signal);

		const latest = this.imports.getById(importId);
		const images = latest.images.filter((image) => ['pending', 'processing', 'failed', 'canceled', 'waiting_configuration'].includes(image.status));
		let imageError = null;
		if (images.length) {
			if (!hasVisionConfiguration(this.modelConfig)) {
				imageError = visionConfigurationError();
				this.imports.setUnfinishedImagesStatus(importId, 'waiting_configuration', { error: imageError.message });
				for (const image of images) this.imports.setImportFileStatus(image.sourceFileId || image.id, 'waiting_configuration', { error: imageError.message });
			} else {
				try { await this.runImageImport(importId, signal); }
				catch (error) {
					imageError = error;
					if (error.code === 'IMPORT_CANCELED') throw error;
				}
			}
		}
		throwIfCanceled(signal);
		this.syncImageFileStatuses(importId);
		return this.finalizeFileImport(importId, errors, imageError);
	}

	syncImageFileStatuses(importId) {
		const job = this.imports.getById(importId);
		const parentImages = new Map();
		for (const image of job.images) {
			const sourceFile = image.sourceFileId ? this.imports.getImportFile(image.sourceFileId) : null;
			if (!sourceFile?.parentFileId) continue;
			this.imports.setImportFileStatus(sourceFile.id, image.status, { error: image.error });
			const siblings = parentImages.get(sourceFile.parentFileId) || [];
			siblings.push(image);
			parentImages.set(sourceFile.parentFileId, siblings);
		}
		for (const file of job.files || []) {
			if (parentImages.has(file.id)) {
				const images = parentImages.get(file.id);
				const units = this.imports.listDocumentUnits(file.id);
				const waiting = units.some((unit) => unit.status === 'waiting_configuration') || images.some((image) => image.status === 'waiting_configuration');
				const failed = units.some((unit) => ['failed', 'canceled'].includes(unit.status)) || images.some((image) => ['failed', 'canceled'].includes(image.status));
				this.imports.setImportFileStatus(file.id, waiting ? 'waiting_configuration' : failed ? 'partial_failed' : 'completed', {
					error: images.find((image) => image.error)?.error || units.find((unit) => unit.error)?.error || null
				});
				continue;
			}
			if (file.kind !== 'image') continue;
			const image = job.images.find((item) => item.sourceFileId === file.id || item.id === file.id);
			if (!image) continue;
			this.imports.setImportFileStatus(file.id, image.status, { error: image.error });
		}
	}

	async processDocument(file, job, signal) {
		this.imports.setImportFileStatus(file.id, 'processing');
		const parsed = await this.parseDocument(file.storedPath, file.kind, {
			signal,
			timeoutMs: this.documentConfig.parseTimeoutMs,
			maxFileBytes: this.documentConfig.maxFileBytes,
			maxArchiveEntries: this.documentConfig.maxArchiveEntries,
			maxExpandedBytes: this.documentConfig.maxExpandedBytes,
			maxQuestions: this.documentConfig.maxQuestions,
			maxEmbeddedImages: this.documentConfig.maxEmbeddedImages
		});
		throwIfCanceled(signal);
		if (!parsed.units?.length && !parsed.images?.length) {
			parsed.units = [{ type: 'empty_document', locator: { type: 'document' }, text: '', requiresModel: false,
				warnings: ['文件中没有提取到题目，请检查内容和格式'] }];
		}
		file = this.imports.setImportFileMetadata(file.id, { encoding: parsed.encoding || null, locator: { warnings: parsed.warnings || [] } });
		this.imports.upsertDocumentUnits(file.id, parsed.units || []);
		for (const image of parsed.images || []) this.persistEmbeddedImage(job.id, file, image);
		const units = this.imports.listDocumentUnits(file.id);
		for (const unit of units) {
			throwIfCanceled(signal);
			if (unit.status === 'completed') continue;
			this.imports.setDocumentUnitStatus(unit.id, 'processing');
			try {
				const outcome = await this.processDocumentUnit(unit, file, job, parsed.warnings || [], signal);
				throwIfCanceled(signal);
				if (!outcome.persisted) this.imports.saveDocumentUnitResult(unit, outcome.results, outcome.unitStatus);
			} catch (error) {
				if (error.code === 'IMPORT_CANCELED') throw error;
				this.imports.setDocumentUnitStatus(unit.id, 'failed', error);
				// Keep the file resumable and continue independent units. A malformed
				// or model-blocked unit must not discard results already persisted.
				continue;
			}
		}
		const unitsAfter = this.imports.listDocumentUnits(file.id);
		const waiting = unitsAfter.some((unit) => unit.status === 'waiting_configuration');
		const remaining = unitsAfter.some((unit) => ['failed', 'pending', 'processing'].includes(unit.status));
		this.imports.setImportFileStatus(file.id, waiting ? 'waiting_configuration' : remaining ? 'partial_failed' : 'completed', {
			encoding: parsed.encoding || null, error: unitsAfter.find((unit) => unit.error)?.error || null
		});
	}

	async processDocumentUnit(unit, file, job, parseWarnings, signal) {
		if (!unit.payload.candidate && unit.result?.some((result) => result?.importStatus === 'confirmed' || result?.status === 'confirmed')) {
			// A human has started resolving this checkpoint; preserve the exact
			// candidate set and let remaining results be reviewed individually.
			return { unitStatus: 'completed', results: unit.result };
		}
		let candidates = asCandidateList(unit.payload.candidate);
		let retryableFailure = false;
		const unitWarnings = [...(unit.payload.warnings || [])];
		if (!candidates.length && unit.payload.requiresModel) {
			try {
				const extracted = await this.extractDocumentQuestions([unit], this.modelConfig, {
					signal, timeoutMs: this.documentConfig.extractTimeoutMs
				});
				candidates = asCandidateList(extracted.get(unit.id));
				if (!candidates.length) unitWarnings.push('模型无法从原文中核实题目结构，需人工确认');
			} catch (error) {
				if (error.code === 'IMPORT_CANCELED') throw error;
				if (error.code === 'TEXT_MODEL_NOT_CONFIGURED') unitWarnings.push(error.message);
				else {
					retryableFailure = true;
					unitWarnings.push(`结构解析模型暂不可用：${error.message}`);
				}
			}
		}
		if (!candidates.length) {
			const waiting = unit.payload.requiresModel && !hasTextConfiguration(this.modelConfig);
			return { unitStatus: waiting ? 'waiting_configuration' : retryableFailure ? 'failed' : 'completed', results: [this.createDocumentResult(unit, file, null, {
				importStatus: 'pending_review', answerSource: 'unknown', warnings: unitWarnings,
				validation: { allowed: false, issues: unitWarnings.length ? unitWarnings : ['无法识别题目结构'], warnings: unitWarnings }
			})] };
		}

		const maxQuestions = Math.max(1, Number(this.documentConfig.maxQuestions) || 5000);
		if (this.imports.countDocumentResults(file.id, unit.id) + candidates.length > maxQuestions) {
			const error = new Error(`文档题目数量超过 ${maxQuestions} 道的限制，请拆分文件后重试`);
			error.code = 'DOCUMENT_QUESTION_LIMIT';
			throw error;
		}
		const prepared = [];
		let unitStatus = retryableFailure ? 'failed' : 'completed';
		for (const [candidateIndex, candidate] of candidates.entries()) {
			throwIfCanceled(signal);
			const previous = unit.result?.[candidateIndex];
			if (previous?.importStatus === 'confirmed' || previous?.status === 'confirmed') {
				prepared.push({ candidate, preservedResult: previous });
				continue;
			}
			let question = validateExtractedQuestion({ ...candidate }, this.modelConfig);
			let answerSource = candidate.answer ? (candidate.answerSource || 'document') : 'unknown';
			const warnings = [...unitWarnings];
			const answerEvidence = String(candidate.answerEvidence || '').trim();
			if (answerSource === 'document' && (!answerEvidence || !String(unit.payload.text || '').includes(answerEvidence) || !answerEvidence.includes(String(candidate.answer || '').trim()))) {
				question = { ...question, answer: '' };
				answerSource = 'unknown';
				warnings.push('答案依据无法在原文中核实，请人工确认');
			}
			let waitingConfiguration = false;
			if (!question.answer && !question.proposedAnswer && job.options?.aiFillAnswers === true) {
				try {
					if (!hasTextConfiguration(this.modelConfig)) {
						waitingConfiguration = true;
						throw new Error('尚未配置文本模型，AI 补充答案等待模型配置');
					}
					const textPayload = { ...normalizeQuestionPayload(candidate), imageUrls: [] };
					const generated = await this.askLLM({ ...this.modelConfig, autoVisionEnabled: false }, textPayload, { signal });
					const checked = validateExtractedQuestion({ ...candidate, answer: generated.answer, confidence: generated.confidence }, this.modelConfig);
					if (checked.answer) {
						question = { ...checked, answer: '', proposedAnswer: checked.answer, validation: { ...checked.validation, allowed: false, issues: [...(checked.validation.issues || []), 'AI 补充答案需人工确认'] } };
						answerSource = 'ai';
					} else if (checked.proposedAnswer) {
						question = { ...checked, proposedAnswer: checked.proposedAnswer };
						answerSource = 'ai';
					}
				} catch (error) {
					if (error.code === 'IMPORT_CANCELED') throw error;
					if (waitingConfiguration) {
						unitStatus = 'waiting_configuration';
						warnings.push(error.message);
						answerSource = 'unknown';
					} else {
						warnings.push(`AI 补充答案失败，需要人工确认：${error.message}`);
					}
				}
			}
			prepared.push({ candidate, question, answerSource, answerEvidence, warnings });
		}

		throwIfCanceled(signal);
		const current = this.imports.listDocumentUnits(file.id).find((item) => item.id === unit.id);
		if (!unit.payload.candidate && current?.result?.some((result) => result?.importStatus === 'confirmed' || result?.status === 'confirmed')) {
			return { unitStatus: 'completed', results: current.result };
		}
		this.imports.database.exec('SAVEPOINT persist_document_candidate');
		try {
			const results = prepared.map(({ question, answerSource, answerEvidence, warnings, preservedResult }, index) => {
				const latestResult = current?.result?.[index];
				if (latestResult?.importStatus === 'confirmed' || latestResult?.status === 'confirmed') return latestResult;
				if (preservedResult) return preservedResult;
				const normalizedQuestion = normalizeQuestionPayload(question);
				const evidence = String(unit.payload.text || '').slice(0, 1200);
				const allWarnings = [...warnings, ...parseWarnings];
				const source = {
					fileName: file.originalName, fileKind: file.kind, encoding: file.encoding || null,
					locator: unit.locator, fileLocator: file.locator || {}, evidence, answerEvidence, warnings: allWarnings
				};
				const answer = String(question.answer || '').trim();
				const blocked = !answer || !question.validation?.allowed || allWarnings.length > 0 || answerSource === 'ai';
				let status = 'pending_review';
				let questionId = null;
				let matchedQuestion = null;
				let answerConflict = false;
				const issues = [...(question.validation?.issues || []), ...allWarnings];
				if (answer && !blocked) {
					const matches = this.questions.findExactCandidates(normalizedQuestion);
					if (matches.length > 1) {
						answerConflict = true;
						matchedQuestion = { id: null, answer: '多条历史题目身份冲突' };
						issues.push('题库中存在多个相同身份的历史题目，需人工核对');
					} else if (matches.length === 1) {
						matchedQuestion = matches[0];
						questionId = matches[0].id;
						if (sameAnswer(matches[0].answer, answer, normalizedQuestion)) {
							status = 'duplicate';
							this.imports.linkQuestions(job.id, [matches[0].id]);
						} else {
							answerConflict = true;
							issues.push('本次答案与题库已有答案不同');
						}
					} else {
						try {
							const saved = this.questions.upsert({ ...normalizedQuestion, answer, explanation: question.explanation, source: 'document', importId: job.id });
							questionId = saved.id;
							status = 'saved';
							this.imports.linkQuestions(job.id, [saved.id]);
						} catch (error) {
							if (error.code !== 'QUESTION_IDENTITY_CONFLICT') throw error;
							answerConflict = true;
							issues.push(error.message);
						}
					}
				}
				return this.createDocumentResult(unit, file, question, {
					importStatus: status, answerSource, source, locator: unit.locator, evidence, answerEvidence,
					warnings: allWarnings,
					validation: { ...(question.validation || {}), allowed: status === 'saved' || status === 'duplicate', issues },
					questionId, matchedQuestion, answerConflict,
					proposedAnswer: answerConflict || status === 'pending_review' ? question.proposedAnswer || answer : ''
				});
			});
			this.imports.saveDocumentUnitResult(unit, results, unitStatus);
			this.imports.database.exec('RELEASE SAVEPOINT persist_document_candidate');
			return { unitStatus, persisted: true, results };
		} catch (error) {
			this.imports.database.exec('ROLLBACK TO SAVEPOINT persist_document_candidate');
			this.imports.database.exec('RELEASE SAVEPOINT persist_document_candidate');
			throw error;
		}
	}

	createDocumentResult(unit, file, question, metadata) {
		const fallbackQuestion = unit.type === 'empty_document'
			? '未能从此文件提取到题目，请检查文件内容或格式'
			: String(unit.payload.text || '').slice(0, 1200);
		return {
			...(question || {}),
			question: question?.question || unit.payload.candidate?.question || fallbackQuestion,
			type: question?.type || unit.payload.candidate?.type || 'completion',
			options: question?.options || unit.payload.candidate?.options || [],
			answer: question?.answer || '',
			...metadata,
			source: metadata.source || {
				fileName: file.originalName, fileKind: file.kind, encoding: file.encoding || null,
				locator: unit.locator, fileLocator: file.locator || {}, evidence: String(unit.payload.text || '').slice(0, 1200), warnings: metadata.warnings || []
			}
		};
	}

	persistEmbeddedImage(importId, parentFile, image) {
		const extension = ({ 'image/jpeg': '.jpg', 'image/png': '.png', 'image/webp': '.webp', 'image/gif': '.gif', 'image/tiff': '.tiff', 'image/avif': '.avif' })[image.mimeType];
		if (!extension) return;
		const key = String(image.key || crypto.createHash('sha256').update(image.dataBase64 || '').digest('hex'));
		const fileId = crypto.createHash('sha256').update(`${parentFile.id}:${key}`).digest('hex').slice(0, 32);
		const storedPath = path.join(path.dirname(parentFile.storedPath), `${fileId}${extension}`);
		fs.mkdirSync(path.dirname(storedPath), { recursive: true });
		if (!fs.existsSync(storedPath)) fs.writeFileSync(storedPath, Buffer.from(image.dataBase64, 'base64'), { flag: 'wx' });
		this.imports.addEmbeddedImage(importId, parentFile.id, {
			key, originalName: image.originalName || `embedded${extension}`, storedPath, mimeType: image.mimeType,
			sizeBytes: image.sizeBytes || fs.statSync(storedPath).size, locator: image.locator || {}
		});
	}

	finalizeFileImport(importId, fileErrors, imageError) {
		const job = this.imports.getById(importId);
		const docResults = this.imports.listDocumentResults(importId);
		const regions = this.imports.listRegions(importId);
		const imageResults = regions.flatMap((region) => region.questions.map((question, index) => ({
			...question, status: getImportStatus(question), imageId: region.imageId, regionId: region.id, regionIndex: region.regionIndex,
			source: { fileName: job.images.find((image) => image.id === region.imageId)?.originalName || '', fileKind: 'image', locator: { type: 'image_region', regionIndex: region.regionIndex + 1 } }
		})));
		const results = [...docResults, ...imageResults];
		const failedFiles = job.files.filter((file) => ['failed', 'partial_failed', 'canceled'].includes(file.status));
		const unfinished = job.files.filter((file) => ['pending', 'processing', 'waiting_configuration'].includes(file.status));
		const imageWaiting = job.images.some((image) => image.status === 'waiting_configuration');
		const pendingReview = results.filter((item) => ['pending_review', 'conflict', 'answer_conflict'].includes(item.status) || item.answerConflict).length;
		const emptyRegions = regions.filter((region) => region.status === 'completed' && !region.questions.length).length;
		const hasPartial = failedFiles.length > 0 || Boolean(imageError && imageError.code !== 'VISION_NOT_CONFIGURED');
		const hasSuccessfulWork = results.length > 0 || job.files.some((file) => file.status === 'completed') || regions.some((region) => region.status === 'completed');
		const failureStatus = hasSuccessfulWork ? 'partial_failed' : 'failed';
		const status = imageWaiting || unfinished.length ? 'waiting_configuration'
			: hasPartial ? failureStatus
				: pendingReview || emptyRegions || !results.length ? 'needs_review' : 'completed';
		const questionCount = results.length;
		const error = hasPartial ? `${failedFiles.length || fileErrors.length || 1} 个文件处理失败，其他结果已保留`
			: imageWaiting ? imageError?.message || '图片识别等待模型配置'
				: unfinished.length ? '部分文件等待模型配置；已处理的结果可先人工确认'
				: pendingReview ? `${pendingReview} 道题等待人工确认`
					: emptyRegions ? `${emptyRegions} 个图片区未识别出题目`
						: !results.length ? '文件中没有提取到题目，请检查内容和格式' : null;
		this.imports.setStatus(importId, status, { questionCount, error });
		const updated = this.imports.setProgress(importId, {
			stage: status, completed: job.files.filter((file) => file.status === 'completed').length, total: job.files.length,
			message: `处理 ${questionCount} 道题：入库 ${results.filter((item) => item.status === 'saved').length}，重复 ${results.filter((item) => item.status === 'duplicate').length}，待确认 ${pendingReview}`
		});
		return updated;
	}

	async runImageImport(importId, signal) {
		const job = this.imports.getById(importId);
		if (!job) throw httpError(404, '导入任务不存在');

		this.imports.setStatus(importId, 'processing');
		this.imports.setNonCompletedImagesStatus(importId, 'processing');
		let progress = { stage: 'preprocessing', completed: 0, total: job.images.length };
		const imageFailures = new Map();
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
				if (image.status === 'completed') continue;
				try {
					const planned = await this.planImage(image);
					plannedRegions.push(...planned.map((item) => ({ ...item, sourceImageId: item.sourceImageId || image.id })));
				} catch (error) {
					if (error.code === 'IMPORT_CANCELED' || !job.files?.length) throw error;
					imageFailures.set(image.id, error);
				}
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
			for (const [imageId, error] of imageFailures) {
				this.imports.setImageStatus(imageId, 'failed', { error: error.message });
				this.imports.setUnfinishedRegionsStatus(importId, 'failed', error, imageId);
			}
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
					const answerSource = job.files?.length ? 'document' : 'ai';
					this.imports.database.exec('SAVEPOINT persist_image_region');
					try {
					const results = validated.map((question, index) => {
						const resultId = `${region.id}:${index}`;
						if (question.validation?.allowed === false) {
							return { ...question, resultId, answerSource: question.answer || question.proposedAnswer ? answerSource : 'unknown', extractionMethod: 'vision', importStatus: 'pending_review' };
						}
						const matches = this.questions.findExactCandidates(question);
						if (matches.length > 1) {
							return {
								...question, resultId, answerSource, extractionMethod: 'vision', importStatus: 'pending_review', answerConflict: true,
								proposedAnswer: question.answer, answer: '',
								validation: { ...(question.validation || {}), allowed: false, conflict: true, issues: ['题库中存在多道身份冲突题目，需人工核对'] }
							};
						}
						const existing = matches[0] || null;
						if (existing) {
							this.imports.linkQuestions(importId, [existing.id], region.id);
							if (sameAnswer(existing.answer, question.answer, question)) {
								return { ...question, resultId, answerSource, extractionMethod: 'vision', importStatus: 'duplicate', questionId: existing.id };
							}
							return {
								...question, resultId, answerSource, extractionMethod: 'vision', importStatus: 'pending_review', answerConflict: true,
								proposedAnswer: question.answer, answer: '', questionId: existing.id, matchedQuestion: { id: existing.id, answer: existing.answer },
								validation: { ...(question.validation || {}), allowed: false, conflict: true, issues: ['本次识别答案与题库已有答案不同'] }
							};
						}
						const saved = this.questions.upsert({ ...question, importId, source: 'image-ai' });
						this.imports.linkQuestions(importId, [saved.id], region.id);
						return { ...question, resultId, answerSource, extractionMethod: 'vision', importStatus: 'saved', questionId: saved.id };
					});
					this.imports.setRegionCompleted(region.id, results);
					this.imports.database.exec('RELEASE SAVEPOINT persist_image_region');
					} catch (error) {
						this.imports.database.exec('ROLLBACK TO SAVEPOINT persist_image_region');
						this.imports.database.exec('RELEASE SAVEPOINT persist_image_region');
						throw error;
					}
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
				if (imageFailures.has(sourceImage.id)) continue;
				const sourceRegions = regions.filter((region) => region.imageId === sourceImage.id);
				if (sourceRegions.length > 0 && sourceRegions.every((region) => region.status === 'completed')) continue;
				try {
				for await (const prepared of this.iterateImageRegions(sourceImage)) {
					throwIfCanceled(signal);
					const preparedImage = { ...prepared, sourceImageId: prepared.sourceImageId || sourceImage.id };
					const region = regionsByKey.get(regionKey(preparedImage.sourceImageId, preparedImage.region?.index));
					if (!region) throw new Error(`图片区域检查点不一致：${sourceImage.originalName}`);
					if (region.status === 'completed') continue;
					await recognizeRegion(region, preparedImage);
				}
				} catch (error) {
					if (error.code === 'IMPORT_CANCELED' || !job.files?.length) throw error;
					imageFailures.set(sourceImage.id, error);
					this.imports.setUnfinishedRegionsStatus(importId, 'failed', error, sourceImage.id);
				}
			}

			stats = this.imports.getRegionStats(importId);
			if (this.imports.listRegions(importId).some((region) => region.status !== 'completed' && !imageFailures.has(region.imageId))) {
				throw new Error(`图片区域处理不完整：已完成 ${stats.completed}/${stats.total}，任务已保留等待继续`);
			}
			throwIfCanceled(signal);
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
				if (imageFailures.has(image.id)) {
					this.imports.setImageStatus(image.id, 'failed', { error: imageFailures.get(image.id).message });
					continue;
				}
				const imageQuestions = regions.filter((region) => region.imageId === image.id).flatMap((region) => region.questions);
				this.imports.setImageStatus(image.id, 'completed', { ocrText: JSON.stringify(imageQuestions) });
			}
			const finalStatus = imageFailures.size ? (job.images.length > imageFailures.size || questionCount > 0 ? 'partial_failed' : 'failed') : status;
			const finalError = imageFailures.size ? `${imageFailures.size} 张图片处理失败，其他图片结果已保留` : error;
			this.imports.setStatus(importId, finalStatus, { questionCount, error: finalError });
			return updateProgress(
				finalStatus,
				1,
				1,
				imageFailures.size ? finalError : needsReview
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

function asCandidateList(value) {
	if (Array.isArray(value)) return value.filter((candidate) => candidate && typeof candidate === 'object');
	return value && typeof value === 'object' ? [value] : [];
}

function sameAnswer(left, right, payload) {
	const normalize = (answer) => {
		try { return normalizeModelAnswer({ answer }, normalizeQuestionPayload(payload)).answer; }
		catch { return String(answer || '').trim().normalize('NFKC').toLowerCase(); }
	};
	const first = normalize(left);
	const second = normalize(right);
	return payload.type === 'multiple' ? first.split(';').sort().join(';') === second.split(';').sort().join(';') : first === second;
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

function hasTextConfiguration(config) {
	return Boolean(config?.baseURL && config?.apiKey && config?.model);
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

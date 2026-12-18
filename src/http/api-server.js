const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const pathModule = require('node:path');
const { Readable, Transform } = require('node:stream');
const { saveUploadedImages, saveUploadedFiles } = require('../services/upload-service');
const { listModels, testLLMConnection, testVisionLLMConnection } = require('../lib/llm-provider');

const SERVICE_CAPABILITIES = Object.freeze({
	visionTimeoutDisabled: true,
	resumableRegions: true,
	contentDetectedImageFormats: true,
	importReviewResults: true,
	pendingReviewMenu: true,
	questionBankClear: true,
	appBundleUpdates: true,
	documentImports: true,
	mixedFileImports: true,
	answerConflictReview: true,
	answerRecovery: true
});

function createApiServer(options) {
	const server = http.createServer((req, res) => {
		handleRequest(req, res, options).catch((error) => {
			sendJson(req, res, error.status || 500, { error: error.message || '服务器内部错误' }, options.config);
		});
	});
	server.requestTimeout = 120000;
	return server;
}

async function handleRequest(req, res, options) {
	if (req.method === 'OPTIONS') {
		sendJson(req, res, 204, null, options.config);
		return;
	}

	const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
	const path = url.pathname;
	if (req.method === 'GET' && serveStatic(path, res, options)) return;

	if (req.method === 'GET' && path === '/health') {
		sendJson(req, res, 200, {
			ok: true,
			service: 'question-bank-service',
			storage: 'sqlite',
			questions: options.questions.count(),
			capabilities: SERVICE_CAPABILITIES,
			importLimits: {
				maxFiles: options.config.maxFilesPerImport || 24,
				maxImages: options.config.maxImagesPerImport || 20,
				maxFileBytes: options.config.maxFileBytes || 12 * 1024 * 1024,
				maxRequestBytes: options.config.maxRequestBytes
			}
		}, options.config);
		return;
	}

	// OTA front-end updates: the manifest and bundle files contain only the
	// packaged web/ layer that already ships in the APK, so they carry no
	// secrets and stay reachable without the API token. Integrity is enforced
	// by the sha256 checksum the client verifies after download.
	if (req.method === 'GET' && path === '/api/app/latest') {
		if (!options.appBundles) throw httpError(503, '更新服务不可用');
		const latest = options.appBundles.getLatest();
		if (!latest) throw httpError(404, '暂无可用的更新包');
		sendJson(req, res, 200, latest, options.config);
		return;
	}

	const bundleMatch = path.match(/^\/bundles\/([^/]+\.zip)$/);
	if (req.method === 'GET' && bundleMatch) {
		if (!options.appBundles) throw httpError(503, '更新服务不可用');
		const filePath = options.appBundles.resolveBundleFile(decodeURIComponent(bundleMatch[1]));
		if (!filePath) throw httpError(404, '更新包不存在');
		res.writeHead(200, {
			'Content-Type': 'application/zip',
			'Content-Length': fs.statSync(filePath).size,
			'Cache-Control': 'no-cache'
		});
		fs.createReadStream(filePath).pipe(res);
		return;
	}

	if (path.startsWith('/api/')) requireApiToken(req, options.config);

	if (req.method === 'GET' && path === '/api/settings/model') {
		sendJson(req, res, 200, options.modelSettings.getMasked(), options.config);
		return;
	}

	if (req.method === 'POST' && path === '/api/settings/model') {
		const input = await readJson(req, options.config.maxRequestBytes);
		let saved;
		try {
			saved = options.modelSettings.save(input);
		} catch (error) {
			error.status = 400;
			throw error;
		}
		Object.assign(options.modelConfig, saved);
		sendJson(req, res, 200, options.modelSettings.getMasked(), options.config);
		return;
	}

	if (req.method === 'POST' && path === '/api/settings/model/test') {
		const input = await readJson(req, options.config.maxRequestBytes);
		let candidate;
		try {
			candidate = options.modelSettings.preview(input.settings || {});
		} catch (error) {
			error.status = 400;
			throw error;
		}
		const startedAt = Date.now();
		const result = input.mode === 'vision' ? await testVisionLLMConnection(candidate) : await testLLMConnection(candidate);
		sendJson(req, res, 200, { ...result, elapsedMs: Date.now() - startedAt }, options.config);
		return;
	}

	if (req.method === 'POST' && path === '/api/settings/model/models') {
		const input = await readJson(req, options.config.maxRequestBytes);
		let candidate;
		try {
			candidate = options.modelSettings.preview(input.settings || {});
		} catch (error) {
			error.status = 400;
			throw error;
		}
		if (input.mode === 'vision') {
			candidate = {
				...candidate,
				baseURL: candidate.visionBaseURL || candidate.baseURL,
				apiKey: candidate.visionApiKey || candidate.apiKey,
				model: candidate.visionModel || candidate.model
			};
		}
		sendJson(req, res, 200, await listModels(candidate), options.config);
		return;
	}

	if (req.method === 'GET' && path === '/api/questions/search') {
		const query = url.searchParams.get('q') || '';
		if (!query.trim()) throw httpError(400, 'q 不能为空');
		const items = options.questionService.findAnswers(query, url.searchParams.get('limit') || options.config.searchLimit);
		sendJson(req, res, 200, { query, count: items.length, items }, options.config);
		return;
	}

	if (req.method === 'GET' && path === '/api/questions') {
		const limit = url.searchParams.get('limit') || 50;
		const offset = url.searchParams.get('offset') || 0;
		const items = options.questions.list({ limit, offset });
		sendJson(req, res, 200, { count: items.length, total: options.questions.count(), items }, options.config);
		return;
	}

	if (req.method === 'DELETE' && path === '/api/questions') {
		const deleted = options.questions.clear();
		sendJson(req, res, 200, { deleted, count: options.questions.count() }, options.config);
		return;
	}

	const questionMatch = path.match(/^\/api\/questions\/([0-9a-f-]+)$/i);
	if (req.method === 'GET' && questionMatch) {
		const item = options.questions.getById(questionMatch[1]);
		if (!item) throw httpError(404, '题目不存在');
		sendJson(req, res, 200, item, options.config);
		return;
	}

	if (req.method === 'DELETE' && questionMatch) {
		const deleted = options.questions.delete(questionMatch[1]);
		if (!deleted) throw httpError(404, '题目不存在');
		sendJson(req, res, 200, { deleted: true, count: options.questions.count() }, options.config);
		return;
	}

	if (req.method === 'POST' && path === '/api/questions') {
		const item = options.questionService.save(await readJson(req, options.config.maxRequestBytes));
		sendJson(req, res, 201, item, options.config);
		return;
	}

	if (req.method === 'POST' && path === '/api/questions/bulk') {
		const body = await readJson(req, options.config.maxRequestBytes);
		const items = options.questionService.saveMany(body.questions || []);
		sendJson(req, res, 201, { count: items.length, items }, options.config);
		return;
	}

	if (req.method === 'POST' && path === '/api/answer') {
		const body = await readJson(req, options.config.maxRequestBytes);
		const result = await options.questionService.answer(body, {
			forceRefresh: body.forceRefresh === true || body.reanalyze === true
		});
		sendJson(req, res, 200, result, options.config);
		return;
	}

	if (req.method === 'GET' && path === '/api/answer-attempts') {
		if (!options.questionService) throw httpError(503, '答题恢复队列不可用');
		sendJson(req, res, 200, options.questionService.listAnswerAttempts({
			status: url.searchParams.get('status') || 'pending,processing',
			limit: url.searchParams.get('limit'),
			offset: url.searchParams.get('offset')
		}), options.config);
		return;
	}

	const answerAttemptRetryMatch = path.match(/^\/api\/answer-attempts\/([0-9a-f-]+)\/retry$/i);
	if (req.method === 'POST' && answerAttemptRetryMatch) {
		if (!options.questionService) throw httpError(503, '答题恢复队列不可用');
		const attempt = options.questionService.queueAnswerRetry(answerAttemptRetryMatch[1]);
		setImmediate(() =>
			options.questionService.retryAnswerAttempt(attempt.id).catch((error) => {
				options.questionService.failAnswerAttempt(attempt.id, error);
			})
		);
		sendJson(req, res, 202, { id: attempt.id, status: 'processing' }, options.config);
		return;
	}

	const answerAttemptConfirmMatch = path.match(/^\/api\/answer-attempts\/([0-9a-f-]+)\/confirm$/i);
	if (req.method === 'POST' && answerAttemptConfirmMatch) {
		if (!options.questionService) throw httpError(503, '答题恢复队列不可用');
		const body = await readJson(req, options.config.maxRequestBytes);
		sendJson(req, res, 200, options.questionService.confirmAnswerAttempt(answerAttemptConfirmMatch[1], body.answer), options.config);
		return;
	}

	if (req.method === 'POST' && path === '/api/imports') {
		const upload = await readUpload(req, options.config.maxRequestBytes);
		const importId = crypto.randomUUID();
		const saveOptions = {
			importId, uploadDir: options.config.uploadDir,
			maxImages: options.config.maxImagesPerImport || 20,
			maxFiles: options.config.maxFilesPerImport || 24,
			maxFileBytes: options.config.maxFileBytes || 12 * 1024 * 1024
		};
		const files = upload.legacy ? saveUploadedImages(upload.files, saveOptions) : saveUploadedFiles(upload.files, saveOptions);
		let job;
		try {
			job = upload.legacy
				? options.imports.create(files, 'upload', importId)
				: options.imports.createFiles(files, 'upload', importId, upload.options);
		} catch (error) {
			for (const file of files) if (file.storedPath) fs.rmSync(file.storedPath, { force: true });
			throw error;
		}
		setImmediate(() => options.importProcessor.process(job.id).catch(() => {}));
		sendJson(req, res, 202, serializeImport(job), options.config);
		return;
	}

	const importMatch = path.match(/^\/api\/imports\/([0-9a-f-]+)$/i);
	if (req.method === 'GET' && importMatch) {
		const job = options.imports.getById(importMatch[1]);
		if (!job) throw httpError(404, '导入任务不存在');
		sendJson(req, res, 200, serializeImport(job), options.config);
		return;
	}

	const importQuestionsMatch = path.match(/^\/api\/imports\/([0-9a-f-]+)\/questions$/i);

	if (req.method === 'POST' && importQuestionsMatch) {
		const job = options.imports.getById(importQuestionsMatch[1]);
		if (!job) throw httpError(404, '导入任务不存在');
		if (job.files?.length) throw httpError(409, '文件导入请通过待确认结果逐题提交，以保留来源和冲突处理记录');
		const body = await readJson(req, options.config.maxRequestBytes);
		const items = options.questionService.saveMany(body.questions || [], {
			importId: job.id,
			source: 'image-corrected'
		});
		options.imports.linkQuestions(job.id, items.map((item) => item.id));
		options.imports.setImagesStatus(job.id, 'completed');
		options.imports.setStatus(job.id, 'completed', { questionCount: items.length });
		const updated = options.imports.setProgress(job.id, {
			stage: 'completed',
			completed: 1,
			total: 1,
			message: `已人工确认并保存 ${items.length} 道题`
		});
		sendJson(req, res, 201, { import: serializeImport(updated), items }, options.config);
		return;
	}

	const importProcessMatch = path.match(/^\/api\/imports\/([0-9a-f-]+)\/process$/i);
	if (req.method === 'POST' && importProcessMatch) {
		const job = options.imports.getById(importProcessMatch[1]);
		if (!job) throw httpError(404, '导入任务不存在');
		if (!job.canResume) {
			const expired = [...job.files, ...job.images].some((file) => file.locator?.expired || file.sourceLocator?.expired);
			throw httpError(expired ? 410 : 409, expired ? '原始文件已超过保留期限，无法重新处理' : '该任务没有需要继续处理的原始文件');
		}
		setImmediate(() => options.importProcessor.process(importProcessMatch[1]).catch(() => {}));
		sendJson(req, res, 202, { id: importProcessMatch[1], status: 'queued' }, options.config);
		return;
	}

	if (req.method === 'GET' && path === '/api/reviews/pending') {
		if (!options.importResults) throw httpError(503, '导入结果服务不可用');
		sendJson(req, res, 200, options.importResults.listPending({
			limit: url.searchParams.get('limit'),
			offset: url.searchParams.get('offset')
		}), options.config);
		return;
	}

	const importResultsMatch = path.match(/^\/api\/imports\/([0-9a-f-]+)\/results$/i);
	if (req.method === 'GET' && importResultsMatch) {
		if (!options.importResults) throw httpError(503, '导入结果服务不可用');
		sendJson(req, res, 200, options.importResults.get(importResultsMatch[1]), options.config);
		return;
	}

	const importReviewMatch = path.match(/^\/api\/imports\/([0-9a-f-]+)\/review$/i);
	if (req.method === 'POST' && importReviewMatch) {
		if (!options.importResults) throw httpError(503, '导入结果服务不可用');
		const confirmed = options.importResults.confirm(
			importReviewMatch[1],
			await readJson(req, options.config.maxRequestBytes)
		);
		sendJson(req, res, 200, {
			...confirmed,
			import: serializeImport(confirmed.import)
		}, options.config);
		return;
	}

	const importCancelMatch = path.match(/^\/api\/imports\/([0-9a-f-]+)\/cancel$/i);
	if (req.method === 'POST' && importCancelMatch) {
		const job = options.importProcessor.cancel(importCancelMatch[1]);
		sendJson(req, res, 200, serializeImport(job), options.config);
		return;
	}

	throw httpError(404, '接口不存在');
}

async function readJson(req, maxBytes) {
	const body = await readBuffer(req, maxBytes);
	try {
		return body.length ? JSON.parse(body.toString('utf8')) : {};
	} catch {
		throw httpError(400, 'JSON 格式错误');
	}
}

async function readUpload(req, maxBytes) {
	const contentType = String(req.headers['content-type'] || '');
	if (contentType.startsWith('application/json')) {
		const body = await readJson(req, maxBytes);
		const legacy = !Array.isArray(body.files);
		const entries = legacy ? body.images || [] : body.files;
		if (!Array.isArray(entries)) throw httpError(400, 'files/images 必须是数组');
		return { legacy, options: { aiFillAnswers: body.aiFillAnswers === true }, files: entries.map((image) => ({
			name: image.name,
			mimeType: image.mimeType,
			bytes: decodeBase64Image(image.dataBase64)
		})) };
	}
	if (!contentType.startsWith('multipart/form-data')) throw httpError(415, '请使用 multipart/form-data 或 JSON 上传文件');

	const length = Number(req.headers['content-length'] || 0);
	if (length > maxBytes) throw httpError(413, '上传内容过大');
	const limiter = new ByteLimitTransform(maxBytes);
	req.pipe(limiter);
	const request = new Request('http://localhost/api/imports', {
		method: 'POST',
		headers: req.headers,
		body: Readable.toWeb(limiter),
		duplex: 'half'
	});
	let form;
	try {
		form = await request.formData();
	} catch (error) {
		if (limiter.limitExceeded) throw httpError(413, '上传内容过大');
		throw httpError(400, `无法解析上传内容：${error.message}`);
	}

	const legacy = !form.has('files');
	const entries = [...form.getAll('files'), ...form.getAll('images'), ...form.getAll('image')];
	const files = await Promise.all(
		entries
			.filter((entry) => entry && typeof entry.arrayBuffer === 'function')
			.map(async (entry) => ({
				name: entry.name,
				mimeType: entry.type,
				bytes: Buffer.from(await entry.arrayBuffer())
			}))
	);
	return { files, legacy, options: { aiFillAnswers: form.get('aiFillAnswers') === 'true' } };
}

function decodeBase64Image(value) {
	const text = String(value || '').replace(/^data:[a-zA-Z0-9.+\/-]+;base64,/, '');
	if (!text || !/^[a-zA-Z0-9+/=\r\n]+$/.test(text)) throw httpError(400, '文件 Base64 格式错误');
	return Buffer.from(text, 'base64');
}

function readBuffer(req, maxBytes) {
	return new Promise((resolve, reject) => {
		const chunks = [];
		let size = 0;
		req.on('data', (chunk) => {
			size += chunk.length;
			if (size > maxBytes) {
				reject(httpError(413, '请求内容过大'));
				req.destroy();
				return;
			}
			chunks.push(chunk);
		});
		req.on('end', () => resolve(Buffer.concat(chunks)));
		req.on('error', reject);
	});
}

class ByteLimitTransform extends Transform {
	constructor(limit) {
		super();
		this.limit = limit;
		this.size = 0;
		this.limitExceeded = false;
	}

	_transform(chunk, encoding, callback) {
		this.size += chunk.length;
		if (this.size > this.limit) {
			this.limitExceeded = true;
			callback(new Error('request size limit exceeded'));
			return;
		}
		callback(null, chunk);
	}
}

function sendJson(req, res, status, data, config) {
	if (res.writableEnded) return;
	const headers = {
		'Content-Type': 'application/json; charset=utf-8',
		'Access-Control-Allow-Methods': 'GET,POST,DELETE,OPTIONS',
		'Access-Control-Allow-Headers': 'Content-Type,Authorization,X-API-Token',
		Vary: 'Origin'
	};
	const origin = String(req.headers.origin || '');
	if (origin && isAllowedOrigin(origin, config)) headers['Access-Control-Allow-Origin'] = origin;
	res.writeHead(status, headers);
	res.end(data === null ? '' : JSON.stringify(data));
}

function serializeImport(job) {
	return {
		...job,
		fileCount: job.files?.length || job.images?.length || 0,
		files: (job.files || []).map(({ storedPath, ...file }) => file),
		images: (job.images || []).map(({ storedPath, ...image }) => image)
	};
}

function isAllowedOrigin(origin, config) {
	return config.allowedOrigins.includes(origin) || /^https?:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?$/i.test(origin);
}

function requireApiToken(req, config) {
	const expected = String(config.apiToken || '');
	if (!expected) return;
	const authorization = String(req.headers.authorization || '');
	const bearer = authorization.match(/^Bearer\s+(.+)$/i)?.[1];
	const provided = String(bearer || req.headers['x-api-token'] || '');
	if (provided === expected) return;
	throw httpError(401, 'API 访问令牌无效');
}

function serveStatic(requestPath, res, options) {
	if (!options.staticDir) return false;
	const files = new Map([
		['/', 'index.html'],
		['/index.html', 'index.html'],
		['/app.css', 'app.css'],
		['/app.js', 'app.js'],
		['/manifest.webmanifest', 'manifest.webmanifest'],
		['/version.json', 'version.json']
	]);
	let filePath;
	if (files.has(requestPath)) {
		filePath = pathModule.join(options.staticDir, files.get(requestPath));
	} else {
		const iconMatch = requestPath.match(/^\/icons\/([a-z0-9-]+\.(?:svg|png))$/);
		if (!iconMatch) return false;
		const localIcon = pathModule.join(options.staticDir, 'icons', iconMatch[1]);
		filePath = fs.existsSync(localIcon)
			? localIcon
			: pathModule.join(options.iconDir || pathModule.join(process.cwd(), 'node_modules', 'lucide-static', 'icons'), iconMatch[1]);
	}
	if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) return false;
	const extension = pathModule.extname(filePath);
	const contentTypes = {
		'.html': 'text/html; charset=utf-8',
		'.css': 'text/css; charset=utf-8',
		'.js': 'text/javascript; charset=utf-8',
		'.svg': 'image/svg+xml',
		'.png': 'image/png',
		'.webmanifest': 'application/manifest+json',
		'.json': 'application/json; charset=utf-8'
	};
	res.writeHead(200, {
		'Content-Type': contentTypes[extension] || 'application/octet-stream',
		'Cache-Control': ['.html', '.js', '.css', '.webmanifest', '.json'].includes(extension) ? 'no-cache' : 'public, max-age=3600',
		'Content-Security-Policy': "default-src 'self'; img-src 'self' data: blob:; style-src 'self'; script-src 'self'; connect-src 'self' http: https:; font-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'",
		'X-Content-Type-Options': 'nosniff',
		'Referrer-Policy': 'no-referrer'
	});
	res.end(fs.readFileSync(filePath));
	return true;
}

function httpError(status, message) {
	const error = new Error(message);
	error.status = status;
	return error;
}

module.exports = { createApiServer, handleRequest };

const http = require('node:http');
const {
	loadConfig,
	saveConfig,
	loadCache,
	saveCache,
	flushCache,
	getCacheStats,
	setCacheItem
} = require('./config-store');
const { askLLM, reviewLLMAnswer, testLLMConnection, testVisionLLMConnection } = require('./llm-provider');
const { normalizeQuestionPayload, normalizeModelAnswer, cacheKey } = require('./answer-normalizer');
const {
	countAnswers,
	evaluateAnswerGuard,
	expectedReaderAnswerCount,
	isHtmlLikeAnswer,
	shouldRunAnswerReview
} = require('./answer-guard');
const { PROVIDER_PRESETS } = require('./provider-presets');

function createRuntime() {
	return {
		server: null,
		port: null,
		lastError: null,
		inFlight: new Map(),
		logs: []
	};
}

function pushLog(runtime, item) {
	runtime.logs.unshift({
		time: new Date().toISOString(),
		...item
	});
	runtime.logs.splice(200);
}

function createHttpError(status, message) {
	const error = new Error(message);
	error.status = status;
	return error;
}

function readBody(req) {
	return new Promise((resolve, reject) => {
		let body = '';
		req.on('data', (chunk) => {
			body += chunk;
			if (body.length > 1024 * 1024) {
				req.destroy();
				reject(createHttpError(413, '请求体过大'));
			}
		});
		req.on('end', () => resolve(body));
		req.on('error', reject);
	});
}

function parseJsonBody(body, errorMessage) {
	try {
		return body ? JSON.parse(body) : {};
	} catch {
		throw createHttpError(400, errorMessage);
	}
}

function send(req, res, status, data) {
	if (res.writableEnded) return;
	res.writeHead(status, {
		'Content-Type': 'application/json; charset=utf-8',
		...createCorsHeaders(req)
	});
	res.end(JSON.stringify(data));
}

function createCorsHeaders(req) {
	const origin = req.headers.origin;
	const headers = {
		'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
		'Access-Control-Allow-Headers': 'Content-Type,Authorization,X-OCS-Admin-Token',
		Vary: 'Origin'
	};
	if (!origin) {
		headers['Access-Control-Allow-Origin'] = '*';
	} else if (isAllowedCorsOrigin(origin)) {
		headers['Access-Control-Allow-Origin'] = origin;
	}
	return headers;
}

function isAllowedCorsOrigin(origin) {
	return (
		origin === 'null' ||
		/^https?:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?$/i.test(origin) ||
		/^(?:chrome|moz|safari-web)-extension:\/\//i.test(origin)
	);
}

function requireAdminToken(req) {
	const config = loadConfig();
	const token = String(config.localAdminToken || '').trim();
	if (!token) return;
	const headerToken = getRequestToken(req);
	if (headerToken === token) return;
	throw createHttpError(401, '管理接口需要本地访问令牌');
}

function requireTrustedOrigin(req) {
	const origin = req.headers.origin;
	if (!origin || isAllowedCorsOrigin(origin)) return;
	throw createHttpError(403, '不允许来自该网页来源的本地接口请求');
}

function getRequestToken(req) {
	const auth = String(req.headers.authorization || '').trim();
	const bearer = auth.match(/^Bearer\s+(.+)$/i);
	return String(bearer?.[1] || req.headers['x-ocs-admin-token'] || '').trim();
}

async function resolveAnswer(runtime, input, options = {}) {
	const payload = normalizeQuestionPayload(input);
	if (!payload.question) {
		const error = createHttpError(400, 'question 不能为空');
		error.payload = payload;
		throw error;
	}

	const config = loadConfig();
	const cache = loadCache();
	const key = cacheKey(payload);

	if (!options.skipCache && config.cacheEnabled && cache[key]) {
		const cached = normalizeCachedResult(payload, cache[key]);
		if (cached.answer !== cache[key].answer) {
			cache[key] = cached;
			saveCache(cache);
		}
		const cacheNeedsReview = shouldRunAnswerReview(config, payload, cached) && !cached.review?.checked;
		if (cacheNeedsReview) {
			pushLog(runtime, {
				status: 'blocked',
				question: payload.question,
				type: payload.type,
				options: payload.options,
				imageUrls: payload.imageUrls,
				answer: cached.answer,
				modelMode: cached.modelMode || 'cache',
				fallback: cached.fallback,
				textModelError: cached.textModelError,
				error: '旧缓存缺少二次复核记录，已跳过缓存并重新请求模型'
			});
		} else {
			const cachedGuard = evaluateAnswerGuard(config, payload, cached, cached.review);
			const cachedSubmission = resolveGuardedSubmission(config, payload, cached, cachedGuard, cached.review);
			if (cachedGuard.allowed) {
				pushLog(runtime, {
					status: 'cache',
					question: payload.question,
					type: payload.type,
					options: payload.options,
					imageUrls: payload.imageUrls,
					answer: cached.answer,
					confidence: cached.confidence,
					modelMode: cached.modelMode || 'cache',
					fallback: cached.fallback,
					textModelError: cached.textModelError,
					guard: cachedGuard
				});
				return createAnswerResponse(payload, cached, { cached: true, guard: cachedGuard });
			}
			if (cachedSubmission.answer) {
				pushLog(runtime, {
					status: 'warning',
					question: payload.question,
					type: payload.type,
					options: payload.options,
					imageUrls: payload.imageUrls,
					answer: cachedSubmission.answer,
					confidence: cached.confidence,
					modelMode: cached.modelMode || 'cache',
					fallback: cached.fallback,
					textModelError: cached.textModelError,
					guard: cachedGuard,
					review: cached.review,
					guardAutoSubmitted: true,
					submittedAnswerSource: cachedSubmission.source,
					error: `缓存答案未完全通过准确性保护，已按自动策略提交：${cachedGuard.issues.join('；')}`
				});
				return createAnswerResponse(payload, cached, {
					cached: true,
					guard: cachedGuard,
					review: cached.review,
					answerOverride: cachedSubmission.answer,
					guardAutoSubmitted: true,
					submittedAnswerSource: cachedSubmission.source,
					proposedAnswer: cached.answer
				});
			}
			pushLog(runtime, {
				status: 'blocked',
				question: payload.question,
				type: payload.type,
				options: payload.options,
				imageUrls: payload.imageUrls,
				answer: cached.answer,
				modelMode: cached.modelMode || 'cache',
				fallback: cached.fallback,
				textModelError: cached.textModelError,
				guard: cachedGuard,
				error: `缓存答案未通过准确性保护：${cachedGuard.issues.join('；')}`
			});
		}
	}

	let resultPromise = runtime.inFlight.get(key);
	if (!resultPromise) {
		resultPromise = askLLM(config, payload).finally(() => runtime.inFlight.delete(key));
		runtime.inFlight.set(key, resultPromise);
	}

	let result;
	try {
		result = await resultPromise;
	} catch (error) {
		error.payload = payload;
		throw error;
	}
	let review;
	if (shouldRunAnswerReview(config, payload, result)) {
		try {
			review = await reviewLLMAnswer(config, payload, result);
		} catch (error) {
			review = { checked: true, passed: false, error: error.message || String(error) };
		}
	}

	const guard = evaluateAnswerGuard(config, payload, result, review);
	const submission = resolveGuardedSubmission(config, payload, result, guard, review);
	const response = createAnswerResponse(payload, result, {
		guard,
		review,
		blocked: !submission.answer,
		answerOverride: submission.answer,
		guardAutoSubmitted: !guard.allowed && Boolean(submission.answer),
		submittedAnswerSource: submission.source,
		proposedAnswer: !guard.allowed ? result.answer : undefined
	});

	if (!guard.allowed && !submission.answer) {
		pushLog(runtime, {
			status: 'blocked',
			question: payload.question,
			type: payload.type,
			options: payload.options,
			imageUrls: payload.imageUrls,
			answer: result.answer,
			confidence: result.confidence,
			...createModelLogFields(result),
			guard,
			review,
			error: `答案已被准确性保护拦截：${guard.issues.join('；')}`
		});
		return response;
	}

	if (!guard.allowed && submission.answer) {
		pushLog(runtime, {
			status: 'warning',
			question: payload.question,
			type: payload.type,
			options: payload.options,
			imageUrls: payload.imageUrls,
			answer: submission.answer,
			confidence: result.confidence,
			...createModelLogFields(result),
			guard,
			review,
			guardAutoSubmitted: true,
			submittedAnswerSource: submission.source,
			error: `答案未完全通过准确性保护，已按自动策略提交：${guard.issues.join('；')}`
		});
		return response;
	}

	if (config.cacheEnabled && result.answer) {
		saveCache(setCacheItem(cache, key, response, config.maxCacheItems));
	}

	pushLog(runtime, {
		status: result.fallback ? 'warning' : 'ok',
		question: payload.question,
		type: payload.type,
		options: payload.options,
		imageUrls: payload.imageUrls,
		answer: result.answer,
		confidence: result.confidence,
		...createModelLogFields(result),
		guard,
		review,
		error: result.fallback ? `文本模型连接失败，已自动调用视觉模型：${result.textModelError || result.fallback.reason}` : undefined
	});

	return response;
}

function createAnswerResponse(payload, result, extra = {}) {
	const answer = extra.answerOverride ?? result.answer;
	return {
		question: payload.question,
		type: payload.type,
		options: payload.options,
		imageUrls: payload.imageUrls,
		answer: extra.blocked ? '' : answer,
		proposedAnswer: extra.proposedAnswer ?? (extra.blocked ? result.answer : undefined),
		confidence: result.confidence,
		modelMode: result.modelMode,
		model: result.model,
		fallback: result.fallback,
		textModelError: result.textModelError,
		raw: result.raw,
		...extra
	};
}

function normalizeCachedResult(payload, cached) {
	try {
		const normalized = normalizeModelAnswer(
			{
				answer: cached.answer,
				confidence: cached.confidence,
				raw: cached.raw
			},
			payload
		);
		return {
			...cached,
			answer: normalized.answer,
			confidence: normalized.confidence ?? cached.confidence,
			raw: cached.raw ?? normalized.raw
		};
	} catch {
		return cached;
	}
}

function createModelLogFields(result) {
	return {
		modelMode: result.modelMode,
		model: result.model,
		fallback: result.fallback,
		textModelError: result.textModelError
	};
}

function resolveGuardedSubmission(config, payload, result, guard, review) {
	if (guard.allowed) return { answer: result.answer, source: 'primary' };
	if (config.blockedAnswerPolicy === 'block') return { answer: '', source: 'blocked' };

	const candidates =
		config.blockedAnswerPolicy === 'prefer_primary'
			? [
					{ answer: result.answer, source: 'primary' },
					{ answer: review?.answer, source: 'review' }
			  ]
			: [
					{ answer: review?.answer, source: 'review' },
					{ answer: result.answer, source: 'primary' }
			  ];

	return candidates.find((candidate) => isSubmittableAnswer(payload, candidate.answer)) || { answer: '', source: 'blocked' };
}

function isSubmittableAnswer(payload, answer) {
	if (!answer) return false;
	if (isHtmlLikeAnswer(answer)) return false;
	const answerCount = countAnswers(answer);
	if (payload.type === 'single') return answerCount === 1;
	if (payload.type === 'reader') {
		const expected = expectedReaderAnswerCount(payload.options);
		return expected <= 0 || answerCount === expected;
	}
	if (payload.type === 'completion') {
		const expected = Array.isArray(payload.options) ? payload.options.length : 0;
		return expected <= 1 || answerCount === expected;
	}
	return answerCount > 0;
}

async function requestHandler(runtime, req, res) {
	try {
		if (req.method === 'OPTIONS') {
			send(req, res, 200, { ok: true });
			return;
		}

		const url = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`);

		if (req.method === 'GET' && url.pathname === '/health') {
			send(req, res, 200, getHealth(runtime));
			return;
		}

		if (req.method === 'GET' && url.pathname === '/providers') {
			send(req, res, 200, PROVIDER_PRESETS);
			return;
		}

		if (req.method === 'GET' && url.pathname === '/stats') {
			send(req, res, 200, {
				cache: getCacheStats(),
				logs: { count: runtime.logs.length },
				inFlight: runtime.inFlight.size,
				health: getHealth(runtime)
			});
			return;
		}

		if (req.method === 'GET' && url.pathname === '/config') {
			requireAdminToken(req);
			send(req, res, 200, maskConfig(loadConfig()));
			return;
		}

		if (req.method === 'POST' && url.pathname === '/config') {
			requireAdminToken(req);
			const input = parseJsonBody(await readBody(req), '配置 JSON 格式错误');
			const current = loadConfig();
			if (input.apiKey === '********') input.apiKey = current.apiKey;
			if (input.visionApiKey === '********') input.visionApiKey = current.visionApiKey;
			if (input.localAdminToken === '********') input.localAdminToken = current.localAdminToken;
			send(req, res, 200, maskConfig(saveConfig(input)));
			return;
		}

		if (req.method === 'POST' && url.pathname === '/test-connection') {
			requireTrustedOrigin(req);
			const startedAt = Date.now();
			const result = await testLLMConnection(loadConfig());
			send(req, res, 200, { ...result, elapsedMs: Date.now() - startedAt });
			return;
		}

		if (req.method === 'POST' && url.pathname === '/test-vision-connection') {
			requireTrustedOrigin(req);
			const startedAt = Date.now();
			const result = await testVisionLLMConnection(loadConfig());
			send(req, res, 200, { ...result, elapsedMs: Date.now() - startedAt });
			return;
		}

		if (req.method === 'POST' && url.pathname === '/test-question') {
			requireTrustedOrigin(req);
			const input = parseJsonBody(await readBody(req), '测试题 JSON 格式错误');
			const startedAt = Date.now();
			const result = await resolveAnswer(runtime, input, { skipCache: Boolean(input.skipCache) });
			send(req, res, 200, { ...result, elapsedMs: Date.now() - startedAt });
			return;
		}

		if (req.method === 'GET' && url.pathname === '/logs') {
			requireAdminToken(req);
			send(req, res, 200, runtime.logs);
			return;
		}

		if (req.method === 'POST' && url.pathname === '/logs/clear') {
			requireAdminToken(req);
			runtime.logs = [];
			send(req, res, 200, { ok: true });
			return;
		}

		if (req.method === 'POST' && url.pathname === '/cache/clear') {
			requireAdminToken(req);
			saveCache({}, { immediate: true });
			pushLog(runtime, { status: 'ok', question: '缓存已清空', answer: '' });
			send(req, res, 200, { ok: true });
			return;
		}

		if (req.method === 'GET' && url.pathname === '/ocs-config') {
			send(req, res, 200, createOcsConfig(loadConfig().port));
			return;
		}

		if (req.method === 'POST' && url.pathname === '/search') {
			requireTrustedOrigin(req);
			const input = parseJsonBody(await readBody(req), '请求 JSON 格式错误');
			send(req, res, 200, await resolveAnswer(runtime, input));
			return;
		}

		send(req, res, 404, { error: '接口不存在' });
	} catch (error) {
		pushLog(runtime, {
			status: 'error',
			error: error.message,
			question: error.payload?.question,
			type: error.payload?.type,
			options: error.payload?.options,
			imageUrls: error.payload?.imageUrls
		});
		send(req, res, error.status || 500, { error: error.message });
	}
}

function getHealth(runtime) {
	const config = loadConfig();
	return {
		ok: !runtime.lastError,
		port: runtime.port || config.port,
		model: config.model,
		cacheEnabled: config.cacheEnabled,
		error: runtime.lastError?.message
	};
}

function maskConfig(config) {
	return {
		...config,
		apiKey: config.apiKey ? '********' : '',
		visionApiKey: config.visionApiKey ? '********' : '',
		localAdminToken: config.localAdminToken ? '********' : ''
	};
}

function createOcsConfig(port) {
	const baseURL = `http://127.0.0.1:${port}`;
	return [
		{
			name: '本地大模型题库',
			homepage: baseURL,
			url: `${baseURL}/search`,
			method: 'post',
			type: 'GM_xmlhttpRequest',
			contentType: 'json',
			headers: {
				'Content-Type': 'application/json'
			},
			data: {
				question: '${title}',
				options: {
					handler:
						"return function(env){ return String(env.options || '').split('\\n').map(function(item){ return item.trim(); }).filter(Boolean); }"
				},
				imageUrls: {
					handler:
						"return function(env){ var text = [env.title || '', env.options || ''].join('\\n'); var matches = String(text).match(/https?:\\/\\/[^\\s\"'<>]+|data:image\\/[a-zA-Z0-9.+-]+;base64,[a-zA-Z0-9+/=]+/g) || []; var result = []; function clean(url){ return String(url || '').replace(/[),），。；;！!】\\]]+$/g, '').trim(); } function splitJoined(url){ var text = String(url || ''); if (!text || text.indexOf('data:image/') === 0) return [text]; var starts = []; var re = /https?:\\/\\//g; var match; while ((match = re.exec(text))) starts.push(match.index); if (starts.length <= 1) return [text]; return starts.map(function(start, index){ return text.slice(start, starts[index + 1] || text.length); }); } function isImage(url){ if (!url) return false; if (url.indexOf('data:image/') === 0) return true; try { var parsed = new URL(url); var path = parsed.pathname || ''; var query = parsed.search || ''; var host = parsed.hostname || ''; return /\\.(png|jpe?g|gif|webp|bmp|svg)(?:[?#]|$)/i.test(path) || /\\/(?:image|img|pic|photo|upload|attachment|file)\\b|[?&](?:image|img|pic|photo|file)=/i.test(path + query) || /(^|\\.)((p\\.)?ananas\\.chaoxing\\.com|.*(image|img|pic|photo|cdn|oss|cos|obs|qpic|alicdn|myqcloud|cloudfront).*)$/i.test(host); } catch (error) { return false; } } for (var i = 0; i < matches.length; i += 1) { var parts = splitJoined(matches[i]); for (var j = 0; j < parts.length; j += 1) { var url = clean(parts[j]); if (isImage(url) && result.indexOf(url) === -1) result.push(url); } } return result; }"
				},
				type: '${type}'
			},
			handler:
				"return function(res){ if (!res || !res.answer) return undefined; var tags = []; if (res.fallback) { tags.push({ text: '视觉回退', title: '文本模型连接失败，已自动调用视觉模型：' + (res.textModelError || (res.fallback && res.fallback.reason) || '未知原因'), color: 'yellow' }); } return [res.question || '', res.answer, { type: res.type, options: res.options, confidence: res.confidence, imageUrls: res.imageUrls, modelMode: res.modelMode, model: res.model, fallback: res.fallback, textModelError: res.textModelError, tags: tags }]; }"
		}
	];
}

function verifyOcsConfig(port) {
	const wrapper = createOcsConfig(port)[0];
	const env = {
		title:
			'【单选题】当今世界变乱交织，（ ）日益成为全球稀缺资源。https://p.ananas.chaoxing.com/star3/origin/demo1.pnghttps://p.ananas.chaoxing.com/star3/origin/demo2.png',
		options: '冲突\n确定性\n霸权\n分歧',
		type: 'single'
	};
	const requestData = {};

	for (const [key, value] of Object.entries(wrapper.data || {})) {
		if (value && typeof value === 'object' && Reflect.has(value, 'handler')) {
			const handler = Function(value.handler)();
			requestData[key] = handler(env);
		} else {
			requestData[key] = resolveTemplateValue(value, env);
		}
	}

	const mockResponse = {
		question: env.title,
		type: 'single',
		options: ['冲突', '确定性', '霸权', '分歧'],
		answer: '确定性',
		confidence: 0.8
	};
	const responseHandler = Function(wrapper.handler)();
	const parsed = responseHandler(mockResponse);
	const fallbackParsed = responseHandler({
		...mockResponse,
		modelMode: 'vision-fallback',
		fallback: { from: 'text', to: 'vision', reason: '文本接口超时' },
		textModelError: '文本接口超时'
	});

	const ok =
		wrapper.url === `http://127.0.0.1:${port}/search` &&
		wrapper.method === 'post' &&
		wrapper.type === 'GM_xmlhttpRequest' &&
		wrapper.contentType === 'json' &&
		requestData.question === env.title &&
		requestData.type === env.type &&
		Array.isArray(requestData.options) &&
		requestData.options.length === 4 &&
		Array.isArray(requestData.imageUrls) &&
		requestData.imageUrls.length === 2 &&
		Array.isArray(parsed) &&
		parsed[1] === '确定性' &&
		Array.isArray(fallbackParsed?.[2]?.tags) &&
		fallbackParsed[2].tags.some((tag) => tag.text === '视觉回退');

	return {
		ok,
		config: wrapper,
		simulatedEnv: env,
		requestData,
		parsedResult: parsed,
		fallbackParsedResult: fallbackParsed,
		checks: [
			{ name: '接口地址', ok: wrapper.url === `http://127.0.0.1:${port}/search` },
			{ name: '请求方式', ok: wrapper.method === 'post' },
			{ name: '跨域模式', ok: wrapper.type === 'GM_xmlhttpRequest' },
			{ name: 'JSON 响应', ok: wrapper.contentType === 'json' },
			{ name: '题目字段', ok: requestData.question === env.title },
			{ name: '选项字段', ok: Array.isArray(requestData.options) && requestData.options.length === 4 },
			{ name: '题型字段', ok: requestData.type === env.type },
			{ name: '图片字段', ok: Array.isArray(requestData.imageUrls) && requestData.imageUrls.length === 2 },
			{ name: '答案解析', ok: Array.isArray(parsed) && parsed[1] === '确定性' },
			{
				name: '回退标签',
				ok: Array.isArray(fallbackParsed?.[2]?.tags) && fallbackParsed[2].tags.some((tag) => tag.text === '视觉回退')
			}
		]
	};
}

function resolveTemplateValue(value, env) {
	if (typeof value !== 'string') return value;
	return value.replace(/\${(.*?)}/g, (_, key) => env[key] ?? '');
}

function startServer(runtime = createRuntime(), port = loadConfig().port) {
	if (runtime.server) return runtime.server;

	runtime.server = http.createServer((req, res) => {
		requestHandler(runtime, req, res);
	});

	runtime.server.on('error', (error) => {
		runtime.lastError = error;
		pushLog(runtime, { status: 'error', error: `本地服务启动失败：${error.message}` });
	});

	runtime.server.listen(port, '127.0.0.1', () => {
		runtime.port = port;
		runtime.lastError = null;
	});

	return runtime.server;
}

function stopServer(runtime) {
	return new Promise((resolve) => {
		flushCache();
		if (!runtime.server) {
			resolve();
			return;
		}
		runtime.server.close(() => {
			runtime.server = null;
			runtime.port = null;
			resolve();
		});
	});
}

module.exports = {
	createRuntime,
	startServer,
	stopServer,
	createOcsConfig,
	verifyOcsConfig,
	resolveAnswer,
	requestHandler
};

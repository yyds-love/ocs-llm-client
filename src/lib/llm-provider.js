const { buildPrompt, normalizeModelAnswer } = require('./answer-normalizer');
const sharp = require('sharp');

const VISION_TEST_IMAGE =
	'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAIAAAD8GO2jAAAAKklEQVR4nGO4o6ZGU8QwasGoBaMWjFowasGoBaMWjFowasGoBaMWDBULAIjyoD0k0I5JAAAAAElFTkSuQmCC';
const imageDataUrlCache = new Map();
const MAX_IMAGE_CACHE_ITEMS = 80;
const MAX_IMAGE_CACHE_BYTES = 64 * 1024 * 1024;
const MAX_CONCURRENT_IMAGE_DOWNLOADS = 2;
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const IMAGE_CACHE_TTL_MS = 5 * 60 * 1000;
let imageDataUrlCacheBytes = 0;
let activeImageDownloads = 0;
const imageDownloadQueue = [];

async function askLLM(config, payload, options = {}) {
	const route = resolveModelRoute(config, payload);

	try {
		return await requestLLMWithRoute(route, payload, options);
	} catch (error) {
		if (options.signal?.aborted) throw options.signal.reason instanceof Error ? options.signal.reason : error;
		if (!shouldFallbackToVision(config, route, error)) {
			throw error;
		}

		const fallbackRoute = resolveVisionFallbackRoute(config, payload);
		try {
			const result = await requestLLMWithRoute(fallbackRoute, payload, options);
			const textModelError = formatErrorMessage(error);
			return {
				...result,
				fallback: {
					from: 'text',
					to: 'vision',
					reason: textModelError
				},
				textModelError
			};
		} catch (fallbackError) {
			throw createVisionFallbackError(error, fallbackError);
		}
	}
}

async function requestLLMWithRoute(route, payload, options = {}) {
	validateConfig(route.config);

	const endpoints = createEndpointCandidates(route.config.baseURL, 'chat/completions');
	const maxRetries = Math.max(0, Math.min(3, Number.parseInt(route.config.maxRetries, 10) || 0));
	const messageImageUrls = await prepareMessageImageUrls(route.imageUrls, route.modelMode, options);
	let lastError;

	for (let attempt = 0; attempt <= maxRetries; attempt++) {
		if (options.signal?.aborted) throw options.signal.reason instanceof Error ? options.signal.reason : new Error('请求已取消');
		for (const endpoint of endpoints) {
			try {
				const content = await requestChatCompletion(endpoint, route.config, payload, {
					useJsonResponseFormat: route.config.useJsonResponseFormat !== false,
					modelMode: route.modelMode,
					imageUrls: messageImageUrls,
					signal: options.signal
				});
				return withRouteMeta(normalizeModelAnswer(content, payload), route);
			} catch (error) {
				lastError = error;

				if (shouldRetryWithoutJsonMode(error, route.config)) {
					const content = await requestChatCompletion(endpoint, route.config, payload, {
						useJsonResponseFormat: false,
						modelMode: route.modelMode,
						imageUrls: messageImageUrls,
						signal: options.signal
					});
					return withRouteMeta(normalizeModelAnswer(content, payload), route);
				}

				if (shouldTryNextEndpoint(error, endpoint, endpoints)) continue;
				if (!isRetryable(error) || attempt >= maxRetries) break;
			}
		}
		if (!isRetryable(lastError) || attempt >= maxRetries) break;
		await sleep(600 * (attempt + 1), options.signal);
	}

	throw lastError;
}

async function testLLMConnection(config) {
	const result = await askLLM(config, {
		question: '1 + 1 = ?',
		options: ['1', '2', '3', '4'],
		type: 'single'
	});
	return {
		ok: Boolean(result.answer),
		answer: result.answer,
		confidence: result.confidence,
		modelMode: result.modelMode,
		model: result.model,
		fallback: result.fallback,
		textModelError: result.textModelError
	};
}

async function testVisionLLMConnection(config) {
	const result = await askLLM(
		{
			...config,
			autoVisionEnabled: true
		},
		{
			question: '请识别这张测试图片的主色。只从选项中选择最接近的颜色。',
			options: ['红色', '蓝色', '绿色', '黄色'],
			type: 'single',
			imageUrls: [VISION_TEST_IMAGE]
		}
	);
	return {
		ok: Boolean(result.answer),
		answer: result.answer,
		confidence: result.confidence,
		modelMode: result.modelMode,
		model: result.model,
		imageCount: result.imageUrls?.length || 0
	};
}

async function reviewLLMAnswer(config, payload, primaryResult, options = {}) {
	const reviewConfig = {
		...config,
		temperature: 0,
		systemPrompt:
			`${config.systemPrompt || ''}\n\n` +
			'你正在进行答案复核。请独立重新解题，不要默认相信上一轮答案。仍然只返回严格 JSON。'
	};
	// Do not show the first answer: the second pass must solve the original
	// question independently rather than rationalize an existing answer.
	const reviewResult = await askLLM(reviewConfig, payload, options);
	return {
		checked: true,
		passed: compareAnswers(payload.type, primaryResult.answer, reviewResult.answer),
		answer: reviewResult.answer,
		confidence: reviewResult.confidence,
		modelMode: reviewResult.modelMode,
		model: reviewResult.model,
		fallback: reviewResult.fallback,
		textModelError: reviewResult.textModelError,
		raw: reviewResult.raw
	};
}

async function listModels(config) {
	validateModelListConfig(config);
	const endpoints = createEndpointCandidates(config.baseURL, 'models');
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), Number(config.timeoutMs || 30000));

	try {
		let lastError;
		for (const endpoint of endpoints) {
			try {
				const response = await fetch(endpoint, {
					method: 'GET',
					signal: controller.signal,
					headers: {
						Authorization: `Bearer ${config.apiKey}`
					}
				});

				const responseText = await response.text();
				if (isHtmlResponse(responseText, response.headers.get('content-type'))) {
					const error = createHtmlResponseError(endpoint, response.status);
					if (shouldTryNextEndpoint(error, endpoint, endpoints)) {
						lastError = error;
						continue;
					}
					throw error;
				}
				const data = parseResponseBody(responseText);

				if (!response.ok) {
					const message = data?.error?.message || data?.message || responseText || `HTTP ${response.status}`;
					const error = new Error(`获取模型列表失败：${message}（请求地址：${endpoint}）`);
					error.status = response.status;
					error.response = data || responseText;
					error.endpoint = endpoint;
					if (shouldTryNextEndpoint(error, endpoint, endpoints)) {
						lastError = error;
						continue;
					}
					throw error;
				}

				const models = normalizeModelList(data);
				if (!models.length) {
					const error = new Error(`模型列表为空，请确认该接口是否支持模型列表接口（请求地址：${endpoint}）`);
					error.status = 204;
					error.response = data;
					error.endpoint = endpoint;
					if (shouldTryNextEndpoint(error, endpoint, endpoints)) {
						lastError = error;
						continue;
					}
					throw error;
				}
				return {
					ok: true,
					models
				};
			} catch (error) {
				lastError = error;
				if (shouldTryNextEndpoint(error, endpoint, endpoints)) continue;
				throw error;
			}
		}
		throw lastError;
	} catch (error) {
		if (error.name === 'AbortError') {
			throw new Error('获取模型列表超时，请检查接口地址或稍后重试');
		}
		throw error;
	} finally {
		clearTimeout(timer);
	}
}

function validateConfig(config) {
	if (!config.apiKey) throw createConfigError('请先配置大模型 API Key');
	if (!config.model) throw createConfigError('请先配置模型名称');

	validateEndpoint(config.baseURL);
}

function validateModelListConfig(config) {
	if (!config.apiKey) throw createConfigError('请先填写接口密钥');
	validateEndpoint(config.baseURL);
}

function validateEndpoint(baseURL) {
	try {
		const url = new URL(baseURL);
		if (!['http:', 'https:'].includes(url.protocol)) throw new Error();
	} catch {
		throw createConfigError('大模型接口地址无效，请填写完整的 http 或 https 地址');
	}
}

function createEndpointCandidates(baseURL, path) {
	const normalized = String(baseURL || '').trim().replace(/\/+$/, '');
	const candidates = [`${normalized}/${path}`];
	try {
		const url = new URL(normalized);
		if (url.pathname === '' || url.pathname === '/') {
			candidates.push(`${url.origin}/v1/${path}`);
		}
	} catch {
		// validateEndpoint 会负责抛出可读错误。
	}
	return [...new Set(candidates)];
}

function createConfigError(message) {
	const error = new Error(message);
	error.status = 400;
	return error;
}

function resolveModelRoute(config, payload) {
	const imageUrls = limitImageUrls(payload.imageUrls || [], config.visionMaxImages);
	if (imageUrls.length && config.autoVisionEnabled === false) {
		throw imageInputError('检测到图片题，但图片识别已关闭，不能在缺少图片内容的情况下自动作答', 'VISION_DISABLED');
	}
	if (!imageUrls.length) {
		return {
			config,
			modelMode: 'text',
			imageUrls
		};
	}

	const visionModel = String(config.visionModel || '').trim();
	const primaryModel = String(config.model || '').trim();
	if (!visionModel && !isLikelyVisionModel(primaryModel)) {
		throw createConfigError(
			`检测到图片题，但当前文本模型“${primaryModel || '未配置'}”不像视觉模型。请在“模型配置 → 图片题识别”填写视觉模型名称，或换成支持图片识别的多模态模型。`
		);
	}

	return {
		config: {
			...config,
			baseURL: config.visionBaseURL || config.baseURL,
			apiKey: config.visionApiKey || config.apiKey,
			model: visionModel || primaryModel,
			useJsonResponseFormat: config.visionUseJsonResponseFormat !== false
		},
		modelMode: 'vision',
		imageUrls
	};
}

function resolveVisionFallbackRoute(config, payload) {
	const imageUrls = limitImageUrls(payload.imageUrls || [], config.visionMaxImages);
	const visionModel = String(config.visionModel || '').trim();
	const primaryModel = String(config.model || '').trim();
	const model = visionModel || primaryModel;
	if (!model) {
		throw createConfigError('文本模型连接失败，但未配置可用于回退的视觉模型名称。');
	}

	return {
		config: {
			...config,
			baseURL: config.visionBaseURL || config.baseURL,
			apiKey: config.visionApiKey || config.apiKey,
			model,
			useJsonResponseFormat: config.visionUseJsonResponseFormat !== false
		},
		modelMode: 'vision-fallback',
		imageUrls
	};
}

function withRouteMeta(result, route) {
	return {
		...result,
		modelMode: route.modelMode,
		model: route.config.model,
		imageUrls: route.imageUrls
	};
}

function limitImageUrls(imageUrls, maxImages) {
	const limit = Math.max(1, Math.min(8, Number.parseInt(maxImages, 10) || 4));
	if (!Array.isArray(imageUrls)) throw imageInputError('图片列表必须是数组', 'INVALID_IMAGE_INPUT');
	const unique = [...new Set(imageUrls.map((value) => String(value || '').trim()).filter(Boolean))];
	if (unique.length > limit) {
		throw imageInputError(`本题包含 ${unique.length} 张图片，超过视觉模型配置上限 ${limit} 张；为避免漏图作答，已停止本次分析`, 'VISION_IMAGE_LIMIT');
	}
	return unique;
}

async function prepareMessageImageUrls(imageUrls, modelMode, options = {}) {
	if (!isVisionRouteMode(modelMode)) return [];
	const urls = imageUrls || [];
	return waitForSignal(Promise.all(urls.map((url) => prepareMessageImageUrl(url, options))), options.signal);
}

async function prepareMessageImageUrl(url, options = {}) {
	const value = String(url || '').trim();
	if (options.signal?.aborted) throw options.signal.reason || new Error('请求已取消');
	if (/^data:image\//i.test(value)) {
		const matched = value.match(/^data:(image\/[a-z0-9.+-]+);base64,([a-z0-9+/]*={0,2})$/i);
		if (!matched || !matched[2] || matched[2].length > Math.ceil(MAX_IMAGE_BYTES / 3) * 4) {
			throw imageInputError('图片数据为空、格式无效或超过 8 MiB', 'INVALID_IMAGE_INPUT');
		}
		const bytes = Buffer.from(matched[2], 'base64');
		if (bytes.toString('base64').replace(/=+$/, '') !== matched[2].replace(/=+$/, '')) {
			throw imageInputError('图片 Base64 数据无效', 'INVALID_IMAGE_INPUT');
		}
		return normalizeImageBytes(bytes);
	}
	if (!/^https?:\/\//i.test(value)) throw imageInputError('图片地址必须为 HTTP、HTTPS 或 Base64 图片数据', 'INVALID_IMAGE_INPUT');
	const cached = options.forceRefresh ? undefined : getImageCache(value);
	if (cached) return cached;
	const pending = runLimitedImageDownload(() => downloadImageAsDataUrl(value))
		.then((dataUrl) => {
			setImageCache(value, dataUrl);
			return dataUrl;
		})
		.catch((error) => {
			deleteImageCache(value);
			throw error;
		});
	setImageCache(value, pending);
	return pending;
}

async function downloadImageAsDataUrl(url) {
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), 15000);
	try {
		const response = await fetch(url, {
			method: 'GET',
			signal: controller.signal,
			headers: {
				'User-Agent':
					'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120 Safari/537.36',
				Referer: 'https://mooc1.chaoxing.com/'
			}
		});
		if (!response.ok) {
			throw new Error(`HTTP ${response.status}`);
		}

		const contentType = String(response.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
		if (contentType && !contentType.startsWith('image/') && contentType !== 'application/octet-stream') {
			throw imageInputError('图片地址返回的不是图片，可能需要登录或链接已失效', 'IMAGE_UNAVAILABLE');
		}
		const declaredLength = Number(response.headers.get('content-length') || 0);
		if (declaredLength > MAX_IMAGE_BYTES) throw imageInputError('图片超过 8 MiB 限制', 'INVALID_IMAGE_INPUT');
		const chunks = [];
		let totalBytes = 0;
		for await (const chunk of response.body || []) {
			totalBytes += chunk.byteLength;
			if (totalBytes > MAX_IMAGE_BYTES) {
				controller.abort();
				throw imageInputError('图片超过 8 MiB 限制', 'INVALID_IMAGE_INPUT');
			}
			chunks.push(Buffer.from(chunk));
		}
		return await normalizeImageBytes(Buffer.concat(chunks));
	} catch (error) {
		if (error.name === 'AbortError') {
			throw new Error(`本地客户端下载图片超时：${url}`);
		}
		const failure = new Error(`本地客户端下载图片失败：${formatErrorMessage(error)}（图片地址：${url}）`);
		failure.code = error.code || 'IMAGE_UNAVAILABLE';
		failure.status = error.status || 422;
		throw failure;
	} finally {
		clearTimeout(timer);
	}
}

function getImageCache(url) {
	const entry = imageDataUrlCache.get(url);
	if (!entry) return undefined;
	if (entry.expiresAt <= Date.now()) {
		deleteImageCache(url);
		return undefined;
	}
	imageDataUrlCache.delete(url);
	imageDataUrlCache.set(url, entry);
	return entry.value;
}

function setImageCache(url, value, bytes = estimateImageCacheBytes(value)) {
	deleteImageCache(url);
	const entry = {
		value,
		bytes: Math.max(0, Number(bytes) || 0),
		expiresAt: Date.now() + IMAGE_CACHE_TTL_MS
	};
	imageDataUrlCache.set(url, entry);
	imageDataUrlCacheBytes += entry.bytes;
	trimImageCache();
}

function deleteImageCache(url) {
	const existing = imageDataUrlCache.get(url);
	if (!existing) return;
	imageDataUrlCacheBytes = Math.max(0, imageDataUrlCacheBytes - existing.bytes);
	imageDataUrlCache.delete(url);
}

function trimImageCache() {
	while (imageDataUrlCache.size > MAX_IMAGE_CACHE_ITEMS || imageDataUrlCacheBytes > MAX_IMAGE_CACHE_BYTES) {
		const firstKey = imageDataUrlCache.keys().next().value;
		if (!firstKey) return;
		deleteImageCache(firstKey);
	}
}

function estimateImageCacheBytes(value) {
	return typeof value === 'string' ? Buffer.byteLength(value, 'utf8') : 0;
}

function runLimitedImageDownload(task) {
	return new Promise((resolve, reject) => {
		imageDownloadQueue.push({ task, resolve, reject });
		drainImageDownloadQueue();
	});
}

function drainImageDownloadQueue() {
	while (activeImageDownloads < MAX_CONCURRENT_IMAGE_DOWNLOADS && imageDownloadQueue.length > 0) {
		const item = imageDownloadQueue.shift();
		activeImageDownloads += 1;
		Promise.resolve()
			.then(item.task)
			.then(
				(result) => {
					activeImageDownloads = Math.max(0, activeImageDownloads - 1);
					drainImageDownloadQueue();
					item.resolve(result);
				},
				(error) => {
					activeImageDownloads = Math.max(0, activeImageDownloads - 1);
					drainImageDownloadQueue();
					item.reject(error);
				}
			);
	}
}

function clearImageCache() {
	imageDataUrlCache.clear();
	imageDataUrlCacheBytes = 0;
}

function getImageCacheStats() {
	return {
		count: imageDataUrlCache.size,
		bytes: imageDataUrlCacheBytes,
		activeDownloads: activeImageDownloads,
		queuedDownloads: imageDownloadQueue.length,
		maxItems: MAX_IMAGE_CACHE_ITEMS,
		maxBytes: MAX_IMAGE_CACHE_BYTES,
		maxConcurrentDownloads: MAX_CONCURRENT_IMAGE_DOWNLOADS
	};
}

async function normalizeImageBytes(bytes) {
	if (!bytes.length || bytes.length > MAX_IMAGE_BYTES) {
		throw imageInputError('图片内容为空或超过 8 MiB', 'INVALID_IMAGE_INPUT');
	}
	try {
		const image = sharp(bytes, { limitInputPixels: 40000000, failOn: 'error' });
		const metadata = await image.metadata();
		// Metadata alone can succeed for a truncated file. Decode the pixels too.
		await image.stats();
		let format = metadata.format;
		let output = bytes;
		if (!['png', 'jpeg', 'webp', 'gif'].includes(format)) {
			output = await image.png().toBuffer();
			format = 'png';
		}
		if (output.length > MAX_IMAGE_BYTES) throw new Error('转换后的图片超过 8 MiB');
		return `data:image/${format};base64,${output.toString('base64')}`;
	} catch (error) {
		throw imageInputError(`图片数据不能解码：${formatErrorMessage(error)}`, 'INVALID_IMAGE_INPUT');
	}
}

function imageInputError(message, code) {
	const error = new Error(message);
	error.code = code;
	error.status = 422;
	return error;
}

function isLikelyVisionModel(model) {
	const text = String(model || '').toLowerCase();
	return /gpt-4o|gpt-4\.1|gpt-5|vision|omni|[-_]vl\b|qwen.*vl|glm.*v|gemini|claude|doubao.*vision|kimi.*vision|deepseek.*vl/.test(
		text
	);
}

function buildMessages(config, payload, options) {
	const imageUrls = isVisionRouteMode(options.modelMode) ? options.imageUrls || [] : [];
	const prompt = buildPrompt(payload);
	const userContent = imageUrls.length
		? [
				{ type: 'text', text: prompt },
				...imageUrls.flatMap((url, index) => [
					{ type: 'text', text: `图片 ${index + 1}${/^https?:\/\//i.test(payload.imageUrls?.[index] || '') ? `，对应原始引用：${payload.imageUrls[index]}` : ''}` },
					{ type: 'image_url', image_url: { url } }
				])
		  ]
		: prompt;

	return [
		{ role: 'system', content: config.systemPrompt },
		{ role: 'user', content: userContent }
	];
}

function isVisionRouteMode(modelMode) {
	return modelMode === 'vision' || modelMode === 'vision-fallback';
}

async function requestChatCompletion(endpoint, config, payload, options) {
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), Number(config.timeoutMs || 60000));

	try {
		const body = {
			model: config.model,
			temperature: Number(config.temperature || 0),
			messages: buildMessages(config, payload, options)
		};

		if (options.useJsonResponseFormat) {
			body.response_format = { type: 'json_object' };
		}

		const requestSignal = options.signal ? AbortSignal.any([controller.signal, options.signal]) : controller.signal;
		const response = await fetch(endpoint, {
			method: 'POST',
			signal: requestSignal,
			headers: {
				'Content-Type': 'application/json',
				Authorization: `Bearer ${config.apiKey}`
			},
			body: JSON.stringify(body)
		});

		const responseText = await response.text();
		if (isHtmlResponse(responseText, response.headers.get('content-type'))) {
			throw createHtmlResponseError(endpoint, response.status);
		}
		const data = parseResponseBody(responseText);

		if (!response.ok) {
			const message = data?.error?.message || data?.message || responseText || `HTTP ${response.status}`;
			const error = new Error(`大模型接口请求失败：${message}（请求地址：${endpoint}）`);
			error.status = response.status;
			error.response = data || responseText;
			error.endpoint = endpoint;
			throw error;
		}

		const content = extractCompletionContent(data);
		if (isHtmlResponse(content)) {
			throw createHtmlResponseError(endpoint, response.status, 'content');
		}
		if (!content) throw new Error('大模型返回内容为空');
		return content;
	} catch (error) {
		if (options.signal?.aborted) throw options.signal.reason instanceof Error ? options.signal.reason : error;
		if (error.name === 'AbortError') {
			throw new Error('大模型请求超时，请检查网络或调大超时时间');
		}
		throw error;
	} finally {
		clearTimeout(timer);
	}
}

function parseResponseBody(text) {
	if (!text) return {};
	try {
		return JSON.parse(text);
	} catch {
		return { content: text };
	}
}

function extractCompletionContent(data) {
	const content = data?.choices?.[0]?.message?.content ?? data?.choices?.[0]?.text ?? data?.content;
	if (Array.isArray(content)) {
		return content
			.map((item) => (typeof item === 'string' ? item : item?.text || item?.content || ''))
			.filter(Boolean)
			.join('\n');
	}
	return content;
}

function isHtmlResponse(text, contentType = '') {
	const body = String(text || '').trim().toLowerCase();
	const type = String(contentType || '').toLowerCase();
	return (
		type.includes('text/html') ||
		body.startsWith('<!doctype html') ||
		body.startsWith('<html') ||
		(body.includes('<html') && body.includes('</html>')) ||
		(body.includes('<head') && body.includes('<body'))
	);
}

function shouldFallbackToVision(config, route, error) {
	if (route.modelMode !== 'text') return false;
	if (config.autoVisionEnabled === false) return false;
	if (!hasVisionFallbackConfig(config)) return false;
	return isTextModelConnectionFailure(error);
}

function hasVisionFallbackConfig(config) {
	return Boolean(config.visionBaseURL || config.visionApiKey || config.visionModel);
}

function isTextModelConnectionFailure(error) {
	const message = formatErrorMessage(error).toLowerCase();
	return (
		Boolean(error?.endpoint || error?.htmlResponse || error?.status) ||
		/大模型接口请求失败|大模型请求超时|模型接口返回了网页|网页 html|openai 兼容|fetch failed|network|timeout|timed out|abort|econn|enotfound|etimedout|eai_again|超时|连接|请求失败/.test(
			message
		)
	);
}

function createVisionFallbackError(textError, visionError) {
	const error = new Error(
		`文本模型连接失败，已尝试调用视觉模型但仍失败。文本模型错误：${formatErrorMessage(textError)}；视觉模型错误：${formatErrorMessage(visionError)}`
	);
	error.status = visionError?.status || textError?.status;
	error.primaryError = serializeError(textError);
	error.fallbackError = serializeError(visionError);
	return error;
}

function formatErrorMessage(error) {
	return error?.message || String(error || '未知错误');
}

function serializeError(error) {
	return {
		message: formatErrorMessage(error),
		status: error?.status,
		endpoint: error?.endpoint
	};
}

function createHtmlResponseError(endpoint, status, source = 'response') {
	const httpStatus = Number(status);
	const statusLabel = Number.isFinite(httpStatus) ? `HTTP ${httpStatus}` : '未知状态';
	let message;

	if (httpStatus === 429 || httpStatus >= 500) {
		message = `模型服务暂时返回了 HTML 错误页（${statusLabel}），可能是模型网关或上游服务异常，系统将按重试配置再次请求。`;
	} else if (source === 'content') {
		message = `模型返回的消息内容是 HTML，而不是答案 JSON（${statusLabel}）。请确认所选模型支持当前请求格式。`;
	} else {
		message = `模型接口返回了网页 HTML，而不是 OpenAI 兼容的 JSON 响应（${statusLabel}）。请检查 API 根地址是否正确，例如 https://域名/v1。`;
	}

	const error = new Error(`${message}（请求地址：${endpoint}）`);
	error.status = Number.isFinite(httpStatus) ? httpStatus : undefined;
	error.endpoint = endpoint;
	error.htmlResponse = true;
	return error;
}

function normalizeModelList(data) {
	const list = Array.isArray(data?.data) ? data.data : Array.isArray(data?.models) ? data.models : Array.isArray(data) ? data : [];
	return list
		.map((item) => {
			if (typeof item === 'string') return item;
			return item?.id || item?.name || item?.model;
		})
		.filter(Boolean)
		.map(String)
		.filter((item, index, array) => array.indexOf(item) === index)
		.sort((a, b) => a.localeCompare(b));
}

function shouldRetryWithoutJsonMode(error, config) {
	if (config.useJsonResponseFormat === false) return false;
	const text = `${error.message || ''} ${JSON.stringify(error.response || '')}`.toLowerCase();
	return (
		text.includes('response_format') ||
		text.includes('json_object') ||
		text.includes('json mode') ||
		text.includes('unsupported') ||
		text.includes('invalid parameter')
	);
}

function shouldTryNextEndpoint(error, endpoint, endpoints) {
	return [204, 404].includes(error?.status) && endpoints.indexOf(endpoint) < endpoints.length - 1;
}

function isRetryable(error) {
	if (!error.status) return true;
	return error.status === 429 || error.status >= 500;
}

function sleep(ms, signal) {
	return waitForSignal(new Promise((resolve) => {
		const timer = setTimeout(resolve, ms);
		timer.unref?.();
	}), signal);
}

function waitForSignal(promise, signal) {
	if (!signal) return promise;
	return new Promise((resolve, reject) => {
		const abort = () => {
			cleanup();
			reject(signal.reason instanceof Error ? signal.reason : new Error('请求已取消'));
		};
		const cleanup = () => signal.removeEventListener('abort', abort);
		if (signal.aborted) {
			promise.catch(() => {});
			abort();
			return;
		}
		signal.addEventListener('abort', abort, { once: true });
		promise.then((value) => { cleanup(); resolve(value); }, (error) => { cleanup(); reject(error); });
	});
}

function compareAnswers(type, left, right) {
	const leftItems = splitAnswerForCompare(left);
	const rightItems = splitAnswerForCompare(right);
	if (!leftItems.length || !rightItems.length) return false;
	if (type === 'multiple') {
		return sortUnique(leftItems).join('|') === sortUnique(rightItems).join('|');
	}
	return leftItems.join('|') === rightItems.join('|');
}

function splitAnswerForCompare(answer) {
	return String(answer || '')
		.split(/\s*[;；,，、|]\s*/)
		.map((item) => item.trim().toLowerCase())
		.filter(Boolean);
}

function sortUnique(items) {
	return [...new Set(items)].sort();
}

module.exports = {
	askLLM,
	testLLMConnection,
	testVisionLLMConnection,
	reviewLLMAnswer,
	listModels,
	_imageCacheForTest: {
		clear: clearImageCache,
		get: getImageCache,
		set: setImageCache,
		stats: getImageCacheStats,
		runLimitedImageDownload
	}
};

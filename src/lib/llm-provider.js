const { buildPrompt, normalizeModelAnswer } = require('./answer-normalizer');

const VISION_TEST_IMAGE =
	'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAIAAAD8GO2jAAAAKklEQVR4nGO4o6ZGU8QwasGoBaMWjFowasGoBaMWjFowasGoBaMWDBULAIjyoD0k0I5JAAAAAElFTkSuQmCC';
const imageDataUrlCache = new Map();
const MAX_IMAGE_CACHE_ITEMS = 80;
const MAX_IMAGE_CACHE_BYTES = 64 * 1024 * 1024;
const MAX_CONCURRENT_IMAGE_DOWNLOADS = 2;
let imageDataUrlCacheBytes = 0;
let activeImageDownloads = 0;
const imageDownloadQueue = [];

async function askLLM(config, payload) {
	const route = resolveModelRoute(config, payload);

	try {
		return await requestLLMWithRoute(route, payload);
	} catch (error) {
		if (!shouldFallbackToVision(config, route, error)) {
			throw error;
		}

		const fallbackRoute = resolveVisionFallbackRoute(config, payload);
		try {
			const result = await requestLLMWithRoute(fallbackRoute, payload);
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

async function requestLLMWithRoute(route, payload) {
	validateConfig(route.config);

	const endpoints = createEndpointCandidates(route.config.baseURL, 'chat/completions');
	const maxRetries = Number(route.config.maxRetries || 0);
	const messageImageUrls = await prepareMessageImageUrls(route.imageUrls, route.modelMode);
	let lastError;

	for (let attempt = 0; attempt <= maxRetries; attempt++) {
		for (const endpoint of endpoints) {
			try {
				const content = await requestChatCompletion(endpoint, route.config, payload, {
					useJsonResponseFormat: route.config.useJsonResponseFormat !== false,
					modelMode: route.modelMode,
					imageUrls: messageImageUrls
				});
				return withRouteMeta(normalizeModelAnswer(content, payload), route);
			} catch (error) {
				lastError = error;

				if (shouldRetryWithoutJsonMode(error, route.config)) {
					const content = await requestChatCompletion(endpoint, route.config, payload, {
						useJsonResponseFormat: false,
						modelMode: route.modelMode,
						imageUrls: messageImageUrls
					});
					return withRouteMeta(normalizeModelAnswer(content, payload), route);
				}

				if (shouldTryNextEndpoint(error, endpoint, endpoints)) continue;
				if (!isRetryable(error) || attempt >= maxRetries) break;
			}
		}
		if (!isRetryable(lastError) || attempt >= maxRetries) break;
		await sleep(600 * (attempt + 1));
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

async function reviewLLMAnswer(config, payload, primaryResult) {
	const reviewConfig = {
		...config,
		temperature: 0,
		systemPrompt:
			`${config.systemPrompt || ''}\n\n` +
			'你正在进行答案复核。请独立重新解题，不要默认相信上一轮答案。仍然只返回严格 JSON。'
	};
	const reviewResult = await askLLM(reviewConfig, {
		...payload,
		question:
			`${payload.question}\n\n` +
			`上一轮标准化答案：${primaryResult.answer}\n` +
			'请重新判断正确答案；如果上一轮答案错误，请返回你认为正确的答案。'
	});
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
	if (!imageUrls.length || !config.autoVisionEnabled) {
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
	return [...new Set(imageUrls.map(String).filter(Boolean))].slice(0, limit);
}

async function prepareMessageImageUrls(imageUrls, modelMode) {
	if (!isVisionRouteMode(modelMode)) return [];
	const urls = imageUrls || [];
	return Promise.all(urls.map((url) => prepareMessageImageUrl(url)));
}

async function prepareMessageImageUrl(url) {
	const value = String(url || '').trim();
	if (!value || value.startsWith('data:image/')) return value;
	if (!/^https?:\/\//i.test(value)) return value;
	const cached = getImageCache(value);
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

		const contentType = normalizeImageContentType(response.headers.get('content-type'), url);
		const buffer = Buffer.from(await response.arrayBuffer());
		if (buffer.length === 0) {
			throw new Error('图片内容为空');
		}
		if (buffer.length > 8 * 1024 * 1024) {
			throw new Error(`图片过大：${Math.round(buffer.length / 1024 / 1024)}MB`);
		}
		return `data:${contentType};base64,${buffer.toString('base64')}`;
	} catch (error) {
		if (error.name === 'AbortError') {
			throw new Error(`本地客户端下载图片超时：${url}`);
		}
		throw new Error(`本地客户端下载图片失败：${formatErrorMessage(error)}（图片地址：${url}）`);
	} finally {
		clearTimeout(timer);
	}
}

function getImageCache(url) {
	const entry = imageDataUrlCache.get(url);
	if (!entry) return undefined;
	imageDataUrlCache.delete(url);
	imageDataUrlCache.set(url, entry);
	return entry.value;
}

function setImageCache(url, value, bytes = estimateImageCacheBytes(value)) {
	deleteImageCache(url);
	const entry = {
		value,
		bytes: Math.max(0, Number(bytes) || 0)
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

function normalizeImageContentType(contentType, url) {
	const type = String(contentType || '').split(';')[0].trim().toLowerCase();
	if (type.startsWith('image/')) return type;
	const matched = String(url || '')
		.toLowerCase()
		.match(/\.(png|jpe?g|gif|webp|bmp|svg)(?:[?#]|$)/);
	if (matched) {
		const ext = matched[1] === 'jpg' ? 'jpeg' : matched[1];
		return `image/${ext}`;
	}
	return 'image/png';
}

function isLikelyVisionModel(model) {
	const text = String(model || '').toLowerCase();
	return /gpt-4o|gpt-4\.1|gpt-5|vision|omni|[-_]vl\b|qwen.*vl|glm.*v|gemini|claude|doubao.*vision|kimi.*vision|deepseek.*vl/.test(
		text
	);
}

function buildMessages(config, payload, options) {
	const imageUrls = isVisionRouteMode(options.modelMode) ? options.imageUrls || [] : [];
	const promptPayload = imageUrls.length ? { ...payload, imageUrls } : payload;
	const prompt = buildPrompt(promptPayload);
	const userContent = imageUrls.length
		? [
				{ type: 'text', text: prompt },
				...imageUrls.map((url) => ({
					type: 'image_url',
					image_url: { url }
				}))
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

		const response = await fetch(endpoint, {
			method: 'POST',
			signal: controller.signal,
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

function sleep(ms) {
	return new Promise((resolve) => setTimeout(resolve, ms));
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

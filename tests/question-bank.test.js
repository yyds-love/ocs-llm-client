const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const sharp = require('sharp');
const { openDatabase } = require('../src/db/database');
const { ImportRepository } = require('../src/db/import-repository');
const { QuestionRepository } = require('../src/db/question-repository');
const { createApiServer } = require('../src/http/api-server');
const { testVisionLLMConnection } = require('../src/lib/llm-provider');
const { ImportProcessor, validateExtractedQuestion } = require('../src/services/import-processor');
const { ImportResultService } = require('../src/services/import-result-service');
const { analyzeQuestionImages } = require('../src/services/image-analysis-service');
const { createVerticalRegions, preprocessQuestionImage } = require('../src/services/image-preprocessor');
const { ModelSettingsStore } = require('../src/services/model-settings-store');
const { QuestionService } = require('../src/services/question-service');
const { detectImageFormat, saveUploadedImages } = require('../src/services/upload-service');
const { AppBundleStore } = require('../src/services/app-bundle-store');
const crypto = require('node:crypto');

test('question repository deduplicates and fuzzy-searches Chinese questions', () => {
	const context = createContext();
	try {
		const first = context.questions.upsert({
			question: '出口信用证被核查属实后，出口商应该如何处理？',
			type: 'single',
			options: ['立即发货', '按合同处理', '停止交易'],
			answer: '按合同处理',
			source: 'test'
		});
		const second = context.questions.upsert({
			question: '【单选题】 出口信用证被核查属实后，出口商应该如何处理？',
			type: 'single',
			options: ['立即发货', '按合同处理', '停止交易'],
			source: 'import'
		});

		assert.equal(first.id, second.id);
		assert.equal(second.answer, '按合同处理');
		assert.equal(context.questions.count(), 1);
		const [match] = context.questions.search('出口信用证核查属实出口商如何处理', { limit: 5 });
		assert.equal(match.id, first.id);
		assert.ok(match.score > 0.7);
	} finally {
		context.close();
	}
});

test('local API stores, searches, and answers from SQLite before calling AI', async () => {
	const context = createContext();
	const server = createApiServer(context);
	await listen(server);
	const baseURL = `http://127.0.0.1:${server.address().port}`;

	try {
		const created = await requestJson(`${baseURL}/api/questions`, {
			method: 'POST',
			body: {
				question: '信用证是一种银行信用。',
				type: 'judgement',
				answer: '正确'
			}
		});
		assert.equal(created.status, 201);

		const search = await requestJson(`${baseURL}/api/questions/search?q=${encodeURIComponent('信用证是银行信用')}`);
		assert.equal(search.status, 200);
		assert.equal(search.data.items[0].answer, '正确');

		const list = await requestJson(`${baseURL}/api/questions?limit=20&offset=0`);
		assert.equal(list.status, 200);
		assert.equal(list.data.total, 1);
		assert.equal(list.data.items[0].question, '信用证是一种银行信用。');

		const answer = await requestJson(`${baseURL}/api/answer`, {
			method: 'POST',
			body: { question: '信用证是一种银行信用。', type: 'judgement' }
		});
		assert.equal(answer.status, 200);
		assert.equal(answer.data.source, 'database');
		assert.equal(answer.data.matched.answer, '正确');

		const removed = await requestJson(baseURL + '/api/questions/' + created.data.id, { method: 'DELETE' });
		assert.equal(removed.status, 200);
		assert.equal(removed.data.deleted, true);
		assert.equal(context.questions.count(), 0);

		await requestJson(`${baseURL}/api/questions`, { method: 'POST', body: { question: '待清空题目一', type: 'judgement', answer: '正确' } });
		await requestJson(`${baseURL}/api/questions`, { method: 'POST', body: { question: '待清空题目二', type: 'judgement', answer: '错误' } });
		const cleared = await requestJson(`${baseURL}/api/questions`, { method: 'DELETE' });
		assert.equal(cleared.status, 200);
		assert.equal(cleared.data.deleted, 2);
		assert.equal(cleared.data.count, 0);
		assert.equal(context.questions.count(), 0);
	} finally {
		await closeServer(server);
		context.close();
	}
});

test('automatic answer reuse rejects opposite wording and reordered options', async () => {
	const context = createContext();
	try {
		context.questions.upsert({
			question: '下列哪项不属于出口信用证的特点？',
			type: 'single',
			options: ['银行信用', '商业信用'],
			answer: '商业信用'
		});

		await assert.rejects(
			context.questionService.answer({
				question: '下列哪项属于出口信用证的特点？',
				type: 'single',
				options: ['银行信用', '商业信用']
			}),
			(error) => error.status === 503
		);

		await assert.rejects(
			context.questionService.answer({
				question: '下列哪项不属于出口信用证的特点？',
				type: 'single',
				options: ['商业信用', '银行信用']
			}),
			(error) => error.status === 503
		);
	} finally {
		context.close();
	}
});

test('vision answers are normalized and low-confidence answers require review', () => {
	const config = {
		accuracyGuardEnabled: true,
		blockLowConfidence: true,
		minConfidence: 0.75,
		validateReaderAnswerCount: true,
		validateCompletionAnswerCount: true,
		reviewEnabled: false
	};
	const accepted = validateExtractedQuestion(
		{ question: '我国的首都是？', type: 'single', options: ['上海', '北京'], answer: 'B', confidence: 0.95 },
		config
	);
	assert.equal(accepted.answer, '北京');
	assert.equal(accepted.validation.allowed, true);

	const rejected = validateExtractedQuestion(
		{ question: '我国的首都是？', type: 'single', options: ['上海', '北京'], answer: 'B', confidence: 0.3 },
		config
	);
	assert.equal(rejected.answer, '');
	assert.equal(rejected.proposedAnswer, '北京');
	assert.equal(rejected.validation.allowed, false);

	const shiftedRow = validateExtractedQuestion(
		{ question: '断卡行动指的是哪两张卡？', type: 'single', options: ['借记卡和信用卡', '银行卡和社保卡', '电话卡和公交卡', '银行卡和电话卡'], answer: 'BC', confidence: 0.8 },
		config
	);
	assert.equal(shiftedRow.answer, '');
	assert.equal(shiftedRow.proposedAnswer, 'BC');
	assert.match(shiftedRow.validation.issues[0], /相邻行答案/);
});

test('vision extraction prioritizes explicit answer columns without guessing', async (context) => {
	let requestBody;
	const request = async (url, options) => {
		requestBody = JSON.parse(options.body);
		return new Response(
			JSON.stringify({
				choices: [
					{
						message: {
							content: JSON.stringify({
								questions: [
									{
										question: '为了治理电信网络诈骗，国家出台哪部法律？',
										type: 'single',
										options: ['反洗钱法', '反电信网络诈骗法'],
										answer: 'B',
										confidence: 0.98
									}
								]
							})
						}
					}
				]
			}),
			{ status: 200, headers: { 'Content-Type': 'application/json' } }
		);
	};

	const result = await analyzeQuestionImages(
		[{ originalName: 'table.jpg', mimeType: 'image/jpeg', bytes: Buffer.from('table-image') }],
		{ visionBaseURL: 'https://api.example.com/v1', visionApiKey: 'test-key', visionModel: 'vision-test', timeoutMs: 5000 },
		{ request }
	);
	const instructions = requestBody.messages[1].content[0].text;
	assert.match(instructions, /正确答案.*原样抄录/);
	assert.match(instructions, /禁止自行解题/);
	assert.match(instructions, /sourceRow/);
	assert.match(instructions, /禁止把上一行或下一行的答案/);
	assert.equal(result[0].answer, 'B');
	assert.equal(result[0].question, '为了治理电信网络诈骗，国家出台哪部法律？');
});

test('vision extraction retries a timed-out request before failing the import', async (context) => {
	let requestCount = 0;
	const retries = [];
	const request = async () => {
		requestCount += 1;
		if (requestCount === 1) {
			const error = new Error('The operation was aborted due to timeout');
			error.name = 'TimeoutError';
			throw error;
		}
		return new Response(
			JSON.stringify({
				choices: [{ message: { content: JSON.stringify({ questions: [{ question: '重试成功？', type: 'judgement', answer: '正确' }] }) } }]
			}),
			{ status: 200, headers: { 'Content-Type': 'application/json' } }
		);
	};

	const result = await analyzeQuestionImages(
		[{ originalName: 'retry.png', mimeType: 'image/png', bytes: Buffer.from('retry-image') }],
		{
			visionBaseURL: 'https://api.example.com/v1',
			visionApiKey: 'test-key',
			visionModel: 'vision-test',
			visionTimeoutMs: 15000,
			visionMaxRetries: 1,
			visionRetryBaseMs: 0
		},
		{ request, onRetry: (retry) => retries.push(retry) }
	);

	assert.equal(requestCount, 2);
	assert.equal(retries.length, 1);
	assert.equal(retries[0].attempt, 1);
	assert.match(retries[0].error.message, /15 秒内未响应/);
	assert.equal(result[0].question, '重试成功？');
});

test('background vision requests have no default timeout and reuse one idempotency key', async (context) => {
	const requests = [];
	const request = async (url, options) => {
		requests.push({
			signal: options.signal,
			connectTimeoutMs: options.connectTimeoutMs,
			idempotencyKey: new Headers(options.headers).get('Idempotency-Key')
		});
		if (requests.length === 1) {
			return new Response('relay unavailable', { status: 503, headers: { 'Retry-After': '0' } });
		}
		return new Response(
			JSON.stringify({
				choices: [{ message: { content: JSON.stringify({ questions: [{ question: '长思考完成？', type: 'judgement', answer: '正确' }] }) } }]
			}),
			{ status: 200, headers: { 'Content-Type': 'application/json' } }
		);
	};

	const result = await analyzeQuestionImages(
		[{ originalName: 'reasoning.png', mimeType: 'image/png', bytes: Buffer.from('reasoning-image') }],
		{
			visionBaseURL: 'https://api.example.com/v1',
			visionApiKey: 'test-key',
			visionModel: 'reasoning-model',
			visionMaxRetries: 1,
			visionRetryBaseMs: 0
		},
		{ request, requestId: 'stable-region-request' }
	);

	assert.equal(requests.length, 2);
	assert.ok(requests.every((request) => request.signal === undefined));
	assert.ok(requests.every((request) => request.connectTimeoutMs === 15000));
	assert.ok(requests.every((request) => request.idempotencyKey === 'stable-region-request'));
	assert.equal(result[0].question, '长思考完成？');
});

test('vision transport refuses cross-origin redirects before forwarding the API key', async () => {
	let targetRequests = 0;
	const target = http.createServer((request, response) => {
		targetRequests += 1;
		response.writeHead(200, { 'Content-Type': 'application/json' });
		response.end('{}');
	});
	await listen(target);
	const redirect = http.createServer((request, response) => {
		response.writeHead(307, { Location: `http://127.0.0.1:${target.address().port}/v1/chat/completions` });
		response.end();
	});
	await listen(redirect);
	try {
		await assert.rejects(
			analyzeQuestionImages(
				[{ originalName: 'redirect.png', mimeType: 'image/png', bytes: Buffer.from('redirect-image') }],
				{
					visionBaseURL: `http://127.0.0.1:${redirect.address().port}/v1`,
					visionApiKey: 'must-not-leak',
					visionModel: 'vision-model',
					visionMaxRetries: 0
				}
			),
			(error) => error.code === 'CROSS_ORIGIN_REDIRECT'
		);
		assert.equal(targetRequests, 0);
	} finally {
		await closeServer(redirect);
		await closeServer(target);
	}
});

test('reasoning vision models omit temperature and retry without unsupported JSON mode', async () => {
	const bodies = [];
	const requestIds = [];
	const request = async (url, options) => {
		bodies.push(JSON.parse(options.body));
		requestIds.push(new Headers(options.headers).get('Idempotency-Key'));
		if (bodies.length === 1) {
			return new Response('{"error":{"message":"Unsupported Parameter"}}', { status: 400 });
		}
		return new Response(
			JSON.stringify({ choices: [{ message: { content: JSON.stringify({ questions: [{ question: '推理模型兼容？', type: 'judgement', answer: '正确' }] }) } }] }),
			{ status: 200, headers: { 'Content-Type': 'application/json' } }
		);
	};
	const result = await analyzeQuestionImages(
		[{ originalName: 'reasoning.png', mimeType: 'image/png', bytes: Buffer.from('reasoning') }],
		{
			visionBaseURL: 'https://api.example.com/v1',
			visionApiKey: 'test-key',
			visionModel: 'o3',
			visionMaxRetries: 0
		},
		{ request, requestId: 'reasoning-region' }
	);
	assert.equal(bodies.length, 2);
	assert.equal(Object.hasOwn(bodies[0], 'temperature'), false);
	assert.deepEqual(bodies[0].response_format, { type: 'json_object' });
	assert.equal(Object.hasOwn(bodies[1], 'response_format'), false);
	assert.deepEqual(requestIds, ['reasoning-region', 'reasoning-region-compat']);
	assert.equal(result[0].question, '推理模型兼容？');
});

test('HTTP 200 HTML relay failures are retried as transport errors', async () => {
	let requests = 0;
	const result = await analyzeQuestionImages(
		[{ originalName: 'gateway.png', mimeType: 'image/png', bytes: Buffer.from('gateway') }],
		{
			visionBaseURL: 'https://api.example.com/v1',
			visionApiKey: 'test-key',
			visionModel: 'vision-model',
			visionMaxRetries: 1,
			visionRetryBaseMs: 0
		},
		{
			request: async () => {
				requests += 1;
				if (requests === 1) return new Response('<html>gateway error</html>', { status: 200, headers: { 'Content-Type': 'text/html' } });
				return new Response(
					JSON.stringify({ choices: [{ message: { content: JSON.stringify({ questions: [{ question: '网关恢复？', type: 'judgement', answer: '正确' }] }) } }] }),
					{ status: 200, headers: { 'Content-Type': 'application/json' } }
				);
			}
		}
	);
	assert.equal(requests, 2);
	assert.equal(result[0].question, '网关恢复？');
});

test('native vision transport waits for a delayed non-stream response without a total timeout', async () => {
	const server = http.createServer((request, response) => {
		setTimeout(() => {
			response.writeHead(200, { 'Content-Type': 'application/json' });
			response.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ questions: [{ question: '延迟返回？', type: 'judgement', answer: '正确' }] }) } }] }));
		}, 40);
	});
	await listen(server);
	try {
		const result = await analyzeQuestionImages(
			[{ originalName: 'delayed.png', mimeType: 'image/png', bytes: Buffer.from('delayed-image') }],
			{
				visionBaseURL: `http://127.0.0.1:${server.address().port}/v1`,
				visionApiKey: 'test-key',
				visionModel: 'reasoning-model',
				visionTimeoutMs: 0,
				visionMaxRetries: 0
			}
		);
		assert.equal(result[0].question, '延迟返回？');
	} finally {
		await closeServer(server);
	}
});

test('vision model retries transient HTML gateway errors using the real status', async (context) => {
	let requestCount = 0;
	context.mock.method(global, 'fetch', async () => {
		requestCount += 1;
		if (requestCount === 1) {
			return new Response('<html><title>Service Unavailable</title></html>', {
				status: 503,
				headers: { 'Content-Type': 'text/html' }
			});
		}

		return new Response(
			JSON.stringify({
				choices: [
					{
						message: {
							content: JSON.stringify({ answer: 'C', confidence: 0.96, explanation: '测试图片为绿色。' })
						}
					}
				]
			}),
			{ status: 200, headers: { 'Content-Type': 'application/json' } }
		);
	});

	const result = await testVisionLLMConnection({
		baseURL: 'https://api.example.com/v1',
		apiKey: 'test-key',
		model: 'text-test',
		visionModel: 'gpt-4o',
		timeoutMs: 5000,
		maxRetries: 1
	});

	assert.equal(requestCount, 2);
	assert.equal(result.answer, '绿色');
});

test('small and tall question images are enlarged, enhanced, and split with overlap', async () => {
	const source = await sharp({
		create: { width: 800, height: 1200, channels: 3, background: '#ffffff' }
	})
		.png()
		.toBuffer();
	const regions = await preprocessQuestionImage({ originalName: 'tall.png', mimeType: 'image/png', bytes: source });
	assert.equal(regions.length, 2);
	const firstMetadata = await sharp(regions[0].bytes).metadata();
	assert.equal(firstMetadata.width, 2000);
	assert.equal(firstMetadata.height, 1800);
	assert.ok(regions[1].region.top < regions[0].region.top + regions[0].region.height);
});

test('uploads detect real image content and preprocess TIFF and AVIF files', async () => {
	const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'question-bank-formats-'));
	try {
		const source = {
			create: { width: 32, height: 24, channels: 3, background: '#ffffff' }
		};
		const [tiff, avif, png] = await Promise.all([
			sharp(source).tiff().toBuffer(),
			sharp(source).avif().toBuffer(),
			sharp(source).png().toBuffer()
		]);
		assert.equal(detectImageFormat(tiff), 'tiff');
		assert.equal(detectImageFormat(avif), 'avif');

		const saved = saveUploadedImages([
			{ name: 'scan.TIF', mimeType: '', bytes: tiff },
			{ name: 'phone-photo.bin', mimeType: 'application/octet-stream', bytes: avif },
			{ name: 'wrong-extension.jpg', mimeType: 'image/jpeg', bytes: png }
		], {
			importId: 'supported-formats',
			uploadDir: dataDir,
			maxImages: 10
		});

		assert.deepEqual(saved.map((image) => image.mimeType), ['image/tiff', 'image/avif', 'image/png']);
		assert.deepEqual(saved.map((image) => path.extname(image.storedPath)), ['.tiff', '.avif', '.png']);
		for (const image of saved.slice(0, 2)) {
			const [region] = await preprocessQuestionImage(image);
			assert.equal(region.mimeType, 'image/png');
			assert.equal((await sharp(region.bytes).metadata()).width, 2000);
		}

		assert.throws(() => saveUploadedImages([
			{ name: 'damaged.tiff', mimeType: 'image/tiff', bytes: Buffer.from('not-a-tiff') }
		], {
			importId: 'damaged-format',
			uploadDir: dataDir,
			maxImages: 10
		}), /无法识别或已损坏/);
		assert.throws(() => saveUploadedImages([
			{ name: 'legacy.bmp', mimeType: 'image/bmp', bytes: Buffer.from('BMnot-a-real-bitmap') }
		], {
			importId: 'unsupported-decoder',
			uploadDir: dataDir,
			maxImages: 10
		}), /解码器不支持 BMP/);
	} finally {
		fs.rmSync(dataDir, { recursive: true, force: true });
	}
});

test('extremely tall images fail explicitly instead of silently dropping bottom regions', () => {
	assert.throws(
		() => createVerticalRegions(30000, { tileHeight: 1800, tileOverlap: 180, maxTiles: 12 }),
		/请先拆分图片/
	);
	const regions = createVerticalRegions(30000, { tileHeight: 1800, tileOverlap: 180, maxTiles: 48 });
	const last = regions.at(-1);
	assert.equal(last.top + last.height, 30000);
});

test('pending imports resume and empty extraction requires manual review', async () => {
	const context = createContext();
	try {
		const imagePath = path.join(context.dataDir, 'empty.png');
		fs.writeFileSync(imagePath, Buffer.from('placeholder'));
		const job = context.imports.create([
			{
				id: '00000000-0000-4000-8000-000000000001',
				originalName: 'empty.png',
				storedPath: imagePath,
				mimeType: 'image/png',
				sizeBytes: fs.statSync(imagePath).size
			}
		]);
		const processor = new ImportProcessor({
			imports: context.imports,
			questions: context.questions,
			modelConfig: { baseURL: 'https://example.com/v1', apiKey: 'test', model: 'vision-test' },
			analyzeImages: async () => [],
			preprocessImage: async (image) => [image]
		});

		assert.deepEqual(processor.resumePending(), [job.id]);
		const completed = await waitForRepositoryImport(context.imports, job.id, 'needs_review');
		assert.equal(completed.questionCount, 0);
		assert.match(completed.error, /没有识别出/);
	} finally {
		context.close();
	}
});

test('import progress is persisted after every recognition region', async () => {
	const context = createContext();
	try {
		const images = ['first.png', 'second.png'].map((originalName, index) => {
			const storedPath = path.join(context.dataDir, originalName);
			fs.writeFileSync(storedPath, Buffer.from(`image-${index}`));
			return {
				id: `00000000-0000-4000-8000-00000000000${index + 1}`,
				originalName,
				storedPath,
				mimeType: 'image/png',
				sizeBytes: fs.statSync(storedPath).size
			};
		});
		const job = context.imports.create(images);
		const observed = [];
		let batch = 0;
		const processor = new ImportProcessor({
			imports: context.imports,
			questions: context.questions,
			modelConfig: {
				baseURL: 'https://example.com/v1',
				apiKey: 'test',
				model: 'vision-test',
				visionMaxImages: 1,
				visionTimeoutMs: 60000,
				blockLowConfidence: false,
				accuracyGuardEnabled: true
			},
			preprocessImage: async (image) => [{ ...image, sourceImageId: image.id }],
			analyzeImages: async (_images, settings) => {
				assert.equal(settings.visionTimeoutMs, 0);
				observed.push(context.imports.getById(job.id).progress);
				batch += 1;
				return [{ question: `第 ${batch} 题`, type: 'judgement', answer: '正确', confidence: 0.99 }];
			}
		});

		const completed = await processor.process(job.id);
		assert.deepEqual(observed.map((progress) => [progress.stage, progress.completed, progress.total]), [
			['recognizing', 0, 2],
			['recognizing', 1, 2]
		]);
		assert.equal(completed.status, 'completed');
		assert.deepEqual(completed.progress, {
			stage: 'completed',
			completed: 1,
			total: 1,
			percent: 100,
			message: '识别 2 道：入库 2，重复跳过 0'
		});
		assert.ok(completed.images.every((image) => image.status === 'completed'));
	} finally {
		context.close();
	}
});

test('import preprocessing yields and releases one region before creating the next', async () => {
	const context = createContext();
	try {
		const storedPath = path.join(context.dataDir, 'lazy.png');
		fs.writeFileSync(storedPath, Buffer.from('lazy'));
		const job = context.imports.create([
			{
				id: '40000000-0000-4000-8000-000000000001',
				originalName: 'lazy.png',
				storedPath,
				mimeType: 'image/png',
				sizeBytes: fs.statSync(storedPath).size
			}
		]);
		const events = [];
		const plans = [0, 1].map((index) => ({
			originalName: `lazy-${index}.png`,
			mimeType: 'image/png',
			sourceImageId: job.images[0].id,
			region: { index, count: 2, top: index * 100, height: 120, width: 200, sourceWidth: 200, sourceHeight: 220 }
		}));
		const completed = await new ImportProcessor({
			imports: context.imports,
			questions: context.questions,
			modelConfig: { baseURL: 'https://example.com/v1', apiKey: 'test', model: 'vision-test', blockLowConfidence: false },
			planImage: async () => plans,
			iterateImageRegions: async function* () {
				for (const plan of plans) {
					events.push(`yield-${plan.region.index}`);
					yield { ...plan, bytes: Buffer.from(String(plan.region.index)) };
				}
			},
			analyzeImages: async ([image]) => {
				events.push(`analyze-${image.region.index}`);
				return [{ question: `区域 ${image.region.index}`, type: 'judgement', answer: '正确', confidence: 0.99 }];
			}
		}).process(job.id);
		assert.deepEqual(events, ['yield-0', 'analyze-0', 'yield-1', 'analyze-1']);
		assert.equal(completed.questionCount, 2);
	} finally {
		context.close();
	}
});

test('missing generated regions fail safely instead of completing a partial import', async () => {
	const context = createContext();
	try {
		const storedPath = path.join(context.dataDir, 'partial.png');
		fs.writeFileSync(storedPath, Buffer.from('partial'));
		const job = context.imports.create([
			{
				id: '50000000-0000-4000-8000-000000000001',
				originalName: 'partial.png',
				storedPath,
				mimeType: 'image/png',
				sizeBytes: fs.statSync(storedPath).size
			}
		]);
		const plans = [0, 1].map((index) => ({
			originalName: `partial-${index}.png`,
			mimeType: 'image/png',
			sourceImageId: job.images[0].id,
			region: { index, count: 2, top: index * 100, height: 120, width: 200, sourceWidth: 200, sourceHeight: 220 }
		}));
		const processor = new ImportProcessor({
			imports: context.imports,
			questions: context.questions,
			modelConfig: { baseURL: 'https://example.com/v1', apiKey: 'test', model: 'vision-test', blockLowConfidence: false },
			planImage: async () => plans,
			iterateImageRegions: async function* () { yield { ...plans[0], bytes: Buffer.from('only-first') }; },
			analyzeImages: async () => [{ question: '只处理了第一块', type: 'judgement', answer: '正确', confidence: 0.99 }]
		});
		await assert.rejects(processor.process(job.id), /处理不完整/);
		const failed = context.imports.getById(job.id);
		assert.equal(failed.status, 'failed');
		assert.equal(failed.questionCount, 1);
		assert.deepEqual(context.imports.listRegions(job.id).map((region) => region.status), ['completed', 'failed']);
	} finally {
		context.close();
	}
});

test('an empty region requires review even when other regions contain questions', async () => {
	const context = createContext();
	try {
		const storedPath = path.join(context.dataDir, 'empty-region.png');
		fs.writeFileSync(storedPath, Buffer.from('empty-region'));
		const job = context.imports.create([
			{
				id: '60000000-0000-4000-8000-000000000001',
				originalName: 'empty-region.png',
				storedPath,
				mimeType: 'image/png',
				sizeBytes: fs.statSync(storedPath).size
			}
		]);
		let regionIndex = 0;
		const completed = await new ImportProcessor({
			imports: context.imports,
			questions: context.questions,
			modelConfig: { baseURL: 'https://example.com/v1', apiKey: 'test', model: 'vision-test', blockLowConfidence: false },
			preprocessImage: async (image) => [0, 1].map((index) => ({
				...image,
				sourceImageId: image.id,
				region: { index, count: 2 }
			})),
			analyzeImages: async () => {
				regionIndex += 1;
				return regionIndex === 1 ? [{ question: '第一块有题', type: 'judgement', answer: '正确', confidence: 0.99 }] : [];
			}
		}).process(job.id);
		assert.equal(completed.status, 'needs_review');
		assert.equal(completed.questionCount, 1);
		assert.match(completed.error, /1 个图片区域未识别出题目/);
	} finally {
		context.close();
	}
});

test('failed imports resume only unfinished regions and keep saved questions', async () => {
	const context = createContext();
	try {
		const images = ['saved.png', 'disconnected.png'].map((originalName, index) => {
			const storedPath = path.join(context.dataDir, originalName);
			fs.writeFileSync(storedPath, Buffer.from(`checkpoint-${index}`));
			return {
				id: `10000000-0000-4000-8000-00000000000${index + 1}`,
				originalName,
				storedPath,
				mimeType: 'image/png',
				sizeBytes: fs.statSync(storedPath).size
			};
		});
		const job = context.imports.create(images);
		const firstRunCalls = [];
		const common = {
			imports: context.imports,
			questions: context.questions,
			modelConfig: {
				baseURL: 'https://example.com/v1',
				apiKey: 'test',
				model: 'vision-test',
				blockLowConfidence: false,
				accuracyGuardEnabled: true
			},
			preprocessImage: async (image) => [{ ...image, sourceImageId: image.id }]
		};
		const firstProcessor = new ImportProcessor({
			...common,
			analyzeImages: async ([image]) => {
				firstRunCalls.push(image.originalName);
				if (image.originalName === 'disconnected.png') throw new TypeError('relay disconnected');
				return [{ question: image.originalName, type: 'judgement', answer: '正确', confidence: 0.99 }];
			}
		});

		await assert.rejects(firstProcessor.process(job.id), /relay disconnected/);
		const failed = context.imports.getById(job.id);
		assert.deepEqual(firstRunCalls, ['saved.png', 'disconnected.png']);
		assert.equal(failed.status, 'failed');
		assert.equal(failed.questionCount, 1);
		assert.deepEqual(context.imports.listRegions(job.id).map((region) => region.status), ['completed', 'failed']);

		const resumeCalls = [];
		const resumeProcessor = new ImportProcessor({
			...common,
			analyzeImages: async ([image]) => {
				resumeCalls.push(image.originalName);
				return [{ question: image.originalName, type: 'judgement', answer: '正确', confidence: 0.99 }];
			}
		});
		const completed = await resumeProcessor.process(job.id);
		assert.deepEqual(resumeCalls, ['disconnected.png']);
		assert.equal(completed.status, 'completed');
		assert.equal(completed.questionCount, 2);
		assert.equal(completed.progress.percent, 100);
	} finally {
		context.close();
	}
});

test('deduplicated questions keep stable associations with every import', async () => {
	const context = createContext();
	try {
		const jobs = [];
		for (let index = 0; index < 2; index += 1) {
			const storedPath = path.join(context.dataDir, `shared-${index}.png`);
			fs.writeFileSync(storedPath, Buffer.from(`shared-${index}`));
			const job = context.imports.create([
				{
					id: `30000000-0000-4000-8000-00000000000${index + 1}`,
					originalName: `shared-${index}.png`,
					storedPath,
					mimeType: 'image/png',
					sizeBytes: fs.statSync(storedPath).size
				}
			]);
			jobs.push(job);
			await new ImportProcessor({
				imports: context.imports,
				questions: context.questions,
				modelConfig: { baseURL: 'https://example.com/v1', apiKey: 'test', model: 'vision-test', blockLowConfidence: false },
				preprocessImage: async (image) => [{ ...image, sourceImageId: image.id }],
				analyzeImages: async () => [{ question: '两个导入中的同一道题', type: 'judgement', answer: '正确', confidence: 0.99 }]
			}).process(job.id);
		}
		assert.equal(context.questions.count(), 1);
		assert.equal(context.questions.countByImport(jobs[0].id), 1);
		assert.equal(context.questions.countByImport(jobs[1].id), 1);
		assert.equal(context.imports.getById(jobs[0].id).questionCount, 1);
		assert.equal(context.imports.getById(jobs[1].id).questionCount, 1);
	} finally {
		context.close();
	}
});

test('import results separate pending review, duplicate, and saved questions before confirmation', async () => {
	const context = createContext();
	const existing = context.questions.upsert({
		question: '数据库已经存在的判断题',
		type: 'judgement',
		answer: '正确',
		source: 'manual'
	});
	const storedPath = path.join(context.dataDir, 'classified.png');
	fs.writeFileSync(storedPath, Buffer.from('classified'));
	const job = context.imports.create([
		{
			id: '70000000-0000-4000-8000-000000000001',
			originalName: 'classified.png',
			storedPath,
			mimeType: 'image/png',
			sizeBytes: fs.statSync(storedPath).size
		}
	]);
	try {
		const completed = await new ImportProcessor({
			imports: context.imports,
			questions: context.questions,
			modelConfig: {
				baseURL: 'https://example.com/v1',
				apiKey: 'test',
				model: 'vision-test',
				accuracyGuardEnabled: true,
				blockLowConfidence: true,
				minConfidence: 0.75
			},
			preprocessImage: async (image) => [{ ...image, sourceImageId: image.id }],
			analyzeImages: async () => [
				{ question: '这道低置信度题需要确认', type: 'judgement', answer: '正确', confidence: 0.4 },
				{ question: '数据库已经存在的判断题', type: 'judgement', answer: '错误', confidence: 0.99 },
				{ question: '这是一道全新的题目', type: 'judgement', answer: '正确', confidence: 0.99 }
			]
		}).process(job.id);

		assert.equal(completed.status, 'needs_review');
		assert.equal(completed.questionCount, 3);
		assert.equal(context.questions.count(), 2);
		assert.equal(context.questions.getById(existing.id).answer, '正确');
		const before = context.importResults.get(job.id);
		assert.deepEqual(before.summary, {
			total: 3,
			saved: 1,
			confirmed: 0,
			duplicate: 0,
			pendingReview: 2,
			emptyRegions: 0
		});
		const conflict = before.items.find((item) => item.answerConflict);
		assert.equal(conflict.matchedQuestion.answer, '正确');

		const server = createApiServer(context);
		await listen(server);
		try {
			const baseURL = `http://127.0.0.1:${server.address().port}`;
			const listed = await requestJson(`${baseURL}/api/imports/${job.id}/results`);
			assert.equal(listed.status, 200);
			const pending = listed.data.items.find((item) => item.question === '这道低置信度题需要确认');
			assert.equal(pending.proposedAnswer, '正确');
			const pendingMenu = await requestJson(`${baseURL}/api/reviews/pending?limit=10&offset=0`);
			assert.equal(pendingMenu.status, 200);
			assert.equal(pendingMenu.data.total, 2);
			assert.equal(pendingMenu.data.items[0].importId, job.id);
			const confirmed = await requestJson(`${baseURL}/api/imports/${job.id}/review`, {
				method: 'POST',
				body: { resultId: pending.id, question: { question: pending.question, answer: '正确' } }
			});
			assert.equal(confirmed.status, 200);
			assert.equal(confirmed.data.import.status, 'needs_review');
			assert.equal(confirmed.data.results.summary.pendingReview, 1);
			assert.equal(confirmed.data.results.summary.confirmed, 1);
			assert.equal(context.questions.count(), 3);
			assert.equal(context.questions.findExact({ question: pending.question, type: pending.type }).answer, '正确');
			const conflictResult = confirmed.data.results.items.find((item) => item.answerConflict);
			const conflictRejected = await requestJson(`${baseURL}/api/imports/${job.id}/review`, {
				method: 'POST',
				body: { resultId: conflictResult.id, question: { question: conflictResult.question, answer: '错误' } }
			});
			assert.equal(conflictRejected.status, 409);
			assert.equal(context.questions.getById(existing.id).answer, '正确');
			const conflictConfirmed = await requestJson(`${baseURL}/api/imports/${job.id}/review`, {
				method: 'POST',
				body: { resultId: conflictResult.id, question: { question: conflictResult.question, answer: '错误' }, conflictResolution: 'replace' }
			});
			assert.equal(conflictConfirmed.status, 200);
			assert.equal(context.questions.getById(existing.id).answer, '错误');
			assert.equal(conflictConfirmed.data.import.status, 'completed');
			const emptyPendingMenu = await requestJson(`${baseURL}/api/reviews/pending?limit=10&offset=0`);
			assert.equal(emptyPendingMenu.data.total, 0);
		} finally {
			await closeServer(server);
		}
	} finally {
		context.close();
	}
});

test('long-running imports can be canceled and later resumed from their checkpoint', async () => {
	const context = createContext();
	try {
		const storedPath = path.join(context.dataDir, 'thinking.png');
		fs.writeFileSync(storedPath, Buffer.from('thinking'));
		const job = context.imports.create([
			{
				id: '20000000-0000-4000-8000-000000000001',
				originalName: 'thinking.png',
				storedPath,
				mimeType: 'image/png',
				sizeBytes: fs.statSync(storedPath).size
			}
		]);
		let startedResolve;
		const started = new Promise((resolve) => { startedResolve = resolve; });
		const common = {
			imports: context.imports,
			questions: context.questions,
			modelConfig: { baseURL: 'https://example.com/v1', apiKey: 'test', model: 'vision-test', blockLowConfidence: false },
			preprocessImage: async (image) => [{ ...image, sourceImageId: image.id }]
		};
		const processor = new ImportProcessor({
			...common,
			analyzeImages: async (images, config, options) =>
				new Promise((resolve, reject) => {
					const abort = () => reject(options.signal.reason);
					options.signal.addEventListener('abort', abort, { once: true });
					startedResolve();
				})
		});

		const task = processor.process(job.id);
		await started;
		const canceled = processor.cancel(job.id);
		assert.equal(canceled.status, 'canceled');
		await assert.rejects(task, (error) => error.code === 'IMPORT_CANCELED');
		assert.equal(context.imports.listRegions(job.id)[0].status, 'canceled');

		const resumed = await new ImportProcessor({
			...common,
			analyzeImages: async () => [{ question: '恢复成功？', type: 'judgement', answer: '正确', confidence: 0.99 }]
		}).process(job.id);
		assert.equal(resumed.status, 'completed');
		assert.equal(resumed.questionCount, 1);
	} finally {
		context.close();
	}
});

test('API token protects mobile endpoints while health remains public', async () => {
	const context = createContext();
	context.config.apiToken = 'test-api-token';
	const server = createApiServer(context);
	await listen(server);
	const baseURL = `http://127.0.0.1:${server.address().port}`;
	try {
		const health = await requestJson(`${baseURL}/health`);
		assert.equal(health.status, 200);
		assert.equal(health.data.capabilities.visionTimeoutDisabled, true);
		assert.equal(health.data.capabilities.resumableRegions, true);
		assert.equal(health.data.capabilities.pendingReviewMenu, true);
		assert.equal(health.data.capabilities.questionBankClear, true);
		assert.equal((await requestJson(`${baseURL}/api/questions/search?q=test`)).status, 401);
		assert.equal(
			(await requestJson(`${baseURL}/api/questions/search?q=test`, { headers: { Authorization: 'Bearer test-api-token' } })).status,
			200
		);
	} finally {
		await closeServer(server);
		context.close();
	}
});

test('OTA update endpoints stay public, serve the bundle, and block path traversal', async () => {
	const context = createContext();
	context.config.apiToken = 'test-api-token';
	fs.mkdirSync(context.config.bundleDir, { recursive: true });
	const bundleBytes = Buffer.from('PK fake web bundle payload');
	const checksum = crypto.createHash('sha256').update(bundleBytes).digest('hex');
	fs.writeFileSync(path.join(context.config.bundleDir, 'web-9.9.9.zip'), bundleBytes);
	fs.writeFileSync(
		path.join(context.config.bundleDir, 'manifest.json'),
		JSON.stringify({ version: '9.9.9', notes: '测试更新包', file: 'web-9.9.9.zip', checksum, size: bundleBytes.length }),
		'utf8'
	);
	const server = createApiServer(context);
	await listen(server);
	const baseURL = `http://127.0.0.1:${server.address().port}`;
	try {
		// The update manifest must be reachable without the API token because the
		// bundle carries no secrets and integrity is enforced by the checksum.
		const latest = await requestJson(`${baseURL}/api/app/latest`);
		assert.equal(latest.status, 200);
		assert.equal(latest.data.version, '9.9.9');
		assert.equal(latest.data.checksum, checksum);
		assert.equal(latest.data.url, '/bundles/web-9.9.9.zip');

		const download = await fetch(`${baseURL}/bundles/web-9.9.9.zip`);
		assert.equal(download.status, 200);
		const downloaded = Buffer.from(await download.arrayBuffer());
		assert.equal(crypto.createHash('sha256').update(downloaded).digest('hex'), checksum);

		// Encoded traversal still ends in .zip so it reaches resolveBundleFile's guard.
		const traversal = await fetch(`${baseURL}/bundles/..%2F..%2Fsecret.zip`);
		assert.equal(traversal.status, 404);

		const missing = await fetch(`${baseURL}/bundles/web-0.0.0.zip`);
		assert.equal(missing.status, 404);
	} finally {
		await closeServer(server);
		context.close();
	}
});

test('legacy implicit five-minute vision timeout migrates to unlimited thinking time', () => {
	const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'question-bank-settings-test-'));
	try {
		fs.writeFileSync(
			path.join(dataDir, 'model-settings.json'),
			JSON.stringify({ visionTimeoutMs: 300000, visionMaxRetries: 2 }),
			'utf8'
		);
		const settings = new ModelSettingsStore({
			dataDir,
			defaults: {
				baseURL: 'https://api.example.com/v1',
				apiKey: '',
				model: 'test-model',
				visionTimeoutMs: 0,
				visionMaxRetries: 2,
				visionRetryBaseMs: 2000
			}
		}).load();
		assert.equal(settings.visionTimeoutMs, 0);
		assert.equal(settings.visionRetryBaseMs, 2000);
	} finally {
		fs.rmSync(dataDir, { recursive: true, force: true });
	}
});

test('model settings API encrypts provider keys and rejects insecure public endpoints', async () => {
	const context = createContext();
	const server = createApiServer(context);
	await listen(server);
	const baseURL = `http://127.0.0.1:${server.address().port}`;
	try {
		const saved = await requestJson(`${baseURL}/api/settings/model`, {
			method: 'POST',
			body: {
				baseURL: 'https://api.example.com/v1',
				apiKey: 'text-secret-key',
				model: 'text-model',
				visionBaseURL: 'https://vision.example.com/v1',
				visionApiKey: 'vision-secret-key',
				visionModel: 'vision-model'
			}
		});
		assert.equal(saved.status, 200);
		assert.equal(saved.data.apiKey, '********');
		assert.equal(saved.data.visionApiKey, '********');
		assert.equal(saved.data.visionTimeoutMs, 0);
		assert.equal(saved.data.visionRetryBaseMs, 2000);
		assert.equal(Object.hasOwn(saved.data, 'systemPrompt'), false);
		assert.equal(Object.hasOwn(saved.data, 'localAdminToken'), false);
		const storedText = fs.readFileSync(context.modelSettings.settingsPath, 'utf8');
		assert.equal(storedText.includes('text-secret-key'), false);
		assert.equal(storedText.includes('vision-secret-key'), false);
		assert.match(storedText, /enc:v1:/);

		const reloaded = new ModelSettingsStore({ dataDir: context.dataDir, defaults: context.modelConfig }).load();
		assert.equal(reloaded.apiKey, 'text-secret-key');
		assert.equal(reloaded.visionApiKey, 'vision-secret-key');

		const insecure = await requestJson(`${baseURL}/api/settings/model`, {
			method: 'POST',
			body: { baseURL: 'http://public.example.com/v1' }
		});
		assert.equal(insecure.status, 400);
	} finally {
		await closeServer(server);
		context.close();
	}
});

test('mobile workspace and local icons are served with a strict content policy', async () => {
	const context = createContext();
	context.staticDir = path.join(__dirname, '..', 'web');
	const server = createApiServer(context);
	await listen(server);
	const baseURL = `http://127.0.0.1:${server.address().port}`;
	try {
		const page = await fetch(`${baseURL}/`);
		assert.equal(page.status, 200);
		const html = await page.text();
		assert.match(html, /题库助手/);
		assert.match(html, /id="text-model-picker"/);
		assert.match(html, /id="vision-model-picker"/);
		assert.match(html, /image\/tiff/);
		assert.match(html, /image\/avif/);
		const contentPolicy = page.headers.get('content-security-policy');
		assert.match(contentPolicy, /default-src 'self'/);
		assert.match(contentPolicy, /connect-src 'self' http: https:/);
		const icon = await fetch(`${baseURL}/icons/search.svg`);
		assert.equal(icon.status, 200);
		const logo = await fetch(baseURL + '/icons/app-logo.png');
		assert.equal(logo.status, 200);
		assert.ok(String(logo.headers.get('content-type')).includes('image/png'));
		assert.match(icon.headers.get('content-type'), /image\/svg\+xml/);
	} finally {
		await closeServer(server);
		context.close();
	}
});

test('multi-image import persists files and waits for vision configuration', async () => {
	const context = createContext();
	const server = createApiServer(context);
	await listen(server);
	const baseURL = `http://127.0.0.1:${server.address().port}`;
	const image = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl2WQAAAABJRU5ErkJggg==';

	try {
		const invalid = await requestJson(`${baseURL}/api/imports`, {
			method: 'POST',
			body: {
				images: [{ name: 'fake.png', mimeType: 'image/png', dataBase64: Buffer.from('not-an-image').toString('base64') }]
			}
		});
		assert.equal(invalid.status, 415);

		const response = await requestJson(`${baseURL}/api/imports`, {
			method: 'POST',
			body: {
				images: [
					{ name: 'page-1.png', mimeType: 'image/png', dataBase64: image },
					{ name: 'page-2.png', mimeType: 'image/png', dataBase64: image }
				]
			}
		});
		assert.equal(response.status, 202);
		assert.equal(response.data.imageCount, 2);

		const job = await waitForImport(baseURL, response.data.id, 'waiting_configuration');
		assert.equal(job.imageCount, 2);
		assert.match(job.error, /视觉模型/);
		assert.ok(job.images.every((item) => !Object.hasOwn(item, 'storedPath')));
		assert.ok(context.imports.getById(job.id).images.every((item) => fs.existsSync(item.storedPath)));
	} finally {
		await closeServer(server);
		context.close();
	}
});

function createContext() {
	const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'question-bank-test-'));
	const database = openDatabase(path.join(dataDir, 'test.sqlite'));
	const questions = new QuestionRepository(database);
	const imports = new ImportRepository(database);
	const modelConfig = {
		baseURL: 'https://api.example.com/v1',
		apiKey: '',
		model: 'test-model',
		visionApiKey: '',
		visionModel: '',
		visionMaxImages: 4,
		accuracyGuardEnabled: true,
		blockLowConfidence: false,
		minConfidence: 0.75,
		reviewEnabled: false
	};
	const bundleDir = path.join(dataDir, 'bundles');
	const config = {
		allowedOrigins: [],
		maxRequestBytes: 1024 * 1024,
		maxImagesPerImport: 10,
		searchLimit: 10,
		uploadDir: path.join(dataDir, 'uploads'),
		bundleDir
	};
	const questionService = new QuestionService({ questions, modelConfig, searchAnswerThreshold: 0.8 });
	const importProcessor = new ImportProcessor({ imports, questions, modelConfig });
	const importResults = new ImportResultService({ imports, questions, questionService });
	const modelSettings = new ModelSettingsStore({ dataDir, defaults: modelConfig });
	const appBundles = new AppBundleStore({ bundleDir });
	Object.assign(modelConfig, modelSettings.load());

	return {
		dataDir,
		config,
		database,
		questions,
		imports,
		questionService,
		importProcessor,
		importResults,
		modelSettings,
		appBundles,
		modelConfig,
		close() {
			database.close();
			fs.rmSync(dataDir, { recursive: true, force: true });
		}
	};
}

function listen(server) {
	return new Promise((resolve, reject) => {
		server.once('error', reject);
		server.listen(0, '127.0.0.1', resolve);
	});
}

function closeServer(server) {
	return new Promise((resolve) => server.close(resolve));
}

async function requestJson(url, options = {}) {
	const response = await fetch(url, {
		...options,
		headers: options.body ? { 'Content-Type': 'application/json', ...(options.headers || {}) } : options.headers,
		body: options.body ? JSON.stringify(options.body) : undefined
	});
	return { status: response.status, data: await response.json() };
}

async function waitForImport(baseURL, id, status) {
	for (let attempt = 0; attempt < 40; attempt += 1) {
		const response = await requestJson(`${baseURL}/api/imports/${id}`);
		if (response.data.status === status) return response.data;
		await new Promise((resolve) => setTimeout(resolve, 25));
	}
	throw new Error(`import ${id} did not reach ${status}`);
}

async function waitForRepositoryImport(imports, id, status) {
	for (let attempt = 0; attempt < 40; attempt += 1) {
		const job = imports.getById(id);
		if (job.status === status) return job;
		await new Promise((resolve) => setTimeout(resolve, 25));
	}
	throw new Error(`import ${id} did not reach ${status}`);
}

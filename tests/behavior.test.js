const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

process.env.OCS_LLM_CLIENT_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ocs-llm-client-test-'));

const { normalizeModelAnswer } = require('../src/lib/answer-normalizer');
const { cachePath, configPath, flushCache, loadCache, loadConfig, saveCache, saveConfig, secretPath } = require('../src/lib/config-store');
const { createRuntime, requestHandler } = require('../src/lib/http-server');
const { _imageCacheForTest } = require('../src/lib/llm-provider');

async function main() {
	testLegacyPlaintextMigration();
	testEncryptedConfigStorage();
	testDeferredCacheWrite();
	testImageCacheLimits();
	testAnswerNormalizer();
	await testImageDownloadConcurrency();
	await testHttpGuard();
	console.log('behavior tests passed');
}

function testLegacyPlaintextMigration() {
	const legacyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ocs-llm-client-legacy-test-'));
	const script = `
		const assert = require('node:assert/strict');
		const fs = require('node:fs');
		const path = require('node:path');
		const dir = process.env.OCS_LLM_CLIENT_DATA_DIR;
		fs.mkdirSync(dir, { recursive: true });
		fs.writeFileSync(
			path.join(dir, 'config.json'),
			JSON.stringify({
				apiKey: 'legacy-key',
				visionApiKey: 'legacy-vision-key',
				localAdminToken: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef'
			}, null, 2),
			'utf8'
		);
		const { configPath, loadConfig } = require('./src/lib/config-store');
		const config = loadConfig();
		assert.equal(config.apiKey, 'legacy-key');
		assert.equal(config.visionApiKey, 'legacy-vision-key');
		const storedText = fs.readFileSync(configPath, 'utf8');
		const stored = JSON.parse(storedText);
		assert.equal(stored.apiKey, '');
		assert.equal(stored.visionApiKey, '');
		assert.match(stored.encryptedApiKey, /^enc:v1:/);
		assert.match(stored.encryptedVisionApiKey, /^enc:v1:/);
		assert.equal(storedText.includes('legacy-key'), false);
		assert.equal(storedText.includes('legacy-vision-key'), false);
	`;
	const result = spawnSync(process.execPath, ['-e', script], {
		cwd: path.join(__dirname, '..'),
		env: { ...process.env, OCS_LLM_CLIENT_DATA_DIR: legacyDir },
		encoding: 'utf8'
	});
	assert.equal(result.status, 0, result.stderr || result.stdout);
}

function testEncryptedConfigStorage() {
	const saved = saveConfig({
		apiKey: 'sk-test-secret',
		visionApiKey: 'vision-test-secret'
	});
	assert.equal(saved.apiKey, 'sk-test-secret');
	assert.equal(saved.visionApiKey, 'vision-test-secret');
	assert.equal(loadConfig().apiKey, 'sk-test-secret');

	const storedText = fs.readFileSync(configPath, 'utf8');
	const stored = JSON.parse(storedText);
	assert.equal(stored.apiKey, '');
	assert.equal(stored.visionApiKey, '');
	assert.match(stored.encryptedApiKey, /^enc:v1:/);
	assert.match(stored.encryptedVisionApiKey, /^enc:v1:/);
	assert.ok(fs.existsSync(secretPath));
	assert.equal(storedText.includes('sk-test-secret'), false);
	assert.equal(storedText.includes('vision-test-secret'), false);
}

function testDeferredCacheWrite() {
	if (fs.existsSync(cachePath)) fs.unlinkSync(cachePath);

	saveCache({
		questionA: {
			answer: 'A',
			updatedAt: new Date().toISOString()
		}
	});
	assert.equal(loadCache().questionA.answer, 'A');
	assert.equal(fs.existsSync(cachePath), false);

	assert.equal(flushCache(), true);
	assert.equal(JSON.parse(fs.readFileSync(cachePath, 'utf8')).questionA.answer, 'A');

	saveCache({
		questionB: {
			answer: 'B',
			updatedAt: new Date().toISOString()
		}
	});
	saveCache({}, { immediate: true });
	assert.deepEqual(JSON.parse(fs.readFileSync(cachePath, 'utf8')), {});
	assert.equal(flushCache(), false);
}

function testImageCacheLimits() {
	_imageCacheForTest.clear();
	const { maxItems, maxBytes } = _imageCacheForTest.stats();

	for (let index = 0; index < maxItems; index += 1) {
		_imageCacheForTest.set(`https://example.com/${index}.png`, `data:image/png;base64,${index}`);
	}
	assert.equal(_imageCacheForTest.stats().count, maxItems);
	assert.equal(_imageCacheForTest.get('https://example.com/0.png'), 'data:image/png;base64,0');

	_imageCacheForTest.set('https://example.com/new.png', 'data:image/png;base64,new');
	assert.equal(_imageCacheForTest.stats().count, maxItems);
	assert.equal(_imageCacheForTest.get('https://example.com/0.png'), 'data:image/png;base64,0');
	assert.equal(_imageCacheForTest.get('https://example.com/1.png'), undefined);

	_imageCacheForTest.clear();
	_imageCacheForTest.set('https://example.com/huge.png', 'data:image/png;base64,huge', maxBytes + 1);
	assert.equal(_imageCacheForTest.stats().count, 0);
	assert.equal(_imageCacheForTest.stats().bytes, 0);
}

async function testImageDownloadConcurrency() {
	let active = 0;
	let maxActive = 0;
	const maxConcurrentDownloads = _imageCacheForTest.stats().maxConcurrentDownloads;
	const taskCount = maxConcurrentDownloads + 3;
	const tasks = Array.from({ length: taskCount }, (_, index) =>
		_imageCacheForTest.runLimitedImageDownload(async () => {
			active += 1;
			maxActive = Math.max(maxActive, active);
			await sleep(15);
			active -= 1;
			return index;
		})
	);
	assert.deepEqual(
		await Promise.all(tasks),
		Array.from({ length: taskCount }, (_, index) => index)
	);
	assert.ok(maxActive <= maxConcurrentDownloads);
	assert.equal(_imageCacheForTest.stats().activeDownloads, 0);
}

function testAnswerNormalizer() {
	assert.deepEqual(
		normalizeModelAnswer({ answer: '你好，世界', confidence: 0.9 }, createPayload('completion', ['第1空'])),
		{
			answer: '你好，世界',
			confidence: 0.9,
			raw: { answer: '你好，世界', confidence: 0.9 }
		}
	);

	assert.equal(
		normalizeModelAnswer({ answer: '甲，乙', confidence: 0.9 }, createPayload('completion', ['第1空', '第2空'])).answer,
		'甲;乙'
	);

	assert.equal(normalizeModelAnswer({ answer: 'B' }, createPayload('single', ['中国', '美国', '英国'])).answer, '美国');
	assert.throws(
		() => normalizeModelAnswer({ answer: '中' }, createPayload('single', ['中国', '美国', '英国'])),
		/未命中任何选项/
	);
}

function sleep(ms) {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

async function testHttpGuard() {
	const runtime = createRuntime();
	const config = loadConfig();

	const denied = await dispatch(runtime, 'GET', '/config');
	assert.equal(denied.status, 401);

	const allowed = await dispatch(runtime, 'GET', '/config', {
		authorization: `Bearer ${config.localAdminToken}`
	});
	assert.equal(allowed.status, 200);
	assert.equal(JSON.parse(allowed.body).localAdminToken, '********');

	const externalCors = await dispatch(runtime, 'GET', '/health', {
		origin: 'https://example.com'
	});
	assert.equal(externalCors.headers['Access-Control-Allow-Origin'], undefined);

	const localCors = await dispatch(runtime, 'GET', '/health', {
		origin: 'http://127.0.0.1:32145'
	});
	assert.equal(localCors.headers['Access-Control-Allow-Origin'], 'http://127.0.0.1:32145');

	const blockedSearch = await dispatch(runtime, 'POST', '/search', {
		origin: 'https://example.com'
	});
	assert.equal(blockedSearch.status, 403);
}

function createPayload(type, options) {
	return {
		question: '测试题',
		type,
		options
	};
}

async function dispatch(runtime, method, url, headers = {}) {
	const req = new EventEmitter();
	req.method = method;
	req.url = url;
	req.headers = headers;

	const res = {
		status: 0,
		headers: {},
		body: '',
		writableEnded: false,
		writeHead(status, responseHeaders) {
			this.status = status;
			this.headers = responseHeaders;
		},
		end(body) {
			this.body = body;
			this.writableEnded = true;
		}
	};

	await requestHandler(runtime, req, res);
	return res;
}

main().catch((error) => {
	console.error(error);
	process.exitCode = 1;
});

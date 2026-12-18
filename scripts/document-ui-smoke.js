const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const AdmZip = require('adm-zip');
const sharp = require('sharp');
const { chromium } = require('playwright-core');

const repository = path.resolve(__dirname, '..');
const screenshotDirectory = process.env.UI_SCREENSHOT_DIR || path.join(repository, 'release', 'document-validation');
const WORD_NS = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const SHEET_NS = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const REL_NS = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const PACKAGE_REL_NS = 'http://schemas.openxmlformats.org/package/2006/relationships';
const CSV_QUESTION = 'CSV 原文题：这道题的原始答案是什么？';
const MISSING_QUESTION = 'CSV 缺失答案题：这里应填写什么答案？';

async function main() {
	const temporaryRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'document-ui-smoke-'));
	let server;
	let browser;
	let page;
	let serverLog = '';
	try {
		fs.mkdirSync(screenshotDirectory, { recursive: true });
		const fixtures = await createFixtures(temporaryRoot);
		const port = await availablePort();
		const baseURL = `http://127.0.0.1:${port}`;
		const serverEnvironment = isolatedEnvironment(temporaryRoot, port);
		server = spawn(process.execPath, [path.join(repository, 'src', 'server.js')], {
			cwd: temporaryRoot,
			env: serverEnvironment,
			windowsHide: true,
			stdio: ['ignore', 'pipe', 'pipe']
		});
		server.stdout.on('data', (chunk) => { serverLog = (serverLog + chunk).slice(-16000); });
		server.stderr.on('data', (chunk) => { serverLog = (serverLog + chunk).slice(-16000); });
		let spawnError;
		server.on('error', (error) => { spawnError = error; });
		await waitForServer(baseURL, server, () => spawnError);
		const settings = await readJson(`${baseURL}/api/settings/model`);
		assert.equal(settings.apiKey, '', 'isolated server must have no text model key');
		assert.equal(settings.visionApiKey, '', 'isolated server must have no vision model key');
		await runPageRegression(baseURL, serverEnvironment, temporaryRoot);

		browser = await chromium.launch({
			executablePath: process.env.BROWSER_PATH || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
			headless: true
		});
		page = await browser.newPage({ viewport: { width: 390, height: 844 } });
		page.setDefaultTimeout(15000);
		const errors = [];
		const reviewRequests = [];
		page.on('pageerror', (error) => errors.push(error.message));
		page.on('requestfailed', (request) => errors.push(`${request.method()} ${request.url()} ${request.failure()?.errorText}`));
		page.on('response', (response) => {
			const pathname = new URL(response.url()).pathname;
			if (response.status() >= 400 && !(pathname === '/api/app/latest' && response.status() === 404)) {
				errors.push(`${response.status()} ${response.url()}`);
			}
		});
		page.on('request', (request) => {
			if (request.method() === 'POST' && /\/api\/imports\/[^/]+\/review$/.test(new URL(request.url()).pathname)) {
				reviewRequests.push(request.postDataJSON());
			}
		});
		await page.route('**/*', (route) => {
			const url = new URL(route.request().url());
			return ['blob:', 'data:'].includes(url.protocol) || url.origin === baseURL ? route.continue() : route.abort('blockedbyclient');
		});
		await page.addInitScript((apiBase) => {
			localStorage.setItem('questionBankApiBase', apiBase);
			window.Capacitor = {
				isNativePlatform: () => true,
				Plugins: {
					Overlay: {
						getStatus: async () => ({ permissionGranted: true, running: false }),
						configure: async () => ({ permissionGranted: true, running: false, configured: true }),
						start: async () => ({ permissionGranted: true, running: true }),
						stop: async () => ({ permissionGranted: true, running: false }),
						requestPermission: async () => ({ permissionGranted: true, running: false })
					}
				}
			};
		}, baseURL);
		await page.goto(baseURL, { waitUntil: 'networkidle' });
		await page.locator('.bottom-nav-button[data-page="import"]').click();
		await page.locator('#image-input').setInputFiles([fixtures.docx, fixtures.xlsx, fixtures.csv, fixtures.png]);
		assert.equal(await page.locator('.file-item').count(), 4);
		assert.equal(await page.locator('#ai-fill-answers').isChecked(), false);
		await screenshot(page, '01-mixed-file-selection');

		const firstResultPromise = waitForResults(page);
		const firstJob = await uploadSelectedFiles(page, 4, ['files']);
		const firstResults = await firstResultPromise;
		assert.equal(firstResults.importId, firstJob.id);
		assert.deepEqual(summaryCounts(firstResults), { total: 4, saved: 3, pending: 1 });
		await page.locator('#job-panel .job-status.waiting_configuration').waitFor();
		assert.match(await page.locator('.task-file-item.waiting_configuration').filter({ hasText: '手机题目.png' }).textContent(), /手机题目\.png.*等待模型配置/s);
		assert.equal(await page.locator('#import-result-list .review-form').count(), 1);
		const missing = page.locator('#import-result-list .review-form');
		assert.match(await missing.locator('textarea').first().inputValue(), new RegExp(MISSING_QUESTION));
		assert.match(await missing.locator('.import-source-meta').textContent(), /文档题库\.csv.*第 3 行/s);
		await screenshot(page, '02-original-results-await-review');

		await page.locator('[data-result-filter="saved"]').click();
		assert.equal(await page.locator('#import-result-list .import-result-item').count(), 3);
		const sources = await page.locator('#import-result-list .import-source-meta').allTextContents();
		assert.ok(sources.some((text) => /Word试卷\.docx.*表格 1.*第 2 行/s.test(text)), JSON.stringify(sources));
		assert.ok(sources.some((text) => /Excel题库\.xlsx.*练习题.*A2:C2/s.test(text)), JSON.stringify(sources));
		assert.ok(sources.some((text) => /文档题库\.csv.*第 2 行/s.test(text)), JSON.stringify(sources));
		assert.ok(sources.every((text) => text.includes('原文答案')));
		await screenshot(page, '03-original-answer-sources');

		await page.locator('[data-result-filter="pending_review"]').click();
		await missing.locator('input').first().fill('人工补充答案');
		const missingReview = page.waitForResponse(isReviewResponse);
		await missing.getByRole('button', { name: '确认并入库', exact: true }).click();
		const confirmedResponse = await missingReview;
		assert.equal(confirmedResponse.status(), 200);
		const confirmed = await confirmedResponse.json();
		assert.equal(confirmed.results.summary.pendingReview, 0);
		assert.equal(confirmed.results.summary.saved + confirmed.results.summary.confirmed, 4);
		assert.equal(confirmed.import.status, 'waiting_configuration', 'image must still wait for model configuration');
		await page.locator('.bottom-nav-button[data-page="library"]').click();
		await page.waitForFunction(() => document.querySelectorAll('#library-list .library-item').length === 4);
		assert.match(await page.locator('#library-list').textContent(), /人工补充答案/);
		await screenshot(page, '04-four-questions-in-library');

		await page.locator('.bottom-nav-button[data-page="import"]').click();
		await waitForEmptyQueue(page);
		await page.locator('#image-input').setInputFiles([fixtures.conflictCsv, fixtures.png]);
		assert.equal(await page.locator('.file-item').count(), 2);
		assert.match(await page.locator('#file-list').textContent(), /手机题目\.png/);
		const conflictResultPromise = waitForResults(page);
		const conflictJob = await uploadSelectedFiles(page, 2, ['files']);
		assert.notEqual(conflictJob.id, firstJob.id);
		const conflictResults = await conflictResultPromise;
		assert.equal(conflictResults.items.length, 1);
		assert.equal(conflictResults.items[0].answerConflict, true);
		await page.locator('[data-result-filter="pending_review"]').click();
		const conflictForm = page.locator('#import-result-list .review-form');
		const replace = conflictForm.getByRole('button', { name: '确认替换答案', exact: true });
		const replaceCheckbox = conflictForm.locator('input[name="conflictResolution"]');
		await replace.waitFor();
		assert.equal(await replace.isDisabled(), true);
		assert.equal(await replaceCheckbox.isChecked(), false);
		assert.match(await conflictForm.locator('.duplicate-match').textContent(), /原始答案/);
		assert.match(await conflictForm.locator('.import-source-meta').textContent(), /冲突答案\.csv.*第 2 行/s);
		const previousReviewCount = reviewRequests.length;
		await replaceCheckbox.check();
		assert.equal(await replace.isEnabled(), true);
		await replaceCheckbox.uncheck();
		assert.equal(await replace.isDisabled(), true);
		assert.equal(reviewRequests.length, previousReviewCount, 'toggling replacement must not submit a review');
		await replaceCheckbox.check();
		await screenshot(page, '05-explicit-answer-replacement');
		const replacementReview = page.waitForResponse(isReviewResponse);
		await replace.click();
		const replacementResponse = await replacementReview;
		assert.equal(replacementResponse.status(), 200);
		const replacement = await replacementResponse.json();
		assert.equal(replacement.item.answer, '替换后的答案');
		assert.equal(reviewRequests.at(-1).conflictResolution, 'replace');
		await page.locator('.bottom-nav-button[data-page="library"]').click();
		await page.waitForFunction(() => document.querySelectorAll('#library-list .library-item').length === 4 && document.querySelector('#library-list').textContent.includes('替换后的答案'));
		const replacedAnswer = page.locator('#library-list .library-item').filter({ hasText: CSV_QUESTION }).locator('.result-answer');
		assert.equal(await replacedAnswer.textContent(), '答案：替换后的答案');
		await screenshot(page, '06-replacement-preserves-question-count');
		assert.deepEqual(errors, []);
		fs.rmSync(path.join(screenshotDirectory, 'failure.png'), { force: true });
		console.log('Document UI smoke passed: 4 mixed files, 4 document questions, manual review, explicit conflict replacement and repeated image selection.');
		console.log(`Screenshots: ${screenshotDirectory}`);
	} catch (error) {
		if (page && !page.isClosed()) {
			await page.screenshot({ path: path.join(screenshotDirectory, 'failure.png'), fullPage: true }).catch(() => {});
			console.error((await page.locator('body').innerText().catch(() => '')).slice(-10000));
		}
		console.error(serverLog);
		throw error;
	} finally {
		try { if (browser) await browser.close(); }
		finally {
			await stopServer(server);
			removeTemporaryDirectory(temporaryRoot);
		}
	}
}

async function runPageRegression(baseURL, environment, directory) {
	const childEnvironment = {
		...environment,
		APP_URL: baseURL,
		UI_SCREENSHOT_DIR: path.join(screenshotDirectory, 'pages')
	};
	if (process.env.BROWSER_PATH) childEnvironment.BROWSER_PATH = process.env.BROWSER_PATH;
	await new Promise((resolve, reject) => {
		const child = spawn(process.execPath, [path.join(repository, 'scripts', 'ui-smoke.js')], {
			cwd: directory,
			env: childEnvironment,
			windowsHide: true,
			stdio: ['ignore', 'pipe', 'pipe']
		});
		let output = '';
		child.stdout.on('data', (chunk) => { output = (output + chunk).slice(-20000); });
		child.stderr.on('data', (chunk) => { output = (output + chunk).slice(-20000); });
		child.once('error', reject);
		child.once('close', (code, signal) => {
			if (code !== 0) {
				reject(new Error(`All-page UI regression failed (${signal || code}):\n${output}`));
				return;
			}
			if (output.trim()) console.log(output.trim());
			resolve();
		});
	});
}

async function uploadSelectedFiles(page, count, fieldNames) {
	const responsePromise = page.waitForResponse((response) => response.request().method() === 'POST' && new URL(response.url()).pathname === '/api/imports');
	await page.locator('#upload-button').click();
	const response = await responsePromise;
	assert.equal(response.status(), 202);
	assert.match(response.request().headers()['content-type'], /^multipart\/form-data; boundary=/);
	const body = response.request().postDataBuffer().toString('utf8');
	assert.equal((body.match(/filename="/g) || []).length, count, 'multipart must contain every selected file');
	for (const name of fieldNames) assert.match(body, new RegExp(`name="${name}"`));
	const job = await response.json();
	await waitForEmptyQueue(page);
	return job;
}

async function waitForEmptyQueue(page) {
	await page.waitForFunction(() => document.querySelectorAll('#file-list .file-item').length === 0 && !document.querySelector('#image-input').disabled && document.querySelector('#upload-button').disabled);
}

async function waitForResults(page) {
	const response = await page.waitForResponse((item) => item.request().method() === 'GET' && /\/api\/imports\/[^/]+\/results$/.test(new URL(item.url()).pathname), { timeout: 30000 });
	assert.equal(response.status(), 200);
	const results = await response.json();
	await page.locator('#import-results-section').waitFor({ state: 'visible' });
	return results;
}

function isReviewResponse(response) {
	return response.request().method() === 'POST' && /\/api\/imports\/[^/]+\/review$/.test(new URL(response.url()).pathname);
}

function summaryCounts(results) {
	return { total: results.summary.total, saved: results.summary.saved, pending: results.summary.pendingReview };
}

async function screenshot(page, name) {
	assert.equal(await page.locator('body').evaluate((body) => body.scrollWidth <= window.innerWidth), true, 'mobile page must not overflow horizontally');
	await page.screenshot({ path: path.join(screenshotDirectory, `${name}.png`), fullPage: true });
}

async function createFixtures(directory) {
	const fixtures = {
		docx: path.join(directory, 'Word试卷.docx'),
		xlsx: path.join(directory, 'Excel题库.xlsx'),
		csv: path.join(directory, '文档题库.csv'),
		png: path.join(directory, '手机题目.png'),
		conflictCsv: path.join(directory, '冲突答案.csv')
	};
	const docx = new AdmZip();
	docx.addFile('[Content_Types].xml', Buffer.from('<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>'));
	docx.addFile('_rels/.rels', Buffer.from(`<Relationships xmlns="${PACKAGE_REL_NS}"><Relationship Id="document" Type="${REL_NS}/officeDocument" Target="word/document.xml"/></Relationships>`));
	docx.addFile('word/document.xml', Buffer.from(`<w:document xmlns:w="${WORD_NS}"><w:body><w:tbl>${wordRow(['题干', '题型', '答案', '选项A', '选项B'])}${wordRow(['Word 文档单选题：下列哪种颜色是蓝色？', 'single', 'B', '红色', '蓝色'])}</w:tbl></w:body></w:document>`));
	docx.writeZip(fixtures.docx);
	const xlsx = new AdmZip();
	xlsx.addFile('[Content_Types].xml', Buffer.from('<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>'));
	xlsx.addFile('_rels/.rels', Buffer.from(`<Relationships xmlns="${PACKAGE_REL_NS}"><Relationship Id="workbook" Type="${REL_NS}/officeDocument" Target="xl/workbook.xml"/></Relationships>`));
	xlsx.addFile('xl/workbook.xml', Buffer.from(`<workbook xmlns="${SHEET_NS}" xmlns:r="${REL_NS}"><sheets><sheet name="练习题" sheetId="1" r:id="sheet"/></sheets></workbook>`));
	xlsx.addFile('xl/_rels/workbook.xml.rels', Buffer.from(`<Relationships xmlns="${PACKAGE_REL_NS}"><Relationship Id="sheet" Type="${REL_NS}/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`));
	xlsx.addFile('xl/worksheets/sheet1.xml', Buffer.from(`<worksheet xmlns="${SHEET_NS}"><sheetData>${sheetRow(1, ['题干', '题型', '答案'])}${sheetRow(2, ['Excel 单元格题：这道题的答案是什么？', 'completion', '表格答案'])}</sheetData></worksheet>`));
	xlsx.writeZip(fixtures.xlsx);
	fs.writeFileSync(fixtures.csv, `\ufeff题干,题型,答案\r\n${CSV_QUESTION},completion,原始答案\r\n${MISSING_QUESTION},completion,\r\n`);
	fs.writeFileSync(fixtures.conflictCsv, `\ufeff题干,题型,答案\r\n${CSV_QUESTION},completion,替换后的答案\r\n`);
	await sharp({ create: { width: 640, height: 360, channels: 3, background: '#f1f5fa' } }).png().toFile(fixtures.png);
	// The existing native page smoke expects the OTA endpoint to have a manifest.
	// Keep its fixture older than the app so it never opens an update prompt.
	const bundleDirectory = path.join(directory, 'bundles');
	fs.mkdirSync(bundleDirectory, { recursive: true });
	const bundle = new AdmZip();
	bundle.addFile('index.html', Buffer.from('<!doctype html><title>UI smoke fixture</title>'));
	const bundleBytes = bundle.toBuffer();
	fs.writeFileSync(path.join(bundleDirectory, 'web-0.0.0.zip'), bundleBytes);
	fs.writeFileSync(path.join(bundleDirectory, 'manifest.json'), JSON.stringify({
		version: '0.0.0', file: 'web-0.0.0.zip', size: bundleBytes.length,
		checksum: crypto.createHash('sha256').update(bundleBytes).digest('hex'),
		notes: 'Isolated UI smoke fixture'
	}));
	return fixtures;
}

function wordRow(values) {
	return `<w:tr>${values.map((value) => `<w:tc><w:p><w:r><w:t>${xmlEscape(value)}</w:t></w:r></w:p></w:tc>`).join('')}</w:tr>`;
}

function sheetRow(row, values) {
	return `<row r="${row}">${values.map((value, index) => `<c r="${String.fromCharCode(65 + index)}${row}" t="inlineStr"><is><t>${xmlEscape(value)}</t></is></c>`).join('')}</row>`;
}

function xmlEscape(value) {
	return String(value).replace(/[&<>"']/g, (character) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[character]);
}

function isolatedEnvironment(directory, port) {
	const environment = {};
	const allowed = new Set(['path', 'systemroot', 'windir', 'systemdrive', 'temp', 'tmp', 'userprofile', 'localappdata', 'appdata', 'programdata', 'programfiles', 'programfiles(x86)', 'comspec', 'pathext']);
	for (const [name, value] of Object.entries(process.env)) if (allowed.has(name.toLowerCase())) environment[name] = value;
	return {
		...environment,
		HOST: '127.0.0.1', PORT: String(port),
		QUESTION_BANK_DATA_DIR: path.join(directory, 'data'), APP_BUNDLE_DIR: path.join(directory, 'bundles'),
		API_TOKEN: '', ALLOWED_ORIGINS: '',
		LLM_BASE_URL: 'https://api.openai.com/v1', LLM_API_KEY: '', LLM_MODEL: '',
		VISION_BASE_URL: '', VISION_API_KEY: '', VISION_MODEL: ''
	};
}

async function availablePort() {
	const reservation = net.createServer();
	await new Promise((resolve, reject) => { reservation.once('error', reject); reservation.listen(0, '127.0.0.1', resolve); });
	const { port } = reservation.address();
	await new Promise((resolve, reject) => reservation.close((error) => error ? reject(error) : resolve()));
	return port;
}

async function waitForServer(baseURL, server, getSpawnError) {
	const deadline = Date.now() + 15000;
	while (Date.now() < deadline) {
		if (getSpawnError()) throw getSpawnError();
		if (server.exitCode !== null) throw new Error(`isolated server exited with ${server.exitCode}`);
		try {
			const health = await readJson(`${baseURL}/health`);
			assert.equal(health.questions, 0, 'isolated database must start empty');
			return;
		} catch (error) {
			if (error instanceof assert.AssertionError) throw error;
		}
		await delay(100);
	}
	throw new Error('isolated server did not start within 15 seconds');
}

async function readJson(url) {
	const response = await fetch(url, { signal: AbortSignal.timeout(2000) });
	assert.equal(response.ok, true, url);
	return response.json();
}

async function stopServer(server) {
	if (!server || server.exitCode !== null || server.signalCode !== null) return;
	const stopped = new Promise((resolve) => server.once('exit', resolve));
	server.kill('SIGTERM');
	await Promise.race([stopped, delay(5000)]);
	if (server.exitCode === null && server.signalCode === null) {
		server.kill('SIGKILL');
		await Promise.race([stopped, delay(5000)]);
	}
	assert.ok(server.exitCode !== null || server.signalCode !== null, 'isolated server must stop before temporary files are removed');
}

function removeTemporaryDirectory(directory) {
	const root = fs.realpathSync(os.tmpdir());
	const target = fs.realpathSync(directory);
	assert.equal(path.dirname(target).toLowerCase(), root.toLowerCase());
	assert.ok(path.basename(target).startsWith('document-ui-smoke-'));
	assert.equal(fs.lstatSync(directory).isSymbolicLink(), false);
	fs.rmSync(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

main().catch((error) => {
	console.error(error);
	process.exitCode = 1;
});

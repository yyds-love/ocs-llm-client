const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { chromium } = require('playwright-core');

const executablePath = process.env.BROWSER_PATH || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const baseURL = process.env.APP_URL || 'http://127.0.0.1:32145';
const screenshotDirectory = process.env.UI_SCREENSHOT_DIR || path.join(os.tmpdir(), 'question-bank-ui-smoke');

async function main() {
	fs.mkdirSync(screenshotDirectory, { recursive: true });
	const browser = await chromium.launch({ executablePath, headless: true });
	try {
		await verifyViewport(browser, { name: 'desktop', width: 1440, height: 900, page: 'model' });
		await verifyViewport(browser, { name: 'desktop-review', width: 1440, height: 900, page: 'review' });
		await verifyViewport(browser, { name: 'mobile-search', width: 390, height: 844, page: 'search', native: true });
		await verifyViewport(browser, { name: 'mobile-import', width: 390, height: 844, page: 'import', native: true });
		await verifyViewport(browser, { name: 'mobile-review', width: 390, height: 844, page: 'review', native: true });
		await verifyViewport(browser, { name: 'mobile-library', width: 390, height: 844, page: 'library', native: true });
		await verifyViewport(browser, { name: 'mobile-model', width: 390, height: 844, page: 'model', native: true });
	} finally {
		await browser.close();
	}
	console.log('UI smoke test passed');
}

async function verifyViewport(browser, viewport) {
	const page = await browser.newPage({ viewport });
	if (viewport.page === 'review') {
		const retriedAnswerAttempts = new Set();
		const confirmedAnswerAttempts = new Set();
		let manualConfirmation;
		await page.route('**/api/answer-attempts**', async (route) => {
			const request = route.request();
			const pathname = new URL(request.url()).pathname;
			const attemptId = pathname.split('/').filter(Boolean)[2];
			if (request.method() === 'POST' && pathname.endsWith('/retry')) {
				retriedAnswerAttempts.add(attemptId);
				await route.fulfill({ status: 202, contentType: 'application/json', body: JSON.stringify({ id: attemptId, status: 'processing' }) });
				return;
			}
			if (request.method() === 'POST' && pathname.endsWith('/confirm')) {
				manualConfirmation = request.postDataJSON();
				confirmedAnswerAttempts.add(attemptId);
				await route.fulfill({
					status: 200,
					contentType: 'application/json',
					body: JSON.stringify({ status: 'saved', question: { id: 'confirmed-smoke', answer: manualConfirmation.answer } })
				});
				return;
			}
			const items = [
				{
					id: 'answer-attempt-confirm-smoke', status: 'pending', question: '人工确认用的答题记录？', type: 'judgement', options: ['正确', '错误'],
					previousAnswer: { answer: '旧答案', source: 'manual' }, proposedAnswer: '模型候选答案', reviewAnswer: '独立复核答案', confidence: 0.72, reviewConfidence: 0.8,
					guard: { allowed: false, issues: ['复核结果不一致'] }, lastError: '两次模型答案不一致', attemptCount: 2, updatedAt: new Date().toISOString()
				},
				{
					id: 'answer-attempt-retry-smoke', status: retriedAnswerAttempts.has('answer-attempt-retry-smoke') ? 'processing' : 'pending',
					question: '重新分析用的答题记录？', type: 'completion', options: [], proposedAnswer: '', lastError: '上次模型请求超时', attemptCount: 1, updatedAt: new Date().toISOString()
				},
				{
					id: 'answer-attempt-processing-smoke', status: 'processing', question: '已在后台处理的答题记录？', type: 'single', options: ['甲', '乙'],
					proposedAnswer: '甲', confidence: 0.9, attemptCount: 3, updatedAt: new Date().toISOString()
				}
			].filter((item) => !confirmedAnswerAttempts.has(item.id));
			await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ total: items.length, items }) });
		});
		await page.exposeFunction('getManualConfirmation', () => manualConfirmation);
	}
	if (viewport.native) {
		await page.addInitScript((apiBase) => {
			localStorage.setItem('questionBankApiBase', apiBase);
			window.Capacitor = {
				isNativePlatform: () => true,
				Plugins: {
					Overlay: {
						getStatus: async () => ({ permissionGranted: true, running: false }),
						start: async () => ({ permissionGranted: true, running: true }),
						stop: async () => ({ permissionGranted: true, running: false }),
						requestPermission: async () => ({ permissionGranted: true, running: false }),
						configure: async () => ({ permissionGranted: true, running: false, configured: true })
					}
				}
			};
		}, baseURL);
	}
	if (viewport.page === 'library') {
		await page.route('**/api/questions**', async (route) => {
			const requestUrl = new URL(route.request().url());
			if (requestUrl.pathname !== '/api/questions') {
				await route.continue();
				return;
			}
			const total = 45;
			const limit = Number(requestUrl.searchParams.get('limit') || 20);
			const offset = Number(requestUrl.searchParams.get('offset') || 0);
			const items = Array.from({ length: Math.min(limit, Math.max(0, total - offset)) }, (_, index) => ({
				id: `smoke-${offset + index}`,
				question: `分页测试题 ${offset + index + 1}`,
				type: 'judgement',
				options: [],
				answer: '正确',
				updatedAt: new Date().toISOString()
			}));
			await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ count: items.length, total, items }) });
		});
	}
	if (viewport.page === 'review') {
		await page.route('**/api/reviews/pending**', async (route) => {
			const requestUrl = new URL(route.request().url());
			const total = 12;
			const limit = Number(requestUrl.searchParams.get('limit') || 10);
			const offset = Number(requestUrl.searchParams.get('offset') || 0);
			const items = Array.from({ length: Math.min(limit, Math.max(0, total - offset)) }, (_, index) => ({
				id: `pending-smoke-${offset + index}`,
				importId: '00000000-0000-4000-8000-000000000001',
				importUpdatedAt: new Date().toISOString(),
				question: `待确认菜单题 ${offset + index + 1}`,
				type: offset + index === 0 ? 'single' : 'judgement',
				options: offset + index === 0 ? ['选项 A', '选项 B', '选项 C', '选项 D'] : [],
				answer: '',
				proposedAnswer: offset + index === 0 ? 'BC' : '正确',
				validation: { allowed: false, issues: ['需要人工确认'], warnings: [] }
			}));
			await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ count: items.length, total, items }) });
		});
	}
	if (viewport.native) {
		const currentVersion = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'web', 'version.json'), 'utf8')).version;
		await page.route('**/api/app/latest', async (route) => {
			await route.fulfill({
				status: 200,
				contentType: 'application/json',
				body: JSON.stringify({ version: currentVersion, url: '/bundles/ui-smoke.zip' })
			});
		});
	}

	const errors = [];
	page.on('pageerror', (error) => errors.push(error.message));
	page.on('console', (message) => {
		if (message.type() === 'error') errors.push(message.text());
	});
	page.on('requestfailed', (request) => errors.push(`${request.url()} ${request.failure()?.errorText || 'failed'}`));
	page.on('response', (response) => {
		if (response.status() >= 400) errors.push(`${response.status()} ${response.url()}`);
	});

	await page.goto(baseURL, { waitUntil: 'networkidle' });
	await page.locator('.topbar').waitFor({ state: 'visible' });
	assert.equal(await page.locator('body').evaluate((body) => body.scrollWidth <= window.innerWidth), true);
	await page.evaluate(async () => {
		setOnlineState(false, 0);
		await loadHealth(true);
	});
	assert.equal(await page.locator('#health-pill span:last-child').textContent(), '服务器在线');
	assert.match(await page.locator('#server-state').textContent(), /127\.0\.0\.1/);
	assert.notEqual(await page.evaluate(() => importJobStorageKey('https://remote.example.com')), await page.evaluate(() => importJobStorageKey('')));
	assert.equal(await page.evaluate(() => formatJobError('The operation was aborted due to timeout')), '远程服务端仍在使用旧版总超时配置，请先部署最新版服务端，再点击“继续未完成区域”');

	const navigation = viewport.width <= 760 ? page.locator(`.bottom-nav-button[data-page="${viewport.page}"]`) : page.locator(`.nav-button[data-page="${viewport.page}"]`);
	await navigation.click();
	await page.locator(`[data-page-panel="${viewport.page}"]`).waitFor({ state: 'visible' });
	await page.waitForTimeout(250);
	if (viewport.page === 'review') {
		const attempts = page.locator('#answer-attempt-list .answer-attempt-item');
		assert.equal(await attempts.count(), 3);
		assert.match(await attempts.first().textContent(), /旧答案.*模型候选答案.*独立复核答案/s);
		assert.match(await attempts.first().textContent(), /两次模型答案不一致/);
		const confirmForm = attempts.first().locator('.answer-attempt-confirm');
		await confirmForm.locator('input').fill('人工最终答案');
		const confirmationResponse = page.waitForResponse((response) =>
			response.request().method() === 'POST' && new URL(response.url()).pathname.endsWith('/confirm')
		);
		await confirmForm.getByRole('button', { name: '确认并入库', exact: true }).click();
		assert.equal((await confirmationResponse).status(), 200);
		assert.equal((await page.evaluate(() => window.getManualConfirmation())).answer, '人工最终答案');
		const retryCard = page.locator('#answer-attempt-list .answer-attempt-item').filter({ hasText: '重新分析用的答题记录？' });
		const retryResponse = page.waitForResponse((response) =>
			response.request().method() === 'POST' && new URL(response.url()).pathname.endsWith('/retry')
		);
		await retryCard.getByRole('button', { name: '重新分析', exact: true }).click();
		assert.equal((await retryResponse).status(), 202);
		await page.waitForFunction(() => document.querySelector('#answer-attempt-list .answer-attempt-item')?.textContent.includes('正在重新分析'));
	}

	if (viewport.page === 'model') {
		await page.evaluate(() => {
			const models = Array.from({ length: 24 }, (_, index) => 'provider-model-' + String(index + 1).padStart(2, '0'));
			renderModelOptions('text', models);
			renderModelOptions('vision', models);
		});
		const picker = page.locator('#text-model-picker');
		const input = page.locator('#model-name');
		const before = await input.inputValue();
		assert.equal(await picker.evaluate((element) => element.open), false);
		assert.equal(await picker.locator('.model-option').count(), 24);
		assert.equal(await page.locator('#vision-model-picker').evaluate((element) => element.hidden), false);
		await picker.locator('summary').click();
		await picker.locator('.model-option').first().click();
		assert.equal(await input.inputValue(), before);
		assert.equal(await page.locator('#apply-text-model').isEnabled(), true);
		await page.locator('#apply-text-model').click();
		assert.equal(await input.inputValue(), 'provider-model-01');
		assert.equal(await picker.evaluate((element) => element.open), false);
	}
	if (viewport.page === 'import') {
		assert.equal(await page.evaluate(() => isSupportedImageFile(new File(['image'], 'scan.tiff', { type: '' }))), true);
		assert.equal(await page.evaluate(() => isSupportedImageFile(new File(['image'], 'scan.avif', { type: 'application/octet-stream' }))), true);
		assert.equal(await page.evaluate(() => isSupportedImageFile(new File(['image'], 'scan.bmp', { type: 'image/bmp' }))), false);
		await page.evaluate(() => {
			const png = Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l2kAAAAASUVORK5CYII='), (character) => character.charCodeAt(0));
			addFiles([
				new File([png], '题目图片.png', { type: 'image/png' }),
				new File(['question,answer'], '题库.docx', { type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' }),
				new File(['question,answer'], '题库.xlsx', { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }),
				new File(['question,answer'], '题库.csv', { type: 'text/csv' })
			]);
		});
		assert.equal(await page.locator('.file-item').count(), 4);
		assert.equal(await page.locator('#ai-fill-answers').isEnabled(), true);
		assert.equal(await page.locator('.file-kind-icon.docx').textContent(), 'DOCX');
		assert.equal(await page.locator('.file-kind-icon.xlsx').textContent(), 'XLSX');
		assert.equal(await page.locator('.file-kind-icon.csv').textContent(), 'CSV');
		await page.evaluate(() => clearFiles());
		await page.evaluate(() => renderJob({
			id: '00000000-0000-4000-8000-000000000002', status: 'needs_review', canResume: false,
			createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
			files: [{ originalName: '长文件名.docx', kind: 'docx', status: 'completed', sizeBytes: 100, locator: { warnings: ['文档含未处理的修订内容'] } }],
			progress: { stage: 'needs_review', completed: 1, total: 1, percent: 100, message: '待确认' }
		}));
		assert.match(await page.locator('.task-file-warning').textContent(), /修订内容/);
		assert.equal(await page.locator('.job-actions').count(), 0);
		await page.evaluate(() => {
			renderJob({
				id: '00000000-0000-4000-8000-000000000001',
				status: 'processing',
				imageCount: 4,
				questionCount: 12,
				createdAt: new Date(Date.now() - 83000).toISOString(),
				updatedAt: new Date().toISOString(),
				images: [
					{ status: 'completed' },
					{ status: 'completed' },
					{ status: 'processing' },
					{ status: 'processing' }
				],
				progress: {
					stage: 'recognizing',
					completed: 2,
					total: 4,
					percent: 50,
					message: '已保存 2/4 个区域，当前共 12 道题'
				}
			});
			state.importResults = {
				importId: '00000000-0000-4000-8000-000000000001',
				summary: { total: 14, saved: 1, confirmed: 0, duplicate: 1, pendingReview: 12, emptyRegions: 0 },
				items: [
					...Array.from({ length: 12 }, (_, index) => ({ id: `review-${index + 1}`, status: 'pending_review', type: 'multiple', question: index === 0 ? '银行卡包括哪些卡？' : `待确认题 ${index + 1}`, options: ['A. 现金卡', 'B. 借记卡', 'C. 信用卡'], answer: '', proposedAnswer: 'BC', confidence: 0.8, validation: { allowed: false, issues: ['模型答案需要核对选项'], warnings: [] } })),
					{ id: 'duplicate-1', status: 'duplicate', type: 'judgement', question: '数据库中已有的题目', options: [], answer: '正确', validation: { allowed: true, issues: [], warnings: [] }, matchedQuestion: { question: '数据库中已有的题目', type: 'judgement', options: [], answer: '正确' } },
					{ id: 'saved-1', status: 'saved', type: 'single', question: '已经入库的题目', options: ['A. 选项'], answer: 'A', validation: { allowed: true, issues: [], warnings: [] }, source: { fileName: '题库.xlsx', fileKind: 'xlsx', locator: { sheetName: '练习题', range: 'A2:C2' }, evidence: '题干：已经入库的题目\n答案：A', answerSource: 'document' } }
				]
			};
			state.resultFilter = 'pending_review';
			renderImportResults();
		});
		const progress = page.locator('[role="progressbar"]');
		assert.equal(await progress.getAttribute('aria-valuenow'), '50');
		assert.equal(await page.locator('.job-progress-copy strong').textContent(), '视觉识别');
		assert.equal(await page.locator('.job-progress-detail').textContent(), '已保存 2/4 个区域，当前共 12 道题');
		assert.equal(await page.locator('.job-actions button').textContent(), '取消任务');
		assert.equal(await page.locator('[data-result-filter="pending_review"] span').textContent(), '12');
		assert.equal(await page.locator('.review-form').count(), 10);
		assert.equal(await page.locator('.review-field input').first().inputValue(), 'BC');
		assert.equal(await page.locator('#import-result-pagination').isVisible(), true);
		assert.equal(await page.locator('#import-result-page-label').textContent(), '第 1 / 2 页 · 共 12 条');
		await page.locator('#import-result-next').click();
		assert.equal(await page.locator('.review-form').count(), 2);
		assert.match(await page.locator('.import-result-header strong').first().textContent(), /^11\./);
		await page.evaluate(() => {
			state.resultFilter = 'saved';
			state.importResultPage = 1;
			renderImportResults();
		});
		assert.match(await page.locator('.import-source-meta').textContent(), /题库\.xlsx.*练习题.*A2:C2.*原文答案/);
		assert.match(await page.locator('.source-evidence p').textContent(), /已经入库的题目/);
		assert.equal(await page.locator('body').evaluate((body) => body.scrollWidth <= window.innerWidth), true);
	}
	if (viewport.page === 'library') {
		assert.equal(await page.locator('.library-item').count(), 20);
		assert.equal(await page.locator('#library-page-label').textContent(), '第 1 / 3 页 · 共 45 条');
		assert.deepEqual(await page.locator('#library-page-size option').evaluateAll((options) => options.map((option) => option.value)), ['5', '10', '20', '50', '100', '200']);
		assert.equal(await page.locator('#clear-library').isEnabled(), true);
		await page.locator('#library-next').click();
		await page.waitForTimeout(150);
		assert.equal(await page.locator('.library-item').count(), 20);
		assert.equal(await page.locator('.library-item .result-question').first().textContent(), '分页测试题 21');
		await page.locator('#library-page-size').selectOption('5');
		await page.waitForFunction(() => document.querySelectorAll('.library-item').length === 5);
		assert.equal(await page.locator('#library-page-label').textContent(), '第 1 / 9 页 · 共 45 条');
		assert.equal(await page.evaluate(() => localStorage.getItem('questionBankLibraryPageSize')), '5');
	}
	if (viewport.page === 'review') {
		assert.equal(await page.locator('[data-review-count]').first().textContent(), '14');
		assert.equal(await page.locator('.import-result-item').count(), 10);
		assert.equal(await page.locator('#pending-review-summary').textContent(), '12 道题等待人工确认');
		assert.match(await page.locator('.review-issues').first().textContent(), /相邻行的答案/);
		assert.equal(await page.locator('#pending-review-pagination').isVisible(), true);
		assert.equal(await page.locator('#pending-review-page-label').textContent(), '第 1 / 2 页 · 共 12 条');
		await page.locator('#pending-review-next').click();
		await page.waitForFunction(() => document.querySelector('#pending-review-page-label')?.textContent.includes('第 2 / 2'));
		assert.equal(await page.locator('.import-result-item').count(), 2);
		assert.match(await page.locator('.import-result-header strong').first().textContent(), /^11\./);
	}
	await page.screenshot({ path: path.join(screenshotDirectory, `question-bank-${viewport.name}.png`), fullPage: true });

	const missingImages = await page.locator('img').evaluateAll((images) => images.filter((image) => !image.complete || image.naturalWidth === 0).map((image) => image.src));
	assert.deepEqual(missingImages, []);
	assert.deepEqual(errors, []);
	await page.close();
}

main().catch((error) => {
	console.error(error);
	process.exitCode = 1;
});

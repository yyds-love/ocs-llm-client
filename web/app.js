const LIBRARY_PAGE_SIZES = [5, 10, 20, 50, 100, 200];
const initialApiBase = normalizeApiBase(localStorage.getItem('questionBankApiBase') || '');
const initialImportJobKey = importJobStorageKey(initialApiBase);
const legacyImportJobId = localStorage.getItem('lastImportJobId');
if (legacyImportJobId && !localStorage.getItem(initialImportJobKey)) localStorage.setItem(initialImportJobKey, legacyImportJobId);
localStorage.removeItem('lastImportJobId');

const state = {
	page: 'search',
	files: [],
	uploading: false,
	jobId: localStorage.getItem(initialImportJobKey),
	pollTimer: null,
	healthTimer: null,
	healthController: null,
	serverCompatibilityWarned: false,
	importResults: null,
	resultFilter: 'pending_review',
	importResultPage: 1,
	pendingReviewPage: 1,
	pendingReviewTotal: 0,
	answerAttemptPage: 1,
	answerAttemptTotal: 0,
	answerAttemptPollTimer: null,
	libraryPage: 1,
	libraryPageSize: normalizeLibraryPageSize(localStorage.getItem('questionBankLibraryPageSize')),
	settings: null,
	serverOnline: false,
	serverCount: 0,
	apiToken: localStorage.getItem('questionBankApiToken') || '',
	apiBase: initialApiBase
};

const pageTitles = { search: '搜题', import: '文件导入', review: '待确认', library: '服务器题库', model: '模型配置' };
const providerPresets = {
	openai: { baseURL: 'https://api.openai.com/v1', model: 'gpt-4o-mini' },
	deepseek: { baseURL: 'https://api.deepseek.com', model: 'deepseek-chat' },
	siliconflow: { baseURL: 'https://api.siliconflow.cn/v1', model: 'deepseek-ai/DeepSeek-V3' },
	ollama: { baseURL: 'http://127.0.0.1:11434/v1', model: 'qwen2.5:7b' }
};
const modelPickerState = {
	text: { models: [], pending: '' },
	vision: { models: [], pending: '' }
};
const supportedImageMimeTypes = new Set(['image/jpeg', 'image/jpg', 'image/pjpeg', 'image/png', 'image/webp', 'image/gif', 'image/tiff', 'image/x-tiff', 'image/avif']);
const supportedImageExtensions = new Set(['jpg', 'jpeg', 'jpe', 'jfif', 'png', 'webp', 'gif', 'tif', 'tiff', 'avif']);
const supportedDocumentExtensions = new Set(['docx', 'xlsx', 'csv']);
const MAX_IMPORT_FILES = 24;
const MAX_IMPORT_BYTES = 29 * 1024 * 1024;
const MAX_IMPORT_FILE_BYTES = 12 * 1024 * 1024;
const IMPORT_RESULT_PAGE_SIZE = 10;
const ANSWER_ATTEMPT_PAGE_SIZE = 8;

const elements = {
	pageTitle: document.querySelector('#page-title'),
	healthPill: document.querySelector('#health-pill'),
	sidebarStatus: document.querySelector('#sidebar-status'),
	sidebarCount: document.querySelector('#sidebar-count'),
	sidebarDot: document.querySelector('#sidebar-status-dot'),
	serverCount: document.querySelector('#server-count'),
	serverState: document.querySelector('#server-state'),
	searchForm: document.querySelector('#search-form'),
	searchInput: document.querySelector('#search-input'),
	searchResults: document.querySelector('#search-results'),
	searchSummary: document.querySelector('#search-summary'),
	imageInput: document.querySelector('#image-input'),
	uploadZone: document.querySelector('#upload-zone'),
	fileList: document.querySelector('#file-list'),
	fileSummary: document.querySelector('#file-summary'),
	clearFiles: document.querySelector('#clear-files'),
	aiFillAnswers: document.querySelector('#ai-fill-answers'),
	uploadButton: document.querySelector('#upload-button'),
	jobPanel: document.querySelector('#job-panel'),
	jobUpdated: document.querySelector('#job-updated'),
	refreshJob: document.querySelector('#refresh-job'),
	importResultsSection: document.querySelector('#import-results-section'),
	importResultsSummary: document.querySelector('#import-results-summary'),
	importResultTabs: document.querySelector('#import-result-tabs'),
	importResultList: document.querySelector('#import-result-list'),
	importResultPagination: document.querySelector('#import-result-pagination'),
	importResultPrevious: document.querySelector('#import-result-previous'),
	importResultNext: document.querySelector('#import-result-next'),
	importResultPageLabel: document.querySelector('#import-result-page-label'),
	pendingReviewSummary: document.querySelector('#pending-review-summary'),
	pendingReviewList: document.querySelector('#pending-review-list'),
	refreshPendingReviews: document.querySelector('#refresh-pending-reviews'),
	pendingReviewPagination: document.querySelector('#pending-review-pagination'),
	pendingReviewPrevious: document.querySelector('#pending-review-previous'),
	pendingReviewNext: document.querySelector('#pending-review-next'),
	pendingReviewPageLabel: document.querySelector('#pending-review-page-label'),
	answerAttemptSummary: document.querySelector('#answer-attempt-summary'),
	answerAttemptList: document.querySelector('#answer-attempt-list'),
	refreshAnswerAttempts: document.querySelector('#refresh-answer-attempts'),
	answerAttemptPagination: document.querySelector('#answer-attempt-pagination'),
	answerAttemptPrevious: document.querySelector('#answer-attempt-previous'),
	answerAttemptNext: document.querySelector('#answer-attempt-next'),
	answerAttemptPageLabel: document.querySelector('#answer-attempt-page-label'),
	librarySummary: document.querySelector('#library-summary'),
	libraryList: document.querySelector('#library-list'),
	refreshLibrary: document.querySelector('#refresh-library'),
	clearLibrary: document.querySelector('#clear-library'),
	libraryPageSize: document.querySelector('#library-page-size'),
	libraryPagination: document.querySelector('#library-pagination'),
	libraryPrevious: document.querySelector('#library-previous'),
	libraryNext: document.querySelector('#library-next'),
	libraryPageLabel: document.querySelector('#library-page-label'),
	modelForm: document.querySelector('#model-form'),
	providerPreset: document.querySelector('#provider-preset'),
	baseURL: document.querySelector('#base-url'),
	apiKey: document.querySelector('#api-key'),
	modelName: document.querySelector('#model-name'),
	visionEnabled: document.querySelector('#vision-enabled'),
	visionFields: document.querySelector('#vision-fields'),
	reuseTextConfig: document.querySelector('#reuse-text-config'),
	visionBaseURL: document.querySelector('#vision-base-url'),
	visionApiKey: document.querySelector('#vision-api-key'),
	visionModel: document.querySelector('#vision-model'),
	minConfidence: document.querySelector('#min-confidence'),
	confidenceOutput: document.querySelector('#confidence-output'),
	blockLowConfidence: document.querySelector('#block-low-confidence'),
	textConfigState: document.querySelector('#text-config-state'),
	visionConfigState: document.querySelector('#vision-config-state'),
	saveState: document.querySelector('#save-state'),
	textModelOptions: document.querySelector('#text-model-options'),
	visionModelOptions: document.querySelector('#vision-model-options'),
	textModelPicker: document.querySelector('#text-model-picker'),
	visionModelPicker: document.querySelector('#vision-model-picker'),
	textModelCount: document.querySelector('#text-model-count'),
	visionModelCount: document.querySelector('#vision-model-count'),
	textModelChoice: document.querySelector('#text-model-choice'),
	visionModelChoice: document.querySelector('#vision-model-choice'),
	applyTextModel: document.querySelector('#apply-text-model'),
	applyVisionModel: document.querySelector('#apply-vision-model'),
	tokenDialog: document.querySelector('#token-dialog'),
	tokenForm: document.querySelector('#token-form'),
	apiToken: document.querySelector('#api-token'),
	apiBaseURL: document.querySelector('#api-base-url'),
	currentServerRow: document.querySelector('#current-server-row'),
	currentServerOrigin: document.querySelector('#current-server-origin'),
	useCurrentServer: document.querySelector('#use-current-server'),
	nativeTools: document.querySelector('#native-tools'),
	overlayToggle: document.querySelector('#overlay-toggle'),
	overlayState: document.querySelector('#overlay-state'),
	appUpdate: document.querySelector('#app-update'),
	appUpdateState: document.querySelector('#app-update-state'),
	checkUpdate: document.querySelector('#check-update'),
	updateDialog: document.querySelector('#update-dialog'),
	updateDialogClose: document.querySelector('#update-dialog-close'),
	updateCurrentVersion: document.querySelector('#update-current-version'),
	updateLatestVersion: document.querySelector('#update-latest-version'),
	updateNotes: document.querySelector('#update-notes'),
	updateCancel: document.querySelector('#update-cancel'),
	updateConfirm: document.querySelector('#update-confirm'),
	toast: document.querySelector('#toast')
};

initialize();

async function initialize() {
	// 必须在任何 await 之前尽早确认本次启动成功，否则 capgo 会在
	// appReadyTimeout（默认 10 秒）内判定更新失败并回滚到旧版本。
	notifyUpdaterReady();
	bindNavigation();
	bindSearch();
	bindImport();
	bindPendingReviews();
	bindLibrary();
	bindModelForm();
	bindTokenDialog();
	bindNativeTools();
	bindAppUpdate();
	if (isNativeApp() && !state.apiBase) {
		setOnlineState(false, 0);
		updatePendingReviewCount(0);
		updateAnswerAttemptCount(0);
		setModelServiceUnavailable();
	} else {
		await Promise.all([loadHealth(), loadModelSettings(), loadPendingReviewCount(), loadAnswerAttemptCount()]);
	}
	startHealthMonitoring();
	initAppUpdate();
	if (state.jobId) {
		elements.refreshJob.disabled = false;
		const job = await loadJob(state.jobId);
		if (job && !isTerminalJob(job.status)) startJobPolling();
	}
}

function bindNativeTools() {
	const overlay = getOverlayPlugin();
	if (!overlay) return;
	elements.nativeTools.hidden = false;
	syncOverlayConfiguration();
	refreshOverlayStatus();
	elements.overlayToggle.addEventListener('click', async () => {
		setButtonLoading(elements.overlayToggle, true, '处理中');
		try {
			let status = await overlay.getStatus();
			if (!status.permissionGranted) {
				await overlay.requestPermission();
				showToast('请允许题库助手显示在其他应用上层');
				return;
			}
			await syncOverlayConfiguration();
			status = status.running ? await overlay.stop() : await overlay.start();
			applyOverlayStatus(status);
		} catch (error) {
			showToast(error.message || '悬浮窗操作失败', true);
		} finally {
			setButtonLoading(elements.overlayToggle, false, elements.overlayToggle.dataset.label || '开启');
		}
	});
	document.addEventListener('visibilitychange', () => {
		if (document.visibilityState === 'visible') refreshOverlayStatus();
	});
}

async function refreshOverlayStatus() {
	const overlay = getOverlayPlugin();
	if (!overlay) return;
	try {
		applyOverlayStatus(await overlay.getStatus());
	} catch {
		applyOverlayStatus({ running: false, permissionGranted: false });
	}
}

function applyOverlayStatus(status) {
	const running = Boolean(status.running);
	const host = formatApiHost(status.apiBase || state.apiBase);
	elements.overlayState.textContent = running
		? `运行中${host ? ` · ${host}` : ' · 未配置服务器'}`
		: status.permissionGranted ? '已授权' : '需要系统授权';
	elements.overlayToggle.dataset.label = running ? '关闭' : '开启';
	elements.overlayToggle.textContent = running ? '关闭' : '开启';
}

function getOverlayPlugin() {
	return window.Capacitor?.Plugins?.Overlay || null;
}

async function syncOverlayConfiguration() {
	const overlay = getOverlayPlugin();
	if (!overlay?.configure) return null;
	try {
		return await overlay.configure({ apiBase: state.apiBase, apiToken: state.apiToken });
	} catch {
		return null;
	}
}

function updateServerCount(count) {
	state.serverCount = Number(count) || 0;
	elements.serverCount.textContent = String(state.serverCount);
	elements.librarySummary.textContent = state.serverCount + ' 道题';
	elements.sidebarCount.textContent = state.serverCount + ' 道题';
	elements.clearLibrary.disabled = state.serverCount === 0;
}

function setModelServiceUnavailable() {
	elements.textConfigState.textContent = '识别服务未连接';
	elements.visionConfigState.textContent = '识别服务未连接';
	elements.saveState.textContent = '先连接识别服务';
}

function bindNavigation() {
	document.querySelectorAll('[data-page]').forEach((button) => {
		button.addEventListener('click', () => showPage(button.dataset.page));
	});
}

function showPage(page) {
	state.page = page;
	elements.pageTitle.textContent = pageTitles[page];
	document.querySelectorAll('[data-page-panel]').forEach((panel) => panel.classList.toggle('active', panel.dataset.pagePanel === page));
	document.querySelectorAll('[data-page]').forEach((button) => button.classList.toggle('active', button.dataset.page === page));
	if (page === 'review') {
		loadPendingReviews();
		loadAnswerAttempts();
	}
	if (page === 'library') loadLibrary();
	window.scrollTo({ top: 0, behavior: 'smooth' });
}

function bindSearch() {
	elements.searchForm.addEventListener('submit', async (event) => {
		event.preventDefault();
		const query = elements.searchInput.value.trim();
		if (!query) return;
		elements.searchSummary.textContent = '检索中';
		renderEmpty(elements.searchResults, 'loader-circle.svg', '正在检索题库', true);
		try {
			const data = await searchQuestionBank(query);
			elements.searchSummary.textContent = data.count + ' 条匹配 · ' + data.source;
			renderSearchResults(data.items);
		} catch (error) {
			elements.searchSummary.textContent = '检索失败';
			renderEmpty(elements.searchResults, 'triangle-alert.svg', error.message);
		}
	});
}

async function searchQuestionBank(query) {
	const result = await api('/api/questions/search?q=' + encodeURIComponent(query) + '&limit=20');
	return { ...result, source: '服务器' };
}

function renderSearchResults(items) {
	elements.searchResults.replaceChildren();
	if (!items.length) {
		renderEmpty(elements.searchResults, 'search-x.svg', '没有找到匹配题目');
		return;
	}
	for (const item of items) {
		const article = document.createElement('article');
		article.className = 'result-item';
		const top = document.createElement('div');
		top.className = 'result-topline';
		const type = document.createElement('span');
		type.className = 'result-type';
		type.textContent = formatType(item.type);
		const score = document.createElement('span');
		score.className = 'result-score';
		score.textContent = `${Math.round(Number(item.score || 0) * 100)}% 匹配`;
		top.append(type, score);
		const question = document.createElement('p');
		question.className = 'result-question';
		question.textContent = item.question;
		const answer = document.createElement('div');
		answer.className = 'result-answer';
		answer.textContent = item.answer ? `答案：${formatAnswer(item)}` : '答案待确认';
		article.append(top, question, answer);
		elements.searchResults.append(article);
	}
}

function bindImport() {
	elements.imageInput.addEventListener('change', () => addFiles([...elements.imageInput.files]));
	for (const eventName of ['dragenter', 'dragover']) {
		elements.uploadZone.addEventListener(eventName, (event) => {
			event.preventDefault();
			elements.uploadZone.classList.add('dragging');
		});
	}
	for (const eventName of ['dragleave', 'drop']) {
		elements.uploadZone.addEventListener(eventName, (event) => {
			event.preventDefault();
			elements.uploadZone.classList.remove('dragging');
		});
	}
	elements.uploadZone.addEventListener('drop', (event) => addFiles([...event.dataTransfer.files]));
	elements.clearFiles.addEventListener('click', clearFiles);
	elements.uploadButton.addEventListener('click', uploadImages);
	elements.refreshJob.addEventListener('click', () => state.jobId && loadJob(state.jobId));
	elements.importResultTabs.addEventListener('click', (event) => {
		const button = event.target.closest('[data-result-filter]');
		if (!button) return;
		state.resultFilter = button.dataset.resultFilter;
		state.importResultPage = 1;
		renderImportResults();
	});
	elements.importResultPrevious.addEventListener('click', () => {
		state.importResultPage = Math.max(1, state.importResultPage - 1);
		renderImportResults();
		scrollImportResultsIntoView();
	});
	elements.importResultNext.addEventListener('click', () => {
		state.importResultPage += 1;
		renderImportResults();
		scrollImportResultsIntoView();
	});
}

function bindPendingReviews() {
	elements.refreshPendingReviews.addEventListener('click', async () => {
		setIconLoading(elements.refreshPendingReviews, true);
		await loadPendingReviews();
		setIconLoading(elements.refreshPendingReviews, false);
	});
	elements.pendingReviewPrevious.addEventListener('click', async () => {
		if (state.pendingReviewPage <= 1) return;
		state.pendingReviewPage -= 1;
		await loadPendingReviews();
		elements.pendingReviewList.scrollIntoView({ behavior: 'smooth', block: 'start' });
	});
	elements.pendingReviewNext.addEventListener('click', async () => {
		state.pendingReviewPage += 1;
		await loadPendingReviews();
		elements.pendingReviewList.scrollIntoView({ behavior: 'smooth', block: 'start' });
	});
	elements.refreshAnswerAttempts.addEventListener('click', async () => {
		setIconLoading(elements.refreshAnswerAttempts, true);
		await loadAnswerAttempts();
		setIconLoading(elements.refreshAnswerAttempts, false);
	});
	elements.answerAttemptPrevious.addEventListener('click', async () => {
		if (state.answerAttemptPage <= 1) return;
		state.answerAttemptPage -= 1;
		await loadAnswerAttempts();
		elements.answerAttemptList.scrollIntoView({ behavior: 'smooth', block: 'start' });
	});
	elements.answerAttemptNext.addEventListener('click', async () => {
		state.answerAttemptPage += 1;
		await loadAnswerAttempts();
		elements.answerAttemptList.scrollIntoView({ behavior: 'smooth', block: 'start' });
	});
}

async function loadPendingReviewCount() {
	if (isNativeApp() && !state.apiBase) {
		updatePendingReviewCount(0);
		return;
	}
	try {
		const data = await api('/api/reviews/pending?limit=1&offset=0');
		updatePendingReviewCount(data.total);
	} catch {
		updatePendingReviewCount(0);
	}
}

function updatePendingReviewCount(count) {
	const total = Math.max(0, Number(count) || 0);
	state.pendingReviewTotal = total;
	updateReviewCountBadge();
}

function updateAnswerAttemptCount(count) {
	state.answerAttemptTotal = Math.max(0, Number(count) || 0);
	updateReviewCountBadge();
}

function updateReviewCountBadge() {
	const total = state.pendingReviewTotal + state.answerAttemptTotal;
	for (const badge of document.querySelectorAll('[data-review-count]')) {
		badge.hidden = total === 0;
		badge.textContent = total > 99 ? '99+' : String(total);
	}
}

async function loadAnswerAttemptCount() {
	if (isNativeApp() && !state.apiBase) {
		updateAnswerAttemptCount(0);
		return;
	}
	try {
		const data = await api('/api/answer-attempts?status=pending,processing&limit=1&offset=0');
		updateAnswerAttemptCount(data.total);
	} catch {
		// Older servers may not expose the answer-attempt queue yet. Keep the import review count intact.
	}
}

async function loadAnswerAttempts() {
	if (isNativeApp() && !state.apiBase) {
		updateAnswerAttemptCount(0);
		elements.answerAttemptPagination.hidden = true;
		elements.answerAttemptSummary.textContent = '请先连接服务器';
		renderEmpty(elements.answerAttemptList, 'plug-zap.svg', '请先连接服务器');
		return;
	}
	elements.answerAttemptPrevious.disabled = true;
	elements.answerAttemptNext.disabled = true;
	try {
		const offset = (state.answerAttemptPage - 1) * ANSWER_ATTEMPT_PAGE_SIZE;
		const data = await api(`/api/answer-attempts?status=pending,processing&limit=${ANSWER_ATTEMPT_PAGE_SIZE}&offset=${offset}`);
		const total = Number(data.total || 0);
		const pageCount = Math.max(1, Math.ceil(total / ANSWER_ATTEMPT_PAGE_SIZE));
		if (state.answerAttemptPage > pageCount) {
			state.answerAttemptPage = pageCount;
			await loadAnswerAttempts();
			return;
		}
		updateAnswerAttemptCount(total);
		elements.answerAttemptSummary.textContent = total ? `${total} 条答题尝试等待处理或复核` : '暂无失败或待复核的答题记录';
		const items = Array.isArray(data.items) ? data.items : [];
		updatePagination(
			elements.answerAttemptPagination,
			elements.answerAttemptPrevious,
			elements.answerAttemptNext,
			elements.answerAttemptPageLabel,
			state.answerAttemptPage,
			pageCount,
			total
		);
		elements.answerAttemptList.replaceChildren();
		if (!items.length) {
			clearTimeout(state.answerAttemptPollTimer);
			state.answerAttemptPollTimer = null;
			renderEmpty(elements.answerAttemptList, 'circle-check.svg', '暂无答题失败记录');
			return;
		}
		for (const [index, item] of items.entries()) elements.answerAttemptList.append(createAnswerAttemptItem(item, offset + index));
		clearTimeout(state.answerAttemptPollTimer);
		state.answerAttemptPollTimer = items.some((item) => item.status === 'processing')
			? setTimeout(() => loadAnswerAttempts(), 1200)
			: null;
	} catch (error) {
		clearTimeout(state.answerAttemptPollTimer);
		state.answerAttemptPollTimer = null;
		elements.answerAttemptPagination.hidden = true;
		elements.answerAttemptSummary.textContent = '答题记录读取失败';
		renderEmpty(elements.answerAttemptList, 'triangle-alert.svg', error.message);
	}
}

async function loadPendingReviews() {
	if (isNativeApp() && !state.apiBase) {
		updatePendingReviewCount(0);
		elements.pendingReviewPagination.hidden = true;
		elements.pendingReviewSummary.textContent = '请先连接服务器';
		renderEmpty(elements.pendingReviewList, 'plug-zap.svg', '请先连接服务器');
		return;
	}
	elements.pendingReviewPrevious.disabled = true;
	elements.pendingReviewNext.disabled = true;
	try {
		const offset = (state.pendingReviewPage - 1) * IMPORT_RESULT_PAGE_SIZE;
		const data = await api(`/api/reviews/pending?limit=${IMPORT_RESULT_PAGE_SIZE}&offset=${offset}`);
		const total = Number(data.total || 0);
		const pageCount = Math.max(1, Math.ceil(total / IMPORT_RESULT_PAGE_SIZE));
		if (state.pendingReviewPage > pageCount) {
			state.pendingReviewPage = pageCount;
			await loadPendingReviews();
			return;
		}
		updatePendingReviewCount(total);
		elements.pendingReviewSummary.textContent = total ? `${total} 道题等待人工确认` : '暂无待确认题目';
		const items = Array.isArray(data.items) ? data.items : [];
		updatePagination(
			elements.pendingReviewPagination,
			elements.pendingReviewPrevious,
			elements.pendingReviewNext,
			elements.pendingReviewPageLabel,
			state.pendingReviewPage,
			pageCount,
			total
		);
		elements.pendingReviewList.replaceChildren();
		if (!items.length) {
			renderEmpty(elements.pendingReviewList, 'shield-check.svg', '暂无待确认题目');
			return;
		}
		for (const [index, item] of items.entries()) elements.pendingReviewList.append(createPendingReviewItem(item, offset + index));
	} catch (error) {
		elements.pendingReviewPagination.hidden = true;
		elements.pendingReviewSummary.textContent = '读取失败';
		renderEmpty(elements.pendingReviewList, 'triangle-alert.svg', error.message);
	}
}

function addFiles(files) {
	if (state.uploading) {
		elements.imageInput.value = '';
		showToast('上传期间不能修改文件队列', true);
		return;
	}
	const rejected = [];
	for (const file of files) {
		const kind = getImportFileKind(file);
		if (!kind) {
			rejected.push(`${file.name}：${getUnsupportedFileMessage(file)}`);
			continue;
		}
		const duplicate = state.files.some(
			(item) => item.file.name === file.name && item.file.size === file.size && item.file.lastModified === file.lastModified
		);
		if (duplicate) continue;
		const limits = state.importLimits || {};
		const maxFiles = Number(limits.maxFiles) || MAX_IMPORT_FILES;
		const maxFileBytes = Number(limits.maxFileBytes) || MAX_IMPORT_FILE_BYTES;
		const maxBytes = limits.maxRequestBytes ? Math.max(1024, Number(limits.maxRequestBytes) - 1024 * 1024) : MAX_IMPORT_BYTES;
		const maxImages = Number(limits.maxImages) || 20;
		if (state.files.length >= maxFiles) {
			rejected.push(`${file.name}：单次最多选择 ${maxFiles} 个文件`);
			continue;
		}
		if (kind === 'image' && state.files.filter((item) => item.kind === 'image').length >= maxImages) {
			rejected.push(`${file.name}：单次最多选择 ${maxImages} 张图片`);
			continue;
		}
		if (file.size > maxFileBytes) {
			rejected.push(`${file.name}：单个文件不能超过 ${formatBytes(maxFileBytes)}`);
			continue;
		}
		const currentBytes = state.files.reduce((total, item) => total + item.file.size, 0);
		if (currentBytes + file.size > maxBytes) {
			rejected.push(`${file.name}：单次上传不能超过 ${formatBytes(maxBytes)}`);
			continue;
		}
		let preview = '';
		if (kind === 'image' && typeof URL.createObjectURL === 'function') {
			try {
				preview = URL.createObjectURL(file);
			} catch {
				preview = '';
			}
		}
		state.files.push({ id: crypto.randomUUID(), file, kind, preview, status: 'ready' });
	}
	elements.imageInput.value = '';
	renderFiles();
	if (rejected.length) showToast(rejected.slice(0, 2).join('；'), true);
}

function getFileExtension(name) {
	const value = String(name || '').trim();
	const dot = value.lastIndexOf('.');
	return dot >= 0 ? value.slice(dot + 1).toLowerCase() : '';
}

function getImportFileKind(file) {
	const extension = getFileExtension(file?.name);
	if (supportedImageExtensions.has(extension)) return 'image';
	if (supportedDocumentExtensions.has(extension)) return extension === 'docx' ? 'docx' : extension === 'xlsx' ? 'xlsx' : 'csv';
	if (!extension && supportedImageMimeTypes.has(String(file?.type || '').toLowerCase())) return 'image';
	return '';
}

function isSupportedImageFile(file) {
	return getImportFileKind(file) === 'image';
}

function getUnsupportedFileMessage(file) {
	const extension = getFileExtension(file?.name);
	if (['doc', 'xls'].includes(extension)) return '暂不支持旧版格式，请另存为 DOCX 或 XLSX';
	if (['docm', 'xlsm'].includes(extension)) return '不支持启用宏的文档，请另存为 DOCX 或 XLSX';
	return '格式不支持，请选择图片、DOCX、XLSX 或 CSV';
}

function getQueuedFileBytes() {
	return state.files.reduce((total, item) => total + (Number(item.file?.size) || 0), 0);
}

function clearFiles(force = false) {
	if (state.uploading && !force) return;
	for (const item of state.files) {
		if (item.preview && typeof URL.revokeObjectURL === 'function') URL.revokeObjectURL(item.preview);
	}
	state.files = [];
	renderFiles();
}

function renderFiles() {
	elements.fileList.replaceChildren();
	elements.uploadZone.classList.toggle('is-busy', state.uploading);
	const fileCount = state.files.length;
	const imageCount = state.files.filter((item) => item.kind === 'image').length;
	const documentCount = fileCount - imageCount;
	const fileBytes = getQueuedFileBytes();
	elements.fileSummary.textContent = fileCount
		? `${fileCount} 个文件 · ${imageCount} 张图片 · ${documentCount} 份文档 · ${formatBytes(fileBytes)}`
		: '尚未选择文件';
	elements.clearFiles.disabled = fileCount === 0 || state.uploading;
	elements.uploadButton.disabled = fileCount === 0 || state.uploading;
	elements.imageInput.disabled = state.uploading;
	elements.aiFillAnswers.disabled = state.uploading || documentCount === 0;
	if (documentCount === 0) elements.aiFillAnswers.checked = false;
	for (const item of state.files) {
		const row = document.createElement('div');
		row.className = `file-item${item.status === 'error' ? ' file-item-error' : ''}`;
		if (item.kind === 'image' && item.preview) {
			const image = document.createElement('img');
			image.className = 'file-preview';
			image.src = item.preview;
			image.alt = '';
			image.addEventListener('error', () => {
				image.classList.add('fallback');
				image.src = '/icons/images.svg';
			}, { once: true });
			row.append(image);
		} else {
			const typeBadge = document.createElement('span');
			typeBadge.className = `file-kind-icon ${item.kind}`;
			typeBadge.textContent = getFileKindLabel(item.kind);
			typeBadge.setAttribute('aria-label', getFileKindLabel(item.kind));
			row.append(typeBadge);
		}
		const meta = document.createElement('div');
		meta.className = 'file-meta';
		const name = document.createElement('strong');
		name.textContent = item.file.name;
		const details = document.createElement('span');
		details.textContent = `${getFileKindLabel(item.kind)} · ${formatBytes(item.file.size)} · ${formatClientFileStatus(item.status)}`;
		meta.append(name, details);
		const remove = document.createElement('button');
		remove.className = 'remove-file';
		remove.type = 'button';
		remove.title = `移除 ${item.file.name}`;
		remove.setAttribute('aria-label', `移除 ${item.file.name}`);
		remove.disabled = state.uploading;
		const icon = document.createElement('img');
		icon.src = '/icons/x.svg';
		icon.alt = '';
		remove.append(icon);
		remove.addEventListener('click', () => {
			if (item.preview && typeof URL.revokeObjectURL === 'function') URL.revokeObjectURL(item.preview);
			state.files = state.files.filter((candidate) => candidate.id !== item.id);
			renderFiles();
		});
		row.append(meta, remove);
		elements.fileList.append(row);
	}
}

function getFileKindLabel(kind) {
	return { image: '图片', docx: 'DOCX', xlsx: 'XLSX', csv: 'CSV' }[kind] || '文件';
}

function formatClientFileStatus(status) {
	return { ready: '待上传', uploading: '上传中', uploaded: '已上传', failed: '上传失败' }[status] || '待上传';
}

async function uploadImages() {
	if (!state.files.length) return;
	if (state.uploading) return;
	if (isNativeApp() && !state.apiBase) {
		openTokenDialog();
		showToast('请先连接识别服务', true);
		return;
	}
	const uploadFiles = state.files.slice();
	const form = new FormData();
	for (const item of uploadFiles) form.append('files', item.file, item.file.name);
	if (elements.aiFillAnswers.checked) form.append('aiFillAnswers', 'true');
	const fileCount = uploadFiles.length;
	const uploadBytes = uploadFiles.reduce((total, item) => total + item.file.size, 0);
	const startedAt = new Date().toISOString();
	let uploadedBytes = 0;
	state.uploading = true;
	for (const item of state.files) item.status = 'uploading';
	renderFiles();
	clearInterval(state.pollTimer);
	renderUploadProgress(0, uploadBytes, fileCount, startedAt, uploadFiles);
	setButtonLoading(elements.uploadButton, true, '上传中');
	try {
		const job = await uploadImport(form, (loaded, total) => {
			uploadedBytes = loaded;
			renderUploadProgress(loaded, total || uploadBytes, fileCount, startedAt, uploadFiles);
		});
		if (!job || !job.id) throw new Error('服务端没有返回导入任务编号，请检查服务器版本');
		state.jobId = job.id;
		localStorage.setItem(importJobStorageKey(state.apiBase), job.id);
		elements.refreshJob.disabled = false;
		state.uploading = false;
		clearFiles(true);
		renderJob(job);
		startJobPolling();
		showToast('文件已进入处理队列');
	} catch (error) {
		renderJob({
			id: 'uploading',
			status: 'failed',
			fileCount,
			questionCount: 0,
			files: uploadFiles.map((item) => ({ originalName: item.file.name, kind: item.kind, sizeBytes: item.file.size, status: 'failed', error: error.message })),
			createdAt: startedAt,
			updatedAt: new Date().toISOString(),
			error: error.message,
			progress: {
				stage: 'failed',
				completed: uploadedBytes,
				total: Math.max(1, uploadBytes),
				percent: Math.min(100, Math.round((uploadedBytes / Math.max(1, uploadBytes)) * 100)),
				message: '文件未能上传到识别服务'
			}
		});
		showToast(error.message, true);
	} finally {
		state.uploading = false;
		for (const item of state.files) if (item.status === 'uploading') item.status = 'ready';
		renderFiles();
		setButtonLoading(elements.uploadButton, false, '上传并识别');
		elements.uploadButton.disabled = state.files.length === 0;
	}
}

function startJobPolling() {
	clearInterval(state.pollTimer);
	state.pollTimer = setInterval(() => state.jobId && loadJob(state.jobId), 1600);
}

async function loadJob(id) {
	try {
		const job = await api(`/api/imports/${id}`);
		let hasResults = false;
		if (isTerminalJob(job.status)) {
			clearInterval(state.pollTimer);
			if (['completed', 'needs_review', 'partial_failed', 'waiting_configuration', 'failed', 'canceled'].includes(job.status)) {
				hasResults = await loadImportResults(job.id);
			}
		}
		renderJob(job, { hasResults });
		return job;
	} catch (error) {
		showToast(error.message, true);
		return null;
	}
}

function renderJob(job, options = {}) {
	const active = !isTerminalJob(job.status);
	elements.jobUpdated.textContent = active
		? `已运行 ${formatDuration(Date.now() - new Date(job.createdAt).getTime())} · ${formatTime(job.updatedAt)} 更新`
		: `完成于 ${formatTime(job.updatedAt)}`;
	elements.jobPanel.replaceChildren();
	const content = document.createElement('div');
	content.className = `job-content ${job.status}`;
	const title = document.createElement('div');
	title.className = 'job-title';
	const id = document.createElement('strong');
	id.textContent = job.status === 'uploading' ? '正在创建识别任务' : `任务 ${job.id.slice(0, 8)}`;
	const status = document.createElement('span');
	status.className = `job-status ${job.status}`;
	status.textContent = formatJobStatus(job.status);
	title.append(id, status);
	const progress = createJobProgress(job, active);
	const metrics = document.createElement('div');
	metrics.className = 'job-metrics';
	const files = getTaskFiles(job);
	if (files.length) {
		const completedFiles = files.filter((item) => ['completed', 'complete', 'processed', 'saved'].includes(String(item.status || '').toLowerCase())).length;
		metrics.append(createMetric(files.length, '文件'), createMetric(job.questionCount, '题目'), createMetric(completedFiles, '已处理'));
	} else {
		metrics.append(createMetric(job.imageCount, '图片'), createMetric(job.questionCount, '题目'), createMetric(0, '已处理'));
	}
	content.append(title, progress, metrics);
	const fileList = createTaskFileList(files);
	if (fileList) content.append(fileList);
	if (job.error) {
		const error = document.createElement('p');
		error.className = 'job-error';
		error.textContent = formatJobError(job.error);
		content.append(error);
	}
	const actions = createJobActions(job);
	if (actions) content.append(actions);
	elements.jobPanel.append(content);

	if (job.status === 'waiting_configuration') showPage(options.hasResults ? 'import' : 'model');
}

function getTaskFiles(job) {
	if (Array.isArray(job?.files) && job.files.length) return job.files;
	if (Array.isArray(job?.images)) return job.images.map((item) => ({ ...item, kind: 'image' }));
	if (Array.isArray(job?.files)) return job.files;
	return [];
}

function createTaskFileList(files) {
	if (!Array.isArray(files) || !files.length) return null;
	const list = document.createElement('div');
	list.className = 'task-file-list';
	for (const file of files) {
		const row = document.createElement('div');
		const fileKind = normalizeTaskFileKind(file);
		const fileStatus = String(file.status || 'pending').toLowerCase();
		const statusClass = /^[a-z0-9_-]+$/.test(fileStatus) ? fileStatus : 'unknown';
		row.className = `task-file-item ${statusClass}`;
		const type = document.createElement('span');
		type.className = `task-file-kind ${fileKind}`;
		type.textContent = getFileKindLabel(fileKind);
		const details = document.createElement('div');
		details.className = 'task-file-details';
		const name = document.createElement('strong');
		name.textContent = String(file.originalName || file.name || file.fileName || '未命名文件');
		const detail = document.createElement('span');
		const size = Number(file.sizeBytes ?? file.size);
		const stateLabel = formatServerFileStatus(fileStatus);
		const progressMessage = String(file.progress?.message || '');
		detail.textContent = [Number.isFinite(size) && size >= 0 ? formatBytes(size) : '', stateLabel, progressMessage]
			.filter(Boolean)
			.join(' · ');
		details.append(name, detail);
		row.append(type, details);
		if (file.error) {
			const error = document.createElement('p');
			error.className = 'task-file-error';
			error.textContent = formatJobError(file.error);
			row.append(error);
		}
		const warnings = Array.isArray(file.locator?.warnings) ? [...file.locator.warnings] : [];
		if (file.locator?.expired || file.sourceLocator?.expired) warnings.push('原件已超过保留期限；已保存的题目与来源记录仍可查看');
		if (warnings.length) {
			const warning = document.createElement('p');
			warning.className = 'task-file-warning';
			warning.textContent = [...new Set(warnings.map((value) => String(value || '').trim()).filter(Boolean))].slice(0, 3).join('；');
			row.append(warning);
		}
		list.append(row);
	}
	return list;
}

function normalizeTaskFileKind(file) {
	const kind = String(file.kind || file.fileKind || file.type || '').toLowerCase();
	if (kind.includes('image') || kind.startsWith('image/')) return 'image';
	if (['docx', 'xlsx', 'csv'].includes(kind)) return kind;
	return getImportFileKind({ name: file.originalName || file.name || file.fileName, type: file.mimeType || '' }) || 'file';
}

function formatServerFileStatus(status) {
	return {
		pending: '等待处理', queued: '等待处理', uploading: '上传中', validating: '检查文件', extracting: '解析中', recognizing: '识别中',
		processing: '处理中', completed: '已完成', complete: '已完成', saved: '已完成', failed: '失败', canceled: '已取消',
		partial_failed: '部分失败', waiting_configuration: '等待模型配置', needs_review: '待确认', expired: '原件已过期'
	}[status] || status;
}

function createJobActions(job) {
	if (job.status === 'uploading' || !job.id || job.id === 'uploading') return null;
	const actions = document.createElement('div');
	actions.className = 'job-actions';
	if (['pending_ocr', 'processing'].includes(job.status)) {
		const cancel = createJobButton('x.svg', '取消任务');
		cancel.classList.add('danger-button');
		cancel.addEventListener('click', () => cancelImport(job.id, cancel));
		actions.append(cancel);
	}
	if (job.canResume !== false && ['failed', 'canceled', 'partial_failed', 'waiting_configuration'].includes(job.status)) {
		const resume = createJobButton('refresh-cw.svg', '继续未完成内容');
		resume.addEventListener('click', () => resumeImport(job.id, resume));
		actions.append(resume);
	}
	return actions.childElementCount ? actions : null;
}

async function loadImportResults(importId) {
	try {
		const results = await api(`/api/imports/${importId}/results`);
		if (state.jobId !== importId) return false;
		state.importResults = results;
		state.importResultPage = 1;
		const counts = getImportResultCounts(results);
		if (counts.pending_review > 0) state.resultFilter = 'pending_review';
		else if (counts.duplicate > 0) state.resultFilter = 'duplicate';
		else state.resultFilter = 'saved';
		renderImportResults();
		await loadPendingReviewCount();
		return Array.isArray(results.items) && results.items.length > 0;
	} catch (error) {
		showToast(error.message, true);
		return false;
	}
}

function getImportResultCounts(data) {
	const summary = data?.summary || {};
	const items = Array.isArray(data?.items) ? data.items : [];
	const countItems = (statuses) => items.filter((item) => statuses.includes(String(item.status || '').toLowerCase())).length;
	return {
		pending_review: Math.max(countItems(['pending_review', 'conflict', 'answer_conflict']), Number(summary.pendingReview) || 0, Number(summary.conflicts) || 0),
		duplicate: Math.max(countItems(['duplicate']), Number(summary.duplicate) || 0),
		saved: Math.max(countItems(['saved', 'confirmed']), (Number(summary.saved) || 0) + (Number(summary.confirmed) || 0))
	};
}

function renderImportResults() {
	const data = state.importResults;
	if (!data) {
		elements.importResultsSection.hidden = true;
		return;
	}
	elements.importResultsSection.hidden = false;
	const summary = data.summary || {};
	const resultCounts = getImportResultCounts(data);
	const conflictCount = Array.isArray(data.items) ? data.items.filter(isResultConflict).length : Number(summary.conflicts) || 0;
	elements.importResultsSummary.textContent = `识别 ${Number(summary.total) || (data.items || []).length} 道 · 入库 ${resultCounts.saved} · 重复 ${resultCounts.duplicate} · 待确认 ${resultCounts.pending_review}${conflictCount ? `（冲突 ${conflictCount}）` : ''}`;
	for (const button of elements.importResultTabs.querySelectorAll('[data-result-filter]')) {
		const selected = button.dataset.resultFilter === state.resultFilter;
		button.classList.toggle('active', selected);
		button.setAttribute('aria-selected', String(selected));
		button.querySelector('span').textContent = String(resultCounts[button.dataset.resultFilter] || 0);
	}
	const sourceItems = Array.isArray(data.items) ? data.items : [];
	const filteredItems = sourceItems.filter((item) => {
		if (state.resultFilter === 'saved') return ['saved', 'confirmed'].includes(item.status);
		if (state.resultFilter === 'pending_review') return ['pending_review', 'conflict', 'answer_conflict'].includes(String(item.status || '').toLowerCase());
		return item.status === state.resultFilter;
	});
	const pageCount = Math.max(1, Math.ceil(filteredItems.length / IMPORT_RESULT_PAGE_SIZE));
	state.importResultPage = Math.min(pageCount, Math.max(1, state.importResultPage));
	const startIndex = (state.importResultPage - 1) * IMPORT_RESULT_PAGE_SIZE;
	const items = filteredItems.slice(startIndex, startIndex + IMPORT_RESULT_PAGE_SIZE);
	updatePagination(
		elements.importResultPagination,
		elements.importResultPrevious,
		elements.importResultNext,
		elements.importResultPageLabel,
		state.importResultPage,
		pageCount,
		filteredItems.length
	);
	elements.importResultList.replaceChildren();
	if (!items.length) {
		renderEmpty(elements.importResultList, 'shield-check.svg', '此分类暂无题目');
		return;
	}
	for (const [index, item] of items.entries()) elements.importResultList.append(createImportResultItem(item, startIndex + index));
}

function scrollImportResultsIntoView() {
	elements.importResultTabs.scrollIntoView({ behavior: 'smooth', block: 'start' });
}

function createImportResultItem(item, index) {
	const article = document.createElement('article');
	const conflict = isResultConflict(item);
	const statusClass = conflict ? 'conflict pending_review' : String(item.status || 'pending_review').replace(/[^a-z0-9_-]/gi, '');
	article.className = `import-result-item ${statusClass}`;
	const header = document.createElement('div');
	header.className = 'import-result-header';
	const sequence = document.createElement('strong');
	sequence.textContent = `${index + 1}. ${formatType(item.type)}`;
	const badge = document.createElement('span');
	badge.textContent = conflict ? '答案冲突 · 待确认' : ({ pending_review: '待确认', duplicate: '重复跳过', saved: '已入库', confirmed: '已确认' }[item.status] || String(item.status || '待确认'));
	header.append(sequence, badge);
	article.append(header);

	if (['pending_review', 'conflict', 'answer_conflict'].includes(String(item.status || '').toLowerCase())) article.append(createReviewForm(item));
	else article.append(createReadOnlyImportResult(item));
	return article;
}

function createPendingReviewItem(item, index) {
	const article = document.createElement('article');
	const conflict = isResultConflict(item);
	article.className = `import-result-item pending_review${conflict ? ' conflict' : ''}`;
	const header = document.createElement('div');
	header.className = 'import-result-header';
	const sequence = document.createElement('strong');
	sequence.textContent = `${index + 1}. ${formatType(item.type)}`;
	const badge = document.createElement('span');
	badge.textContent = conflict ? '答案冲突 · 待确认' : '待确认';
	header.append(sequence, badge);
	article.append(header);
	const context = document.createElement('div');
	context.className = 'pending-review-context';
	const source = document.createElement('span');
	const sourceData = getResultSourceObject(item);
	const sourceFile = item.file && typeof item.file === 'object' ? item.file : sourceData.file && typeof sourceData.file === 'object' ? sourceData.file : {};
	const sourceName = String(item.sourceFileName || item.fileName || item.originalName || sourceData.fileName || sourceData.originalName || sourceData.name || sourceFile.originalName || sourceFile.name || '').trim();
	const locator = formatResultLocator(item.sourceLocator || item.locator || item.sourcePosition);
	source.textContent = [sourceName, locator, `任务 ${String(item.importId).slice(0, 8)}`, formatDate(item.importUpdatedAt)]
		.filter(Boolean)
		.join(' · ');
	const inspect = document.createElement('button');
	inspect.className = 'secondary-button';
	inspect.type = 'button';
	inspect.textContent = '查看任务';
	inspect.addEventListener('click', () => openImportJob(item.importId));
	context.append(source, inspect);
	article.append(context, createReviewForm(item));
	return article;
}

function createAnswerAttemptItem(item, index) {
	const article = document.createElement('article');
	const status = String(item.status || 'pending').toLowerCase();
	const processing = status === 'processing';
	article.className = `answer-attempt-item ${status.replace(/[^a-z0-9_-]/g, '')}`;

	const header = document.createElement('div');
	header.className = 'answer-attempt-header';
	const title = document.createElement('strong');
	title.textContent = `${index + 1}. ${formatType(item.type)}`;
	const statusBadge = document.createElement('span');
	statusBadge.className = `answer-attempt-status ${processing ? 'processing' : 'pending'}`;
	statusBadge.textContent = processing ? '正在重新分析' : '待处理';
	header.append(title, statusBadge);
	article.append(header);

	const question = document.createElement('p');
	question.className = 'answer-attempt-question';
	question.textContent = String(item.question || '题目内容缺失');
	article.append(question);

	const options = Array.isArray(item.options) ? item.options : [];
	if (options.length) {
		const optionList = document.createElement('ul');
		optionList.className = 'answer-attempt-options';
		for (const option of options) {
			const row = document.createElement('li');
			row.textContent = formatAnswerAttemptValue(option);
			optionList.append(row);
		}
		article.append(optionList);
	}

	const answers = document.createElement('div');
	answers.className = 'answer-attempt-answers';
	answers.append(
		createAnswerAttemptAnswer('题库旧答案', item.previousAnswer?.answer, item.previousAnswer?.source),
		createAnswerAttemptAnswer('模型候选答案', item.proposedAnswer, item.confidence, 'confidence'),
		createAnswerAttemptAnswer('复核模型答案', item.reviewAnswer, item.reviewConfidence, 'confidence')
	);
	article.append(answers);

	const meta = document.createElement('div');
	meta.className = 'answer-attempt-meta';
	const attempts = document.createElement('span');
	attempts.textContent = `尝试 ${Math.max(0, Number(item.attemptCount) || 0)} 次`;
	const updated = document.createElement('span');
	updated.textContent = `更新于 ${formatDate(item.updatedAt)}`;
	const guard = document.createElement('span');
	guard.textContent = `保护判定：${formatAnswerAttemptGuard(item.guard)}`;
	meta.append(attempts, updated, guard);
	article.append(meta);

	if (item.lastError) {
		const error = document.createElement('p');
		error.className = 'answer-attempt-error';
		error.textContent = `最近错误：${formatAnswerAttemptValue(item.lastError)}`;
		article.append(error);
	}

	const actions = document.createElement('div');
	actions.className = 'answer-attempt-actions';
	const retry = document.createElement('button');
	retry.className = 'secondary-button';
	retry.type = 'button';
	retry.textContent = processing ? '分析处理中' : '重新分析';
	retry.disabled = processing;
	retry.addEventListener('click', async () => {
		retry.disabled = true;
		retry.textContent = '正在提交';
		try {
			await api(`/api/answer-attempts/${encodeURIComponent(item.id)}/retry`, { method: 'POST' });
			showToast('已加入重新分析队列');
			await loadAnswerAttempts();
		} catch (error) {
			showToast(error.message || '重新分析失败', true);
			retry.disabled = false;
			retry.textContent = '重新分析';
		}
	});
	actions.append(retry);

	const form = document.createElement('form');
	form.className = 'answer-attempt-confirm';
	const answerLabel = document.createElement('label');
	answerLabel.className = 'review-field';
	const answerCaption = document.createElement('span');
	answerCaption.textContent = '人工确认答案';
	const answerInput = document.createElement('input');
	answerInput.type = 'text';
	answerInput.value = String(item.reviewAnswer || item.proposedAnswer || '');
	answerInput.autocomplete = 'off';
	answerInput.disabled = processing;
	answerInput.setAttribute('aria-label', '人工确认答案');
	answerLabel.append(answerCaption, answerInput);
	const confirm = document.createElement('button');
	confirm.className = 'primary-button';
	confirm.type = 'submit';
	confirm.textContent = '确认并入库';
	confirm.disabled = processing || !answerInput.value.trim();
	answerInput.addEventListener('input', () => { confirm.disabled = processing || !answerInput.value.trim(); });
	form.append(answerLabel, confirm);
	form.addEventListener('submit', async (event) => {
		event.preventDefault();
		const answer = answerInput.value.trim();
		if (!answer || processing) return;
		setButtonLoading(confirm, true, '正在入库');
		try {
			await api(`/api/answer-attempts/${encodeURIComponent(item.id)}/confirm`, { method: 'POST', body: { answer } });
			showToast('答案已确认并写入题库');
			state.answerAttemptPage = Math.min(state.answerAttemptPage, Math.max(1, Math.ceil((state.answerAttemptTotal - 1) / ANSWER_ATTEMPT_PAGE_SIZE)));
			await loadAnswerAttempts();
		} catch (error) {
			showToast(error.message || '确认入库失败', true);
		} finally {
			if (confirm.isConnected) setButtonLoading(confirm, false, '确认并入库');
		}
	});
	actions.append(form);
	article.append(actions);
	return article;
}

function createAnswerAttemptAnswer(label, value, detail, detailType = 'source') {
	const block = document.createElement('div');
	block.className = 'answer-attempt-answer';
	const heading = document.createElement('span');
	heading.textContent = label;
	const answer = document.createElement('strong');
	answer.textContent = formatAnswerAttemptValue(value);
	block.append(heading, answer);
	if (detail !== null && detail !== undefined && detail !== '') {
		const metadata = document.createElement('small');
		metadata.textContent = detailType === 'confidence' ? formatAnswerAttemptConfidence(detail) : formatAnswerAttemptValue(detail);
		block.append(metadata);
	}
	return block;
}

function formatAnswerAttemptValue(value) {
	if (value === null || value === undefined || value === '') return '暂无';
	if (Array.isArray(value)) return value.map(formatAnswerAttemptValue).join('、');
	if (typeof value === 'object') {
		const label = value.label || value.text || value.answer || value.value;
		if (label !== undefined) return String(label);
		try { return JSON.stringify(value); } catch { return '[数据无法显示]'; }
	}
	return String(value);
}

function formatAnswerAttemptConfidence(value) {
	const confidence = Number(value);
	if (!Number.isFinite(confidence)) return '';
	return `置信度 ${Math.round(confidence <= 1 ? confidence * 100 : confidence)}%`;
}

function formatAnswerAttemptGuard(guard) {
	if (guard === null || guard === undefined || guard === false || guard === '') return '未触发';
	if (guard === true) return '已触发';
	if (typeof guard === 'object') {
		return formatAnswerAttemptValue(guard.reason || guard.message || guard.label || guard.type || guard);
	}
	return String(guard);
}

function openImportJob(importId) {
	state.jobId = importId;
	localStorage.setItem(importJobStorageKey(state.apiBase), importId);
	elements.refreshJob.disabled = false;
	showPage('import');
	loadJob(importId);
}

function createReviewForm(item) {
	const form = document.createElement('form');
	form.className = 'review-form';
	const conflict = isResultConflict(item);
	let conflictConfirmation = null;
	appendImportMetadata(item, form);
	const questionField = createReviewField('题目', 'textarea', item.question);
	const answerField = createReviewField('确认答案', 'input', item.proposedAnswer || item.answer);
	form.append(questionField.label);
	appendImportOptions(form, item.options);
	form.append(answerField.label);
	const structure = document.createElement('details');
	structure.className = 'review-structure';
	const structureSummary = document.createElement('summary');
	structureSummary.textContent = '调整题型与选项';
	const typeField = createReviewField('题型', 'select', '');
	for (const type of ['single', 'multiple', 'judgement', 'completion', 'reader', 'fill']) {
		const option = document.createElement('option');
		option.value = type;
		option.textContent = formatType(type);
		typeField.control.append(option);
	}
	typeField.control.value = item.type || 'completion';
	const optionsField = createReviewField('选项（每行一项）', 'textarea', (item.options || []).join('\n'));
	structure.append(structureSummary, typeField.label, optionsField.label);
	form.append(structure);
	if (conflict && item.matchedQuestion) {
		const existing = document.createElement('div');
		existing.className = 'duplicate-match conflict';
		const copy = document.createElement('div');
		const title = document.createElement('strong');
		title.textContent = '题库已有答案';
		const answer = document.createElement('span');
		answer.textContent = formatAnswer(item.matchedQuestion) || '待补充';
		copy.append(title, answer);
		existing.append(copy);
		if (item.matchedQuestion.id) {
			const inspect = document.createElement('button');
			inspect.className = 'secondary-button';
			inspect.type = 'button';
			inspect.textContent = '查询原题';
			inspect.addEventListener('click', () => inspectExistingQuestion(item.matchedQuestion));
			existing.append(inspect);
		}
		form.append(existing);
	}
	const reviewIssues = getResultWarnings(item);
	if (isResultConflict(item)) reviewIssues.unshift('识别答案与题库已有答案冲突，请核对来源后再确认。');
	const compactProposedAnswer = String(item.proposedAnswer || item.answer || '').replace(/[\s,，、;；|]/g, '').toUpperCase();
	if (item.type === 'single' && /^[A-Z]{2,}$/.test(compactProposedAnswer) && !reviewIssues.some((issue) => /相邻行|串行/.test(issue))) {
		reviewIssues.unshift('单选题出现多个答案字母，可能误取了相邻行的答案；请同时核对题干和原图答案列。');
	}
	if (reviewIssues.length) {
		const issues = document.createElement('ul');
		issues.className = 'review-issues';
		for (const issue of reviewIssues) {
			const row = document.createElement('li');
			row.textContent = issue;
			issues.append(row);
		}
		form.append(issues);
	}
	if (conflict) {
		const replacement = document.createElement('label');
		replacement.className = 'check-row conflict-confirmation';
		conflictConfirmation = document.createElement('input');
		conflictConfirmation.type = 'checkbox';
		conflictConfirmation.required = true;
		conflictConfirmation.name = 'conflictResolution';
		conflictConfirmation.value = 'replace';
		const replacementText = document.createElement('span');
		replacementText.textContent = '我已核对，确认用本次答案替换题库答案';
		replacement.append(conflictConfirmation, replacementText);
		form.append(replacement);
	}
	const actions = document.createElement('div');
	actions.className = 'review-actions';
	const confirm = document.createElement('button');
	confirm.className = 'primary-button';
	confirm.type = 'submit';
	const confirmLabel = conflict ? '确认替换答案' : '确认并入库';
	confirm.textContent = confirmLabel;
	confirm.disabled = conflict;
	if (conflictConfirmation) {
		confirm.classList.add('danger-button');
		conflictConfirmation.addEventListener('change', () => {
			confirm.disabled = !conflictConfirmation.checked;
		});
	}
	actions.append(confirm);
	form.append(actions);
	form.addEventListener('submit', async (event) => {
		event.preventDefault();
		if (conflictConfirmation && !conflictConfirmation.checked) {
			conflictConfirmation.reportValidity();
			return;
		}
		setButtonLoading(confirm, true, '正在入库');
		try {
			const importId = item.importId || state.jobId;
			const body = { resultId: item.id, question: {
				question: questionField.control.value.trim(), answer: answerField.control.value.trim(), type: typeField.control.value,
				options: optionsField.control.value.split(/\r?\n/).map((value) => value.trim()).filter(Boolean)
			} };
			if (conflictConfirmation?.checked) body.conflictResolution = 'replace';
			const response = await api(`/api/imports/${importId}/review`, {
				method: 'POST',
				body
			});
			if (item.importId) {
				if (state.jobId === importId) {
					state.importResults = response.results;
					state.importResultPage = 1;
					renderJob(response.import);
					renderImportResults();
				}
				await Promise.all([loadPendingReviews(), loadHealth(true)]);
			} else {
				state.importResults = response.results;
				state.importResultPage = 1;
				if (response.results.summary.pendingReview === 0) state.resultFilter = 'saved';
				renderJob(response.import);
				renderImportResults();
				await Promise.all([loadHealth(true), loadPendingReviewCount()]);
			}
			showToast('已确认并写入题库');
		} catch (error) {
			setButtonLoading(confirm, false, confirmLabel);
			confirm.disabled = Boolean(conflictConfirmation && !conflictConfirmation.checked);
			showToast(error.message, true);
		}
	});
	return form;
}

function createReviewField(labelText, controlType, value) {
	const label = document.createElement('label');
	label.className = 'review-field';
	const title = document.createElement('span');
	title.textContent = labelText;
	const control = document.createElement(controlType);
	control.value = value || '';
	if (controlType === 'textarea') control.rows = 3;
	label.append(title, control);
	return { label, control };
}

function isResultConflict(item) {
	const source = getResultSourceObject(item);
	return ['conflict', 'answer_conflict'].includes(String(item?.status || '').toLowerCase()) || Boolean(item?.answerConflict || item?.conflict || item?.validation?.conflict || source.conflict);
}

function getResultSourceObject(item) {
	return item?.source && typeof item.source === 'object' && !Array.isArray(item.source) ? item.source : {};
}

function getResultAnswerSource(item) {
	const source = getResultSourceObject(item);
	const value = String(item?.answerSource || item?.answerProvenance || source.answerSource || source.answerProvenance || (typeof item?.source === 'string' ? item.source : '')).toLowerCase();
	if (['document', 'document_column', 'document_answer', 'source', 'original'].includes(value)) return 'document';
	if (['ai', 'ai_generated', 'model', 'model_generated', 'vision', 'image-ai'].includes(value)) return 'ai';
	if (['manual', 'manual_confirmation', 'image-confirmed'].includes(value)) return 'manual';
	if (value === 'unknown' || !value) return 'unknown';
	return 'other';
}

function formatResultAnswerSource(value) {
	return { document: '原文答案', ai: 'AI 生成', manual: '人工确认', unknown: '答案来源未确定', other: '其他来源' }[value] || '答案来源未确定';
}

function formatResultLocator(value) {
	if (typeof value === 'string') return value.trim().slice(0, 300);
	if (!value || typeof value !== 'object' || Array.isArray(value)) return '';
	if (typeof value.display === 'string' && value.display.trim()) return value.display.trim().slice(0, 300);
	const parts = [];
	const sheet = value.sheetName || value.sheet;
	if (sheet) parts.push(String(sheet));
	const cellRange = value.cellRange || value.range || value.cells;
	if (cellRange) parts.push(String(cellRange));
	const paragraph = value.paragraphIndex ?? value.paragraph;
	if (paragraph !== undefined && paragraph !== null && paragraph !== '') parts.push(`段落 ${paragraph}`);
	const table = value.tableIndex ?? value.table;
	const row = value.rowNumber ?? value.rowIndex ?? value.row ?? value.sourceRow;
	const cell = value.cellAddress || value.cell;
	if (table !== undefined && table !== null && table !== '') parts.push(`表格 ${table}`);
	if (row !== undefined && row !== null && row !== '') parts.push(`第 ${row} 行`);
	if (cell && !cellRange) parts.push(String(cell));
	const region = value.regionIndex ?? value.imageRegion ?? value.region;
	if (region !== undefined && region !== null && region !== '') parts.push(`图片区域 ${Number.isFinite(Number(region)) ? Number(region) + 1 : region}`);
	const anchor = value.anchor;
	if (anchor) parts.push(`锚点 ${anchor}`);
	return parts.join(' · ').slice(0, 300);
}

function getResultWarnings(item) {
	const source = getResultSourceObject(item);
	const values = [
		...(Array.isArray(item?.warnings) ? item.warnings : []),
		...(Array.isArray(source.warnings) ? source.warnings : []),
		...(Array.isArray(item?.validation?.warnings) ? item.validation.warnings : []),
		...(Array.isArray(item?.validation?.issues) ? item.validation.issues : [])
	];
	return [...new Set(values.map((value) => String(value || '').trim()).filter(Boolean))].slice(0, 12);
}

function appendImportMetadata(item, container, options = {}) {
	const source = getResultSourceObject(item);
	const sourceFile = item?.file && typeof item.file === 'object' ? item.file : source.file && typeof source.file === 'object' ? source.file : {};
	const sourceName = String(
		item?.sourceFileName || item?.fileName || item?.originalName || source.fileName || source.originalName || source.name || source.filename || sourceFile.originalName || sourceFile.name || ''
	).trim();
	const locator = formatResultLocator(item?.sourceLocator || item?.locator || item?.sourcePosition || source.locator || source.position || source.fileLocator || sourceFile.locator);
	const answerSource = getResultAnswerSource(item);
	const evidenceValue = item?.evidence ?? item?.rawEvidence ?? source.evidence ?? source.rawEvidence;
	const answerEvidence = String(item?.answerEvidence || source.answerEvidence || '').trim().slice(0, 4000);
	let evidence = '';
	if (typeof evidenceValue === 'string') evidence = evidenceValue.trim().slice(0, 1200);
	else if (evidenceValue && typeof evidenceValue === 'object') {
		try {
			evidence = JSON.stringify(evidenceValue).slice(0, 1200);
		} catch {
			evidence = '';
		}
	}
	const hasAnswerSource = item?.answerSource !== undefined || item?.answerProvenance !== undefined || source.answerSource !== undefined || source.answerProvenance !== undefined;
	if (!sourceName && !locator && !hasAnswerSource && !evidence) return;
	const block = document.createElement('div');
	block.className = 'import-source-meta';
	if (sourceName || locator) {
		const location = document.createElement('p');
		const encoding = source.encoding || sourceFile.encoding;
		const kind = String(source.fileKind || sourceFile.kind || '').toLowerCase();
		const fileDetails = [
			{ docx: 'DOCX', xlsx: 'XLSX', csv: 'CSV', image: '图片' }[kind] || '',
			encoding ? `编码 ${String(encoding)}` : ''
		].filter(Boolean);
		location.textContent = [sourceName, locator, ...fileDetails].filter(Boolean).join(' · ');
		block.append(location);
	}
	const answerLabel = document.createElement('span');
	answerLabel.className = `answer-source ${answerSource}`;
	answerLabel.textContent = formatResultAnswerSource(answerSource);
	block.append(answerLabel);
	if (options.includeWarnings) appendImportWarnings(item, block);
	if (evidence || answerEvidence) {
		const details = document.createElement('details');
		details.className = 'source-evidence';
		const summary = document.createElement('summary');
		summary.textContent = '查看原文依据';
		const excerpt = document.createElement('p');
		excerpt.textContent = evidence;
		details.append(summary, excerpt);
		if (answerEvidence && !evidence.includes(answerEvidence)) {
			const answerExcerpt = document.createElement('p');
			answerExcerpt.textContent = `答案原文：${answerEvidence}`;
			details.append(answerExcerpt);
		}
		block.append(details);
	}
	container.append(block);
}

function appendImportWarnings(item, container) {
	const warnings = getResultWarnings(item);
	if (isResultConflict(item)) warnings.unshift('与题库现有答案冲突');
	if (!warnings.length) return;
	const list = document.createElement('ul');
	list.className = 'review-issues import-source-warnings';
	for (const warning of [...new Set(warnings)].slice(0, 12)) {
		const row = document.createElement('li');
		row.textContent = warning;
		list.append(row);
	}
	container.append(list);
}

function createReadOnlyImportResult(item) {
	const body = document.createElement('div');
	body.className = 'import-result-body';
	appendImportMetadata(item, body, { includeWarnings: true });
	const question = document.createElement('p');
	question.className = 'import-result-question';
	question.textContent = item.question;
	body.append(question);
	appendImportOptions(body, item.options);
	const answer = document.createElement('p');
	answer.className = 'import-result-answer';
	answer.textContent = `识别答案：${item.answer || item.proposedAnswer || '未提供'}`;
	body.append(answer);
	if ((item.status === 'duplicate' || isResultConflict(item)) && item.matchedQuestion) {
		const matched = document.createElement('div');
		matched.className = 'duplicate-match';
		const copy = document.createElement('div');
		const title = document.createElement('strong');
		title.textContent = isResultConflict(item) ? '答案冲突：数据库已有题目' : '数据库已有题目';
		const storedAnswer = document.createElement('span');
		storedAnswer.textContent = `现有答案：${formatAnswer(item.matchedQuestion) || '待补充'}`;
		copy.append(title, storedAnswer);
		matched.append(copy);
		if (item.matchedQuestion.id) {
			const inspect = document.createElement('button');
			inspect.className = 'secondary-button';
			inspect.type = 'button';
			inspect.textContent = '查询原题';
			inspect.addEventListener('click', () => inspectExistingQuestion(item.matchedQuestion));
			matched.append(inspect);
		}
		body.append(matched);
	}
	return body;
}

function appendImportOptions(container, options) {
	if (!Array.isArray(options) || !options.length) return;
	const list = document.createElement('ol');
	list.className = 'import-result-options';
	for (const option of options) {
		const row = document.createElement('li');
		row.textContent = option;
		list.append(row);
	}
	container.append(list);
}

function inspectExistingQuestion(question) {
	showPage('search');
	elements.searchInput.value = question.question;
	elements.searchForm.requestSubmit();
}

function createJobButton(iconName, label) {
	const button = document.createElement('button');
	button.className = 'secondary-button';
	button.type = 'button';
	const icon = document.createElement('img');
	icon.src = `/icons/${iconName}`;
	icon.alt = '';
	button.append(icon, document.createTextNode(label));
	return button;
}

async function cancelImport(id, button) {
	if (!window.confirm('取消后会保留已完成区域和已入库题目，确定取消当前任务吗？')) return;
	setButtonLoading(button, true, '取消中');
	try {
		const job = await api(`/api/imports/${id}/cancel`, { method: 'POST' });
		clearInterval(state.pollTimer);
		const hasResults = await loadImportResults(job.id);
		renderJob(job, { hasResults });
		showToast('任务已取消，已完成结果已保留');
	} catch (error) {
		setButtonLoading(button, false, '取消任务');
		showToast(error.message, true);
	}
}

async function resumeImport(id, button) {
	setButtonLoading(button, true, '排队中');
	try {
		await api(`/api/imports/${id}/process`, { method: 'POST' });
		state.jobId = id;
		localStorage.setItem(importJobStorageKey(state.apiBase), id);
		await loadJob(id);
		startJobPolling();
		showToast('将从未完成区域继续识别');
	} catch (error) {
		setButtonLoading(button, false, '继续未完成区域');
		showToast(error.message, true);
	}
}

function renderUploadProgress(loaded, total, fileCount, startedAt, files = []) {
	const safeTotal = Math.max(1, Number(total) || 1);
	renderJob({
		id: 'uploading',
		status: 'uploading',
		fileCount,
		questionCount: 0,
		files: files.map((item) => ({
			originalName: item.file.name,
			kind: item.kind,
			sizeBytes: item.file.size,
			status: 'uploading'
		})),
		createdAt: startedAt,
		updatedAt: new Date().toISOString(),
		progress: {
			stage: 'uploading',
			completed: Math.min(Number(loaded) || 0, safeTotal),
			total: safeTotal,
			percent: Math.min(100, Math.round(((Number(loaded) || 0) / safeTotal) * 100)),
			message: `${formatBytes(Number(loaded) || 0)} / ${formatBytes(safeTotal)}`
		}
	});
}

function createJobProgress(job, active) {
	const data = job.progress || { stage: job.status, completed: 0, total: 0, percent: 0, message: '' };
	const percent = Math.max(0, Math.min(100, Number(data.percent) || 0));
	const wrapper = document.createElement('div');
	wrapper.className = `job-progress${active ? ' active' : ''}${active && percent === 0 ? ' indeterminate' : ''}`;
	const copy = document.createElement('div');
	copy.className = 'job-progress-copy';
	const stage = document.createElement('strong');
	stage.textContent = formatProgressStage(data.stage);
	const value = document.createElement('span');
	value.textContent = `${percent}%`;
	copy.append(stage, value);
	const track = document.createElement('div');
	track.className = 'job-progress-track';
	track.setAttribute('role', 'progressbar');
	track.setAttribute('aria-label', formatProgressStage(data.stage));
	track.setAttribute('aria-valuemin', '0');
	track.setAttribute('aria-valuemax', '100');
	track.setAttribute('aria-valuenow', String(percent));
	const fill = document.createElement('span');
	fill.className = 'job-progress-fill';
	fill.style.width = `${percent}%`;
	track.append(fill);
	const detail = document.createElement('p');
	detail.className = 'job-progress-detail';
	detail.textContent = data.message || formatProgressDetail(data);
	wrapper.append(copy, track, detail);
	return wrapper;
}

function formatProgressDetail(progress) {
	if (progress.total > 0) return `已完成 ${progress.completed}/${progress.total}`;
	return '正在等待任务开始';
}

function uploadImport(form, onProgress) {
	return new Promise((resolve, reject) => {
		const endpoint = `${state.apiBase}/api/imports`;
		const request = new XMLHttpRequest();
		request.open('POST', endpoint);
		if (state.apiToken) request.setRequestHeader('Authorization', `Bearer ${state.apiToken}`);
		request.upload.addEventListener('progress', (event) => onProgress(event.loaded, event.lengthComputable ? event.total : 0));
		request.addEventListener('error', () => reject(new Error('文件上传失败，请检查服务器连接')));
		request.addEventListener('abort', () => reject(new Error('文件上传已取消')));
		request.addEventListener('load', () => {
			let data;
			try { data = request.responseText ? JSON.parse(request.responseText) : null; } catch { data = null; }
			if (request.status >= 200 && request.status < 300) {
				resolve(data);
				return;
			}
			if (request.status === 401) openTokenDialog();
			reject(new Error(data?.error || `上传失败：${request.status || '服务器无响应'}`));
		});
		request.send(form);
	});
}

function bindModelForm() {
	elements.providerPreset.addEventListener('change', () => {
		const preset = providerPresets[elements.providerPreset.value];
		if (!preset) return;
		elements.baseURL.value = preset.baseURL;
		elements.modelName.value = preset.model;
		markSettingsDirty();
	});
	elements.visionEnabled.addEventListener('change', syncVisionFields);
	elements.reuseTextConfig.addEventListener('change', syncVisionFields);
	elements.minConfidence.addEventListener('input', () => {
		elements.confidenceOutput.textContent = `${Math.round(Number(elements.minConfidence.value) * 100)}%`;
		markSettingsDirty();
	});
	elements.modelForm.addEventListener('input', markSettingsDirty);
	elements.modelForm.addEventListener('submit', saveModelSettings);
	document.querySelectorAll('[data-reveal]').forEach((button) => button.addEventListener('click', () => toggleSecret(button)));
	document.querySelector('#test-text').addEventListener('click', (event) => testConnection('text', event.currentTarget));
	document.querySelector('#test-vision').addEventListener('click', (event) => testConnection('vision', event.currentTarget));
	document.querySelector('#fetch-text-models').addEventListener('click', (event) => fetchModels('text', event.currentTarget));
	document.querySelector('#fetch-vision-models').addEventListener('click', (event) => fetchModels('vision', event.currentTarget));
	for (const mode of ['text', 'vision']) {
		const parts = getModelPickerParts(mode);
		parts.picker.addEventListener('toggle', () => {
			if (!parts.picker.open) resetPendingModel(mode);
		});
		parts.input.addEventListener('input', () => refreshModelOptionStates(mode));
		parts.apply.addEventListener('click', () => applyPendingModel(mode));
	}
}

async function loadModelSettings() {
	if (isNativeApp() && !state.apiBase) {
		setModelServiceUnavailable();
		return false;
	}
	try {
		const settings = await api('/api/settings/model');
		state.settings = settings;
		fillModelForm(settings);
		return true;
	} catch (error) {
		elements.saveState.textContent = error.message;
		return false;
	}
}

function fillModelForm(settings) {
	elements.baseURL.value = settings.baseURL || '';
	elements.modelName.value = settings.model || '';
	setSecretState(elements.apiKey, Boolean(settings.apiKey));
	elements.visionEnabled.checked = Boolean(settings.autoVisionEnabled);
	elements.visionBaseURL.value = settings.visionBaseURL || '';
	elements.visionModel.value = settings.visionModel || '';
	setSecretState(elements.visionApiKey, Boolean(settings.visionApiKey));
	elements.reuseTextConfig.checked = !settings.visionBaseURL && !settings.visionApiKey;
	elements.minConfidence.value = String(settings.minConfidence ?? 0.75);
	elements.confidenceOutput.textContent = `${Math.round(Number(elements.minConfidence.value) * 100)}%`;
	elements.blockLowConfidence.checked = Boolean(settings.blockLowConfidence);
	elements.textConfigState.textContent = settings.textConfigured ? '已配置' : '未完成';
	elements.visionConfigState.textContent = settings.visionConfigured ? '已配置' : '未完成';
	elements.saveState.textContent = '配置已同步';
	syncVisionFields();
	refreshModelOptionStates('text');
	refreshModelOptionStates('vision');
}

function setSecretState(input, configured) {
	input.value = '';
	input.dataset.hasSecret = configured ? 'true' : 'false';
	input.placeholder = configured ? '已安全保存' : input.id === 'api-key' ? 'sk-...' : '留空则使用文本模型密钥';
}

function collectSettings() {
	return {
		...(state.settings || {}),
		baseURL: elements.baseURL.value.trim(),
		apiKey: secretValue(elements.apiKey),
		model: elements.modelName.value.trim(),
		autoVisionEnabled: elements.visionEnabled.checked,
		visionBaseURL: elements.reuseTextConfig.checked ? '' : elements.visionBaseURL.value.trim(),
		visionApiKey: elements.reuseTextConfig.checked ? '' : secretValue(elements.visionApiKey),
		visionModel: elements.visionModel.value.trim(),
		minConfidence: Number(elements.minConfidence.value),
		blockLowConfidence: elements.blockLowConfidence.checked,
		accuracyGuardEnabled: true
	};
}

function secretValue(input) {
	return input.value.trim() || (input.dataset.hasSecret === 'true' ? '********' : '');
}

async function saveModelSettings(event) {
	event.preventDefault();
	const button = event.submitter;
	setButtonLoading(button, true, '保存中');
	try {
		const saved = await api('/api/settings/model', { method: 'POST', body: collectSettings() });
		state.settings = saved;
		fillModelForm(saved);
		showToast('模型配置已保存');
	} catch (error) {
		elements.saveState.textContent = error.message;
		showToast(error.message, true);
	} finally {
		setButtonLoading(button, false, '保存配置');
	}
}

async function testConnection(mode, button) {
	setButtonLoading(button, true, '测试中');
	const target = mode === 'vision' ? elements.visionConfigState : elements.textConfigState;
	try {
		const result = await api('/api/settings/model/test', { method: 'POST', body: { mode, settings: collectSettings() } });
		target.textContent = `连接正常 · ${result.elapsedMs} ms`;
		showToast(`${mode === 'vision' ? '视觉' : '文本'}模型连接正常`);
	} catch (error) {
		target.textContent = '连接失败';
		showToast(error.message, true);
	} finally {
		setButtonLoading(button, false, mode === 'vision' ? '测试视觉模型' : '测试');
	}
}

async function fetchModels(mode, button) {
	setIconLoading(button, true);
	try {
		const result = await api('/api/settings/model/models', { method: 'POST', body: { mode, settings: collectSettings() } });
		renderModelOptions(mode, result.models || []);
		showToast(`获取到 ${result.models?.length || 0} 个模型`);
	} catch (error) {
		showToast(error.message, true);
	} finally {
		setIconLoading(button, false);
	}
}

function renderModelOptions(mode, models) {
	const parts = getModelPickerParts(mode);
	const uniqueModels = [...new Set(models.map((model) => String(model || '').trim()).filter(Boolean))].slice(0, 80);
	modelPickerState[mode] = { models: uniqueModels, pending: '' };
	parts.container.replaceChildren();
	parts.count.textContent = uniqueModels.length + ' 个';
	parts.picker.hidden = uniqueModels.length === 0;
	parts.picker.open = false;
	parts.choice.textContent = '未选择';
	parts.apply.disabled = true;

	for (const model of uniqueModels) {
		const button = document.createElement('button');
		button.className = 'model-option';
		button.type = 'button';
		button.role = 'option';
		button.dataset.model = model;
		button.textContent = model;
		button.title = model;
		button.addEventListener('click', () => selectPendingModel(mode, model));
		parts.container.append(button);
	}
	refreshModelOptionStates(mode);
}

function getModelPickerParts(mode) {
	const vision = mode === 'vision';
	return {
		picker: vision ? elements.visionModelPicker : elements.textModelPicker,
		container: vision ? elements.visionModelOptions : elements.textModelOptions,
		count: vision ? elements.visionModelCount : elements.textModelCount,
		choice: vision ? elements.visionModelChoice : elements.textModelChoice,
		apply: vision ? elements.applyVisionModel : elements.applyTextModel,
		input: vision ? elements.visionModel : elements.modelName
	};
}

function selectPendingModel(mode, model) {
	const parts = getModelPickerParts(mode);
	modelPickerState[mode].pending = model;
	parts.choice.textContent = '待应用：' + model;
	parts.apply.disabled = false;
	refreshModelOptionStates(mode);
}

function applyPendingModel(mode) {
	const parts = getModelPickerParts(mode);
	const model = modelPickerState[mode].pending;
	if (!model) return;
	parts.input.value = model;
	markSettingsDirty();
	resetPendingModel(mode);
	parts.picker.open = false;
	showToast('已选择 ' + model);
}

function resetPendingModel(mode) {
	const parts = getModelPickerParts(mode);
	modelPickerState[mode].pending = '';
	parts.choice.textContent = '未选择';
	parts.apply.disabled = true;
	refreshModelOptionStates(mode);
}

function refreshModelOptionStates(mode) {
	const parts = getModelPickerParts(mode);
	const current = parts.input.value.trim();
	const pending = modelPickerState[mode].pending;
	for (const button of parts.container.querySelectorAll('.model-option')) {
		const selected = button.dataset.model === pending;
		button.classList.toggle('pending', selected);
		button.classList.toggle('current', !selected && button.dataset.model === current);
		button.setAttribute('aria-selected', selected ? 'true' : 'false');
	}
}

function syncVisionFields() {
	const enabled = elements.visionEnabled.checked;
	elements.visionFields.hidden = !enabled;
	const reuse = elements.reuseTextConfig.checked;
	elements.visionBaseURL.disabled = reuse;
	elements.visionApiKey.disabled = reuse;
}

function toggleSecret(button) {
	const input = document.querySelector(`#${button.dataset.reveal}`);
	input.type = input.type === 'password' ? 'text' : 'password';
	button.querySelector('img').src = input.type === 'password' ? '/icons/eye.svg' : '/icons/eye-off.svg';
}

function markSettingsDirty() {
	elements.saveState.textContent = '有未保存的修改';
}

function bindTokenDialog() {
	document.querySelector('#token-button').addEventListener('click', openTokenDialog);
	elements.useCurrentServer.addEventListener('click', useCurrentServer);
	document.querySelectorAll('#token-dialog [value="cancel"]').forEach((button) => {
		button.addEventListener('click', (event) => {
			event.preventDefault();
			elements.tokenDialog.close();
		});
	});
	elements.tokenForm.addEventListener('submit', async (event) => {
		event.preventDefault();
		const apiBase = normalizeApiBase(elements.apiBaseURL.value);
		if (apiBase && !/^https?:\/\//i.test(apiBase)) {
			showToast('服务器地址必须以 http:// 或 https:// 开头', true);
			return;
		}

		const serverChanged = apiBase !== state.apiBase;
		state.apiBase = apiBase;
		state.apiToken = elements.apiToken.value.trim();
		state.serverCompatibilityWarned = false;
		if (serverChanged) restoreImportForCurrentServer();
		if (state.apiBase) localStorage.setItem('questionBankApiBase', state.apiBase);
		else localStorage.removeItem('questionBankApiBase');
		if (state.apiToken) localStorage.setItem('questionBankApiToken', state.apiToken);
		else localStorage.removeItem('questionBankApiToken');
		syncOverlayConfiguration();
		if (!isNativeApp() || state.apiBase) {
			const online = await loadHealth(true);
			if (!online) {
				showToast('无法连接服务器，请检查地址、HTTPS 证书和反向代理', true);
				return;
			}
			if (!await loadModelSettings()) {
				showToast(elements.saveState.textContent || 'API Token 验证失败', true);
				return;
			}
			await Promise.all([loadPendingReviewCount(), loadAnswerAttemptCount()]);
			if (serverChanged && state.jobId) {
				const job = await loadJob(state.jobId);
				if (job && !isTerminalJob(job.status)) startJobPolling();
			}
			elements.tokenDialog.close();
			showToast('服务器连接成功');
		} else {
			setOnlineState(false, 0);
			setModelServiceUnavailable();
			elements.tokenDialog.close();
		}
	});
}

function openTokenDialog() {
	elements.apiBaseURL.value = state.apiBase;
	elements.apiToken.value = state.apiToken;
	elements.currentServerRow.hidden = isNativeApp();
	elements.currentServerOrigin.textContent = window.location.origin;
	if (!elements.tokenDialog.open) elements.tokenDialog.showModal();
}

async function useCurrentServer() {
	const serverChanged = Boolean(state.apiBase);
	state.apiBase = '';
	state.apiToken = '';
	state.serverCompatibilityWarned = false;
	if (serverChanged) restoreImportForCurrentServer();
	localStorage.removeItem('questionBankApiBase');
	localStorage.removeItem('questionBankApiToken');
	elements.apiBaseURL.value = '';
	elements.apiToken.value = '';
	if (!await loadHealth(true)) {
		showToast('当前网页的本地服务未运行，请先启动本地测试服务', true);
		return;
	}
	await loadModelSettings();
	await Promise.all([loadPendingReviewCount(), loadAnswerAttemptCount()]);
	elements.tokenDialog.close();
	showToast('已切换到当前本地服务器');
}

function restoreImportForCurrentServer() {
	clearInterval(state.pollTimer);
	state.importResults = null;
	state.importResultPage = 1;
	state.pendingReviewPage = 1;
	state.answerAttemptPage = 1;
	updateAnswerAttemptCount(0);
	updatePendingReviewCount(0);
	state.libraryPage = 1;
	elements.importResultsSection.hidden = true;
	elements.libraryPagination.hidden = true;
	state.jobId = localStorage.getItem(importJobStorageKey(state.apiBase));
	elements.refreshJob.disabled = !state.jobId;
	if (state.jobId) return;
	elements.jobUpdated.textContent = '暂无任务';
	renderEmpty(elements.jobPanel, 'activity.svg', '暂无识别任务');
	elements.jobPanel.firstElementChild?.classList.add('compact');
}

function importJobStorageKey(apiBase) {
	const endpoint = normalizeApiBase(apiBase) || window.location.origin;
	return `lastImportJobId:${endpoint}`;
}

function startHealthMonitoring() {
	clearInterval(state.healthTimer);
	state.healthTimer = setInterval(loadHealth, 10000);
	window.addEventListener('focus', () => loadHealth(true));
	document.addEventListener('visibilitychange', () => {
		if (document.visibilityState === 'visible') loadHealth(true);
	});
}

async function loadHealth(force = false) {
	if (isNativeApp() && !state.apiBase) {
		state.healthController?.abort();
		state.healthController = null;
		setOnlineState(false, 0);
		return false;
	}
	if (state.healthController && !force) return state.serverOnline;
	state.healthController?.abort();
	const controller = new AbortController();
	state.healthController = controller;
	const timeout = setTimeout(() => controller.abort(), 5000);
	try {
		const health = await api('/health', { skipTokenPrompt: true, signal: controller.signal });
		if (state.healthController !== controller) return;
		setOnlineState(true, health.questions);
		state.importLimits = health.importLimits || {};
		const compatible = health.capabilities?.visionTimeoutDisabled
			&& health.capabilities?.resumableRegions
			&& health.capabilities?.importReviewResults
			&& health.capabilities?.pendingReviewMenu
			&& health.capabilities?.questionBankClear
			&& health.capabilities?.documentImports
			&& health.capabilities?.answerRecovery;
		if (state.apiBase && !compatible && !state.serverCompatibilityWarned) {
			state.serverCompatibilityWarned = true;
			showToast('远程服务端版本过旧，请先部署最新版服务端', true);
		}
		return true;
	} catch {
		if (state.healthController !== controller) return;
		setOnlineState(false, 0);
		return false;
	} finally {
		clearTimeout(timeout);
		if (state.healthController === controller) state.healthController = null;
	}
}

function setOnlineState(online, serverCount) {
	state.serverOnline = online;
	const pillDot = elements.healthPill.querySelector('.status-dot');
	const pillText = elements.healthPill.querySelector('span:last-child');
	pillDot.className = 'status-dot ' + (online ? 'online' : 'error');
	pillText.textContent = online ? '服务器在线' : '服务器离线';
	elements.sidebarDot.className = 'status-dot ' + (online ? 'online' : 'error');
	elements.sidebarStatus.textContent = online ? '服务器数据库' : '服务器未连接';
	elements.serverState.textContent = online ? formatServerLocation() : '等待服务器连接';
	updateServerCount(online ? serverCount : 0);
}

function formatServerLocation() {
	try {
		const endpoint = new URL(state.apiBase || window.location.origin);
		return `${state.apiBase ? '服务地址' : '当前网页'} · ${endpoint.host}`;
	} catch {
		return 'SQLite 服务端';
	}
}

async function api(url, options = {}) {
	if (isNativeApp() && !state.apiBase && !url.startsWith('http://') && !url.startsWith('https://')) {
		throw new Error('请先连接识别服务');
	}
	const headers = new Headers(options.headers || {});
	if (state.apiToken && url.startsWith('/api/')) headers.set('Authorization', `Bearer ${state.apiToken}`);
	let body = options.body;
	if (body && !(body instanceof FormData)) {
		headers.set('Content-Type', 'application/json');
		body = JSON.stringify(body);
	}
	const endpoint = /^https?:\/\//i.test(url) ? url : `${state.apiBase}${url}`;
	const response = await fetch(endpoint, { method: options.method || 'GET', headers, body, signal: options.signal });
	const text = await response.text();
	let data = null;
	try { data = text ? JSON.parse(text) : null; } catch { data = { error: text || `HTTP ${response.status}` }; }
	if (!response.ok) {
		if (response.status === 401 && !options.skipTokenPrompt) openTokenDialog();
		throw new Error(data?.error || `请求失败：${response.status}`);
	}
	return data;
}

function normalizeApiBase(value) {
	return String(value || '').trim().replace(/\/+$/, '');
}

function isNativeApp() {
	return Boolean(window.Capacitor?.isNativePlatform?.());
}

function bindLibrary() {
	elements.libraryPageSize.value = String(state.libraryPageSize);
	elements.refreshLibrary.addEventListener('click', async () => {
		setButtonLoading(elements.refreshLibrary, true, '刷新中');
		await Promise.all([loadHealth(), loadLibrary()]);
		setButtonLoading(elements.refreshLibrary, false, '刷新题库');
	});
	elements.clearLibrary.addEventListener('click', clearQuestionBank);
	elements.libraryPageSize.addEventListener('change', async () => {
		state.libraryPageSize = normalizeLibraryPageSize(elements.libraryPageSize.value);
		state.libraryPage = 1;
		localStorage.setItem('questionBankLibraryPageSize', String(state.libraryPageSize));
		await loadLibrary();
	});
	elements.libraryPrevious.addEventListener('click', async () => {
		if (state.libraryPage <= 1) return;
		state.libraryPage -= 1;
		await loadLibrary();
		elements.libraryList.scrollIntoView({ behavior: 'smooth', block: 'start' });
	});
	elements.libraryNext.addEventListener('click', async () => {
		state.libraryPage += 1;
		await loadLibrary();
		elements.libraryList.scrollIntoView({ behavior: 'smooth', block: 'start' });
	});
}

async function loadLibrary() {
	if (isNativeApp() && !state.apiBase) {
		updateServerCount(0);
		elements.libraryPagination.hidden = true;
		renderEmpty(elements.libraryList, 'plug-zap.svg', '请先连接服务器');
		return;
	}
	elements.libraryPrevious.disabled = true;
	elements.libraryNext.disabled = true;
	try {
		const offset = (state.libraryPage - 1) * state.libraryPageSize;
		const data = await api(`/api/questions?limit=${state.libraryPageSize}&offset=${offset}`);
		const pageCount = Math.max(1, Math.ceil(Number(data.total || 0) / state.libraryPageSize));
		if (state.libraryPage > pageCount) {
			state.libraryPage = pageCount;
			await loadLibrary();
			return;
		}
		updateServerCount(data.total);
		renderLibraryItems(data.items || []);
		updatePagination(
			elements.libraryPagination,
			elements.libraryPrevious,
			elements.libraryNext,
			elements.libraryPageLabel,
			state.libraryPage,
			pageCount,
			Number(data.total || 0)
		);
	} catch (error) {
		elements.libraryPagination.hidden = true;
		renderEmpty(elements.libraryList, 'triangle-alert.svg', error.message);
	}
}

function renderLibraryItems(items) {
	elements.libraryList.replaceChildren();
	if (!items.length) {
		renderEmpty(elements.libraryList, 'database.svg', '服务器题库为空');
		return;
	}
	for (const item of items) {
		const article = document.createElement('article');
		article.className = 'library-item';
		const top = document.createElement('div');
		top.className = 'result-topline';
		const meta = document.createElement('div');
		const type = document.createElement('span');
		type.className = 'result-type';
		type.textContent = formatType(item.type);
		const time = document.createElement('span');
		time.className = 'result-score';
		time.textContent = formatDate(item.updatedAt);
		meta.append(type, time);
		const remove = document.createElement('button');
		remove.className = 'remove-file library-delete';
		remove.type = 'button';
		remove.title = '从服务器删除题目';
		const icon = document.createElement('img');
		icon.src = '/icons/trash-2.svg';
		icon.alt = '';
		remove.append(icon);
		remove.addEventListener('click', () => deleteServerQuestion(item.id));
		top.append(meta, remove);
		const question = document.createElement('p');
		question.className = 'result-question';
		question.textContent = item.question;
		const answer = document.createElement('div');
		answer.className = 'result-answer';
		answer.textContent = item.answer ? '答案：' + formatAnswer(item) : '答案待确认';
		article.append(top, question, answer);
		elements.libraryList.append(article);
	}
}

async function deleteServerQuestion(id) {
	if (!window.confirm('确定从服务器数据库删除这道题吗？')) return;
	try {
		const result = await api('/api/questions/' + id, { method: 'DELETE' });
		updateServerCount(result.count);
		state.libraryPage = Math.min(state.libraryPage, Math.max(1, Math.ceil(result.count / state.libraryPageSize)));
		await loadLibrary();
		showToast('题目已从服务器删除');
	} catch (error) {
		showToast(error.message, true);
	}
}

function renderEmpty(container, iconName, text, loading = false) {
	container.replaceChildren();
	const empty = document.createElement('div');
	empty.className = `empty-state${loading ? ' loading' : ''}`;
	const icon = document.createElement('img');
	icon.src = `/icons/${iconName}`;
	icon.alt = '';
	const label = document.createElement('strong');
	label.textContent = text;
	empty.append(icon, label);
	container.append(empty);
}

function createMetric(value, label) {
	const metric = document.createElement('div');
	metric.className = 'job-metric';
	const strong = document.createElement('strong');
	strong.textContent = String(value || 0);
	const span = document.createElement('span');
	span.textContent = label;
	metric.append(strong, span);
	return metric;
}

function setButtonLoading(button, loading, label) {
	if (!button) return;
	button.disabled = loading;
	button.classList.toggle('loading', loading);
	const textNode = [...button.childNodes].find((node) => node.nodeType === Node.TEXT_NODE);
	if (textNode) textNode.textContent = label;
}

function setIconLoading(button, loading) {
	button.disabled = loading;
	button.classList.toggle('loading', loading);
}

let toastTimer;
function showToast(message, error = false) {
	clearTimeout(toastTimer);
	elements.toast.textContent = message;
	elements.toast.className = `toast visible${error ? ' error' : ''}`;
	toastTimer = setTimeout(() => { elements.toast.className = 'toast'; }, 3200);
}

function formatAnswer(item) {
	const answer = String(item.answer || '').trim();
	const options = Array.isArray(item.options) ? item.options.map((option) => String(option || '').trim()) : [];
	const compact = answer.replace(/[\s,，、;；|]+/g, '').toUpperCase();
	if (!options.length || !/^[A-Z]+$/.test(compact)) return answer;
	const selected = [...compact].map((letter) => {
		const index = letter.charCodeAt(0) - 65;
		return index >= 0 && index < options.length && options[index] ? letter + '. ' + options[index] : '';
	}).filter(Boolean);
	return selected.length === compact.length ? answer + ' · ' + selected.join('；') : answer;
}

function formatType(type) {
	return { single: '单选题', multiple: '多选题', judgement: '判断题', completion: '填空题', reader: '阅读理解', fill: '完形填空' }[type] || '题目';
}

function formatJobStatus(status) {
	return {
		uploading: '上传中', queued: '等待处理', pending_ocr: '等待处理', validating: '检查文件', extracting: '解析中',
		processing: '处理中', recognizing: '识别中', completed: '已完成', failed: '失败', partial_failed: '部分失败',
		canceled: '已取消', needs_review: '待确认', waiting_configuration: '等待模型配置'
	}[status] || status;
}

async function clearQuestionBank() {
	if (state.serverCount <= 0) return;
	const confirmation = window.prompt(`将永久删除服务器中的 ${state.serverCount} 道题，导入任务和待确认题会保留。请输入“清空题库”确认：`);
	if (confirmation === null) return;
	if (confirmation.trim() !== '清空题库') {
		showToast('确认文字不正确，未删除题库', true);
		return;
	}
	setButtonLoading(elements.clearLibrary, true, '清空中');
	try {
		const result = await api('/api/questions', { method: 'DELETE' });
		state.libraryPage = 1;
		updateServerCount(result.count);
		await loadLibrary();
		showToast(`已删除 ${result.deleted} 道题，导入记录仍保留`);
	} catch (error) {
		showToast(error.message, true);
	} finally {
		setButtonLoading(elements.clearLibrary, false, '清空题库');
		elements.clearLibrary.disabled = state.serverCount === 0;
	}
}

function normalizeLibraryPageSize(value) {
	const size = Number.parseInt(value, 10);
	return LIBRARY_PAGE_SIZES.includes(size) ? size : 20;
}

function updatePagination(container, previous, next, label, page, pageCount, total) {
	container.hidden = total === 0 || pageCount <= 1;
	previous.disabled = page <= 1;
	next.disabled = page >= pageCount;
	label.textContent = `第 ${page} / ${pageCount} 页 · 共 ${total} 条`;
}

function formatApiHost(apiBase) {
	try {
		return new URL(apiBase).host;
	} catch {
		return '';
	}
}

function formatJobError(message) {
	const text = String(message || '');
	if (/operation was aborted due to timeout|aborted.*timeout/i.test(text)) {
		return '远程服务端仍在使用旧版总超时配置，请先部署最新版服务端，再点击“继续未完成区域”';
	}
	return text;
}

function formatProgressStage(stage) {
	return {
		uploading: '上传文件',
		receiving: '接收文件',
		queued: '等待处理',
		validating: '检查文件',
		extracting: '解析文件',
		preprocessing: '优化图片',
		recognizing: '视觉识别',
		validating_results: '校验识别结果',
		review: '等待确认',
		saving: '校验入库',
		completed: '处理完成',
		failed: '处理失败',
		partial_failed: '部分文件处理失败',
		canceled: '任务已取消',
		waiting_configuration: '等待模型配置'
	}[stage] || '处理任务';
}

function isTerminalJob(status) {
	return ['completed', 'failed', 'partial_failed', 'canceled', 'needs_review', 'waiting_configuration'].includes(status);
}

function formatBytes(bytes) {
	if (!bytes) return '0 B';
	if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
	return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

function formatDuration(milliseconds) {
	if (!Number.isFinite(milliseconds) || milliseconds < 0) return '0 秒';
	const seconds = Math.floor(milliseconds / 1000);
	if (seconds < 60) return `${seconds} 秒`;
	const minutes = Math.floor(seconds / 60);
	return `${minutes} 分 ${String(seconds % 60).padStart(2, '0')} 秒`;
}

function formatDate(value) {
	const date = new Date(value);
	return Number.isNaN(date.getTime()) ? '--' : date.toLocaleDateString('zh-CN', { month: '2-digit', day: '2-digit' });
}

function formatTime(value) {
	const date = new Date(value);
	return Number.isNaN(date.getTime()) ? '--' : date.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' });
}

// ---- 前端 OTA 更新（@capgo/capacitor-updater）----
// 只更新打包进 APK 的前端 web 层；后端逻辑在服务器上，不经过手机。
// 下载后用服务端提供的 sha256 校验，防止传输途中被篡改。
const UPDATE_IGNORE_KEY = 'questionBankIgnoredUpdate';
let updatePendingLatest = null;
let updateInProgress = false;

function getUpdaterPlugin() {
	return window.Capacitor?.Plugins?.CapacitorUpdater || null;
}

// capgo 要求启动后尽快调用 notifyAppReady()，否则会在 appReadyTimeout（默认 10 秒）
// 内判定本次更新失败并自动回滚到上一个版本。必须在 initialize() 最前面、任何耗时的
// await 之前调用，避免服务器离线时被网络等待拖过超时窗口。fire-and-forget 即可。
function notifyUpdaterReady() {
	const updater = getUpdaterPlugin();
	if (!updater?.notifyAppReady) return;
	try {
		Promise.resolve(updater.notifyAppReady()).catch(() => {});
	} catch {
		/* 首次安装或内置包时无需处理 */
	}
}

async function initAppUpdate() {
	if (!isNativeApp()) {
		if (elements.appUpdate) elements.appUpdate.hidden = true;
		return;
	}
	if (elements.appUpdate) elements.appUpdate.hidden = false;
	const current = await readCurrentAppVersion();
	if (elements.appUpdateState) elements.appUpdateState.textContent = `当前版本 ${current}`;
	// 未连接服务器时无法查询更新，保留手动入口。
	if (!state.apiBase) return;
	await checkForUpdate({ manual: false });
}

function bindAppUpdate() {
	if (elements.checkUpdate) {
		elements.checkUpdate.addEventListener('click', () => checkForUpdate({ manual: true }));
	}
	if (elements.updateCancel) {
		elements.updateCancel.addEventListener('click', () => dismissUpdateDialog(true));
	}
	if (elements.updateDialogClose) {
		elements.updateDialogClose.addEventListener('click', () => dismissUpdateDialog(true));
	}
	if (elements.updateConfirm) {
		elements.updateConfirm.addEventListener('click', applyPendingUpdate);
	}
	// 从后台切回前台时再检查一次，便于你上传新版本后手机自动发现。
	document.addEventListener('visibilitychange', () => {
		if (document.visibilityState === 'visible' && isNativeApp() && state.apiBase && !updateInProgress) {
			checkForUpdate({ manual: false });
		}
	});
}

// 读取当前生效前端的版本号：原生环境下 version.json 来自本地激活的资源包，
// 浏览器环境下来自服务端静态资源，都能反映“现在用的是哪一版”。
async function readCurrentAppVersion() {
	try {
		const response = await fetch('version.json', { cache: 'no-store' });
		if (!response.ok) return '未知';
		const data = await response.json();
		return String(data.version || '未知');
	} catch {
		return '未知';
	}
}

async function checkForUpdate({ manual }) {
	if (!isNativeApp()) {
		if (manual) showToast('网页版无需更新，请更新服务器上的前端资源');
		return;
	}
	if (!state.apiBase) {
		if (manual) showToast('请先在识别服务中填写服务器地址', true);
		return;
	}
	if (updateInProgress) return;
	if (manual) setButtonLoading(elements.checkUpdate, true, '检查中');
	try {
		const [current, latest] = await Promise.all([
			readCurrentAppVersion(),
			api('/api/app/latest', { skipTokenPrompt: true })
		]);
		if (elements.appUpdateState) elements.appUpdateState.textContent = `当前版本 ${current}`;
		if (!latest?.version || !latest?.url) {
			if (manual) showToast('服务器暂无可用更新包', true);
			return;
		}
		if (compareVersions(latest.version, current) <= 0) {
			if (manual) showToast('已是最新版本');
			return;
		}
		// 自动检查时，已被用户忽略的版本不再打扰；手动检查则始终弹出。
		if (!manual && localStorage.getItem(UPDATE_IGNORE_KEY) === latest.version) return;
		openUpdateDialog(current, latest);
	} catch (error) {
		if (manual) showToast(error.message || '检查更新失败', true);
	} finally {
		if (manual) setButtonLoading(elements.checkUpdate, false, '检查更新');
	}
}

function openUpdateDialog(currentVersion, latest) {
	updatePendingLatest = latest;
	if (elements.updateCurrentVersion) elements.updateCurrentVersion.textContent = currentVersion;
	if (elements.updateLatestVersion) elements.updateLatestVersion.textContent = latest.version;
	if (elements.updateNotes) elements.updateNotes.textContent = latest.notes || '本次更新暂无说明';
	if (elements.updateDialog?.showModal && !elements.updateDialog.open) elements.updateDialog.showModal();
}

function dismissUpdateDialog(remember) {
	if (remember && updatePendingLatest?.version) {
		localStorage.setItem(UPDATE_IGNORE_KEY, updatePendingLatest.version);
	}
	if (elements.updateDialog?.open) elements.updateDialog.close();
	updatePendingLatest = null;
}

async function applyPendingUpdate() {
	const latest = updatePendingLatest;
	if (!latest) return;
	const updater = getUpdaterPlugin();
	if (!updater?.download) {
		showToast('当前环境不支持热更新，请重新安装 APK', true);
		return;
	}
	updateInProgress = true;
	setButtonLoading(elements.updateConfirm, true, '更新中');
	try {
		const bundleUrl = /^https?:\/\//i.test(latest.url) ? latest.url : `${state.apiBase}${latest.url}`;
		// 传入 sha256 校验值，capgo 会在下载后校验，不一致时抛错，避免应用被篡改的包。
		const bundle = await updater.download({
			url: bundleUrl,
			version: latest.version,
			checksum: latest.checksum || undefined
		});
		// set() 是终结操作：一旦调用会立即销毁当前 JS 上下文并自动重载，
		// 其后的任何代码都不会执行。所以清理和提示必须放在 set() 之前，
		// 且不需要再调用 reload()。
		localStorage.removeItem(UPDATE_IGNORE_KEY);
		dismissUpdateDialog(false);
		showToast('更新完成，正在重启界面');
		await updater.set({ id: bundle.id });
	} catch (error) {
		updateInProgress = false;
		setButtonLoading(elements.updateConfirm, false, '立即更新');
		showToast(error.message || '更新失败，请稍后重试', true);
	}
}

// 语义化版本比较：a>b 返回 1，a<b 返回 -1，相等返回 0。非数字段按 0 处理。
function compareVersions(a, b) {
	const pa = String(a || '').split('.').map((n) => parseInt(n, 10) || 0);
	const pb = String(b || '').split('.').map((n) => parseInt(n, 10) || 0);
	const length = Math.max(pa.length, pb.length);
	for (let i = 0; i < length; i += 1) {
		const diff = (pa[i] || 0) - (pb[i] || 0);
		if (diff !== 0) return diff > 0 ? 1 : -1;
	}
	return 0;
}

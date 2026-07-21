const LIBRARY_PAGE_SIZES = [5, 10, 20, 50, 100, 200];
const initialApiBase = normalizeApiBase(localStorage.getItem('questionBankApiBase') || '');
const initialImportJobKey = importJobStorageKey(initialApiBase);
const legacyImportJobId = localStorage.getItem('lastImportJobId');
if (legacyImportJobId && !localStorage.getItem(initialImportJobKey)) localStorage.setItem(initialImportJobKey, legacyImportJobId);
localStorage.removeItem('lastImportJobId');

const state = {
	page: 'search',
	files: [],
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
	libraryPage: 1,
	libraryPageSize: normalizeLibraryPageSize(localStorage.getItem('questionBankLibraryPageSize')),
	settings: null,
	serverOnline: false,
	serverCount: 0,
	apiToken: localStorage.getItem('questionBankApiToken') || '',
	apiBase: initialApiBase
};

const pageTitles = { search: '搜题', import: '图片导入', review: '待确认', library: '服务器题库', model: '模型配置' };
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
const IMPORT_RESULT_PAGE_SIZE = 10;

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
	toast: document.querySelector('#toast')
};

initialize();

async function initialize() {
	bindNavigation();
	bindSearch();
	bindImport();
	bindPendingReviews();
	bindLibrary();
	bindModelForm();
	bindTokenDialog();
	bindNativeTools();
	if (isNativeApp() && !state.apiBase) {
		setOnlineState(false, 0);
		updatePendingReviewCount(0);
		setModelServiceUnavailable();
	} else {
		await Promise.all([loadHealth(), loadModelSettings(), loadPendingReviewCount()]);
	}
	startHealthMonitoring();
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
	if (page === 'review') loadPendingReviews();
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
	for (const badge of document.querySelectorAll('[data-review-count]')) {
		badge.hidden = total === 0;
		badge.textContent = total > 99 ? '99+' : String(total);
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
	const images = files.filter(isSupportedImageFile);
	for (const file of images) {
		if (state.files.length >= 20) break;
		const duplicate = state.files.some((item) => item.file.name === file.name && item.file.size === file.size && item.file.lastModified === file.lastModified);
		if (!duplicate) state.files.push({ id: crypto.randomUUID(), file, preview: URL.createObjectURL(file) });
	}
	elements.imageInput.value = '';
	renderFiles();
	const rejected = files.length - images.length;
	if (rejected > 0) showToast(`${rejected} 个文件格式不受支持，请选择 JPG、PNG、WebP、GIF、TIFF 或 AVIF`, true);
	else if (state.files.length >= 20 && images.length > 0) showToast('单次最多选择 20 张图片', true);
}

function isSupportedImageFile(file) {
	const mimeType = String(file.type || '').toLowerCase();
	const extension = String(file.name || '').split('.').pop().toLowerCase();
	return supportedImageMimeTypes.has(mimeType) || supportedImageExtensions.has(extension);
}

function clearFiles() {
	for (const item of state.files) URL.revokeObjectURL(item.preview);
	state.files = [];
	renderFiles();
}

function renderFiles() {
	elements.fileList.replaceChildren();
	elements.fileSummary.textContent = state.files.length ? `${state.files.length} 张图片` : '尚未选择图片';
	elements.clearFiles.disabled = state.files.length === 0;
	elements.uploadButton.disabled = state.files.length === 0;
	for (const item of state.files) {
		const row = document.createElement('div');
		row.className = 'file-item';
		const image = document.createElement('img');
		image.className = 'file-preview';
		image.src = item.preview;
		image.alt = '';
		image.addEventListener('error', () => {
			image.classList.add('fallback');
			image.src = '/icons/images.svg';
		}, { once: true });
		const meta = document.createElement('div');
		meta.className = 'file-meta';
		const name = document.createElement('strong');
		name.textContent = item.file.name;
		const size = document.createElement('span');
		size.textContent = formatBytes(item.file.size);
		meta.append(name, size);
		const remove = document.createElement('button');
		remove.className = 'remove-file';
		remove.type = 'button';
		remove.title = '移除图片';
		const icon = document.createElement('img');
		icon.src = '/icons/x.svg';
		icon.alt = '';
		remove.append(icon);
		remove.addEventListener('click', () => {
			URL.revokeObjectURL(item.preview);
			state.files = state.files.filter((candidate) => candidate.id !== item.id);
			renderFiles();
		});
		row.append(image, meta, remove);
		elements.fileList.append(row);
	}
}

async function uploadImages() {
	if (!state.files.length) return;
	if (isNativeApp() && !state.apiBase) {
		openTokenDialog();
		showToast('请先连接识别服务', true);
		return;
	}
	const form = new FormData();
	for (const item of state.files) form.append('images', item.file, item.file.name);
	const imageCount = state.files.length;
	const uploadBytes = state.files.reduce((total, item) => total + item.file.size, 0);
	const startedAt = new Date().toISOString();
	let uploadedBytes = 0;
	clearInterval(state.pollTimer);
	renderUploadProgress(0, uploadBytes, imageCount, startedAt);
	setButtonLoading(elements.uploadButton, true, '上传中');
	try {
		const job = await uploadImport(form, (loaded, total) => {
			uploadedBytes = loaded;
			renderUploadProgress(loaded, total || uploadBytes, imageCount, startedAt);
		});
		state.jobId = job.id;
		localStorage.setItem(importJobStorageKey(state.apiBase), job.id);
		elements.refreshJob.disabled = false;
		clearFiles();
		renderJob(job);
		startJobPolling();
		showToast('图片已进入识别队列');
	} catch (error) {
		renderJob({
			id: 'uploading',
			status: 'failed',
			imageCount,
			questionCount: 0,
			images: [],
			createdAt: startedAt,
			updatedAt: new Date().toISOString(),
			error: error.message,
			progress: {
				stage: 'failed',
				completed: uploadedBytes,
				total: Math.max(1, uploadBytes),
				percent: Math.min(100, Math.round((uploadedBytes / Math.max(1, uploadBytes)) * 100)),
				message: '图片未能上传到识别服务'
			}
		});
		showToast(error.message, true);
	} finally {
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
		renderJob(job);
		if (isTerminalJob(job.status)) {
			clearInterval(state.pollTimer);
			if (['completed', 'needs_review'].includes(job.status)) await loadImportResults(job.id);
		}
		return job;
	} catch (error) {
		showToast(error.message, true);
		return null;
	}
}

function renderJob(job) {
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
	const completedImages = (job.images || []).filter((item) => item.status === 'completed').length;
	metrics.append(createMetric(job.imageCount, '图片'), createMetric(job.questionCount, '题目'), createMetric(completedImages, '已处理'));
	content.append(title, progress, metrics);
	if (job.error) {
		const error = document.createElement('p');
		error.className = 'job-error';
		error.textContent = formatJobError(job.error);
		content.append(error);
	}
	const actions = createJobActions(job);
	if (actions) content.append(actions);
	elements.jobPanel.append(content);

	if (job.status === 'waiting_configuration') showPage('model');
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
	if (['failed', 'canceled'].includes(job.status)) {
		const resume = createJobButton('refresh-cw.svg', '继续未完成区域');
		resume.addEventListener('click', () => resumeImport(job.id, resume));
		actions.append(resume);
	}
	return actions.childElementCount ? actions : null;
}

async function loadImportResults(importId) {
	try {
		const results = await api(`/api/imports/${importId}/results`);
		if (state.jobId !== importId) return;
		state.importResults = results;
		state.importResultPage = 1;
		if (results.summary.pendingReview > 0) state.resultFilter = 'pending_review';
		else if (results.summary.duplicate > 0) state.resultFilter = 'duplicate';
		else state.resultFilter = 'saved';
		renderImportResults();
		await loadPendingReviewCount();
	} catch (error) {
		showToast(error.message, true);
	}
}

function renderImportResults() {
	const data = state.importResults;
	if (!data) {
		elements.importResultsSection.hidden = true;
		return;
	}
	elements.importResultsSection.hidden = false;
	const summary = data.summary;
	elements.importResultsSummary.textContent = `识别 ${summary.total} 道 · 入库 ${summary.saved + summary.confirmed} · 重复 ${summary.duplicate} · 待确认 ${summary.pendingReview}`;
	const counts = {
		pending_review: summary.pendingReview,
		duplicate: summary.duplicate,
		saved: summary.saved + summary.confirmed
	};
	for (const button of elements.importResultTabs.querySelectorAll('[data-result-filter]')) {
		const selected = button.dataset.resultFilter === state.resultFilter;
		button.classList.toggle('active', selected);
		button.setAttribute('aria-selected', String(selected));
		button.querySelector('span').textContent = String(counts[button.dataset.resultFilter] || 0);
	}
	const filteredItems = data.items.filter((item) => {
		if (state.resultFilter === 'saved') return ['saved', 'confirmed'].includes(item.status);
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
	article.className = `import-result-item ${item.status}`;
	const header = document.createElement('div');
	header.className = 'import-result-header';
	const sequence = document.createElement('strong');
	sequence.textContent = `${index + 1}. ${formatType(item.type)}`;
	const badge = document.createElement('span');
	badge.textContent = { pending_review: '待确认', duplicate: '重复跳过', saved: '已入库', confirmed: '已确认' }[item.status] || item.status;
	header.append(sequence, badge);
	article.append(header);

	if (item.status === 'pending_review') article.append(createReviewForm(item));
	else article.append(createReadOnlyImportResult(item));
	return article;
}

function createPendingReviewItem(item, index) {
	const article = document.createElement('article');
	article.className = 'import-result-item pending_review';
	const header = document.createElement('div');
	header.className = 'import-result-header';
	const sequence = document.createElement('strong');
	sequence.textContent = `${index + 1}. ${formatType(item.type)}`;
	const badge = document.createElement('span');
	badge.textContent = '待确认';
	header.append(sequence, badge);
	article.append(header);
	const context = document.createElement('div');
	context.className = 'pending-review-context';
	const source = document.createElement('span');
	source.textContent = `来源任务 ${String(item.importId).slice(0, 8)} · ${formatDate(item.importUpdatedAt)}`;
	const inspect = document.createElement('button');
	inspect.className = 'secondary-button';
	inspect.type = 'button';
	inspect.textContent = '查看任务';
	inspect.addEventListener('click', () => openImportJob(item.importId));
	context.append(source, inspect);
	article.append(context, createReviewForm(item));
	return article;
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
	const questionField = createReviewField('题目', 'textarea', item.question);
	const answerField = createReviewField('确认答案', 'input', item.proposedAnswer || item.answer);
	form.append(questionField.label);
	appendImportOptions(form, item.options);
	form.append(answerField.label);
	const reviewIssues = [...(item.validation?.issues || [])];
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
	const actions = document.createElement('div');
	actions.className = 'review-actions';
	const confirm = document.createElement('button');
	confirm.className = 'primary-button';
	confirm.type = 'submit';
	confirm.textContent = '确认并入库';
	actions.append(confirm);
	form.append(actions);
	form.addEventListener('submit', async (event) => {
		event.preventDefault();
		setButtonLoading(confirm, true, '正在入库');
		try {
			const importId = item.importId || state.jobId;
			const response = await api(`/api/imports/${importId}/review`, {
				method: 'POST',
				body: { resultId: item.id, question: { question: questionField.control.value.trim(), answer: answerField.control.value.trim() } }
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
			setButtonLoading(confirm, false, '确认并入库');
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

function createReadOnlyImportResult(item) {
	const body = document.createElement('div');
	body.className = 'import-result-body';
	const question = document.createElement('p');
	question.className = 'import-result-question';
	question.textContent = item.question;
	body.append(question);
	appendImportOptions(body, item.options);
	const answer = document.createElement('p');
	answer.className = 'import-result-answer';
	answer.textContent = `识别答案：${item.answer || item.proposedAnswer || '未提供'}`;
	body.append(answer);
	if (item.status === 'duplicate' && item.matchedQuestion) {
		const matched = document.createElement('div');
		matched.className = 'duplicate-match';
		const copy = document.createElement('div');
		const title = document.createElement('strong');
		title.textContent = '数据库已有题目';
		const storedAnswer = document.createElement('span');
		storedAnswer.textContent = `现有答案：${formatAnswer(item.matchedQuestion) || '待补充'}`;
		copy.append(title, storedAnswer);
		const inspect = document.createElement('button');
		inspect.className = 'secondary-button';
		inspect.type = 'button';
		inspect.textContent = '查询原题';
		inspect.addEventListener('click', () => inspectExistingQuestion(item.matchedQuestion));
		matched.append(copy, inspect);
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
		renderJob(job);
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

function renderUploadProgress(loaded, total, imageCount, startedAt) {
	const safeTotal = Math.max(1, Number(total) || 1);
	renderJob({
		id: 'uploading',
		status: 'uploading',
		imageCount,
		questionCount: 0,
		images: [],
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
	wrapper.className = `job-progress${active ? ' active' : ''}`;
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
		request.addEventListener('error', () => reject(new Error('图片上传失败，请检查服务器连接')));
		request.addEventListener('abort', () => reject(new Error('图片上传已取消')));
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
			await loadPendingReviewCount();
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
	await loadPendingReviewCount();
	elements.tokenDialog.close();
	showToast('已切换到当前本地服务器');
}

function restoreImportForCurrentServer() {
	clearInterval(state.pollTimer);
	state.importResults = null;
	state.importResultPage = 1;
	state.pendingReviewPage = 1;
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
		const compatible = health.capabilities?.visionTimeoutDisabled
			&& health.capabilities?.resumableRegions
			&& health.capabilities?.importReviewResults
			&& health.capabilities?.pendingReviewMenu
			&& health.capabilities?.questionBankClear;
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
	return { uploading: '上传中', pending_ocr: '等待识别', processing: '识别中', completed: '已完成', failed: '失败', canceled: '已取消', needs_review: '待确认', waiting_configuration: '等待模型配置' }[status] || status;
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
		uploading: '上传图片',
		queued: '等待处理',
		preprocessing: '优化图片',
		recognizing: '视觉识别',
		saving: '校验入库',
		completed: '处理完成',
		failed: '处理失败',
		canceled: '任务已取消',
		waiting_configuration: '等待模型配置'
	}[stage] || '处理任务';
}

function isTerminalJob(status) {
	return ['completed', 'failed', 'canceled', 'needs_review', 'waiting_configuration'].includes(status);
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

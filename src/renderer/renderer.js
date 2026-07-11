const form = document.querySelector('#config-form');
const questionTestForm = document.querySelector('#question-test-form');
const saveMessage = document.querySelector('#save-message');
const serverUrl = document.querySelector('#server-url');
const serverDot = document.querySelector('#server-dot');
const healthText = document.querySelector('#health-text');
const overviewUrl = document.querySelector('#overview-url');
const overviewModel = document.querySelector('#overview-model');
const overviewCache = document.querySelector('#overview-cache');
const overviewCacheDetail = document.querySelector('#overview-cache-detail');
const overviewServerStatus = document.querySelector('#overview-server-status');
const overviewProvider = document.querySelector('#overview-provider');
const overviewModelSmall = document.querySelector('#overview-model-small');
const metricCacheCount = document.querySelector('#metric-cache-count');
const metricLogCount = document.querySelector('#metric-log-count');
const metricInflightCount = document.querySelector('#metric-inflight-count');
const ocsConfig = document.querySelector('#ocs-config');
const ocsConfigCheck = document.querySelector('#ocs-config-check');
const logs = document.querySelector('#logs');
const logSummaryCount = document.querySelector('#log-summary-count');
const logSummaryCache = document.querySelector('#log-summary-cache');
const logSummaryError = document.querySelector('#log-summary-error');
const pageTitle = document.querySelector('#page-title');
const providerPreset = document.querySelector('#provider-preset');
const providerPresetTrigger = document.querySelector('#provider-preset-trigger');
const providerPresetName = document.querySelector('#provider-preset-name');
const providerPresetDesc = document.querySelector('#provider-preset-desc');
const providerPresetMenu = document.querySelector('#provider-preset-menu');
const fetchModelsButton = document.querySelector('#fetch-models');
const fetchVisionModelsButton = document.querySelector('#fetch-vision-models');
const modelList = document.querySelector('#model-list');
const modelListMessage = document.querySelector('#model-list-message');
const visionModelList = document.querySelector('#vision-model-list');
const visionModelListMessage = document.querySelector('#vision-model-list-message');
const connectionResult = document.querySelector('#connection-result');
const questionResult = document.querySelector('#question-result');
const toast = document.querySelector('#toast');

const pageNames = {
	overview: '总览',
	guide: '使用流程',
	model: '模型配置',
	debug: '调试测试',
	ocs: 'OCS 接入',
	logs: '请求日志'
};

const ACCURACY_MODE_PRESETS = {
	economy: {
		name: '省钱模式',
		values: {
			temperature: 0,
			minConfidence: 0.7,
			accuracyGuardEnabled: true,
			blockLowConfidence: true,
			validateReaderAnswerCount: true,
			validateCompletionAnswerCount: true,
			reviewEnabled: false,
			reviewAllAnswers: false,
			blockedAnswerPolicy: 'prefer_primary'
		}
	},
	balanced: {
		name: '均衡模式',
		values: {
			temperature: 0,
			minConfidence: 0.75,
			accuracyGuardEnabled: true,
			blockLowConfidence: true,
			validateReaderAnswerCount: true,
			validateCompletionAnswerCount: true,
			reviewEnabled: true,
			reviewAllAnswers: false,
			blockedAnswerPolicy: 'prefer_review'
		}
	},
	strict: {
		name: '高准确模式',
		values: {
			temperature: 0,
			minConfidence: 0.8,
			accuracyGuardEnabled: true,
			blockLowConfidence: true,
			validateReaderAnswerCount: true,
			validateCompletionAnswerCount: true,
			reviewEnabled: true,
			reviewAllAnswers: true,
			blockedAnswerPolicy: 'prefer_review'
		}
	}
};

let providers = [];
let selectedProviderId = 'openai';
let toastTimer;
let savedConfig = null;
let currentPage = 'overview';
let logsLoading = false;

async function boot() {
	providers = await window.ocsClient.getProviders();
	renderProviders();
	await loadConfig();
	await loadHealth();
	await loadStats();
	await loadOcsConfig();
	await loadLogs();
}

function renderProviders() {
	providerPresetMenu.replaceChildren(...providers.map(createProviderOption));
	updateProviderSelect(selectedProviderId);
}

function createProviderOption(provider) {
	const option = document.createElement('button');
	option.type = 'button';
	option.className = 'provider-option';
	option.dataset.providerId = provider.id;
	option.setAttribute('role', 'option');
	option.innerHTML = `
		<span>
			<strong>${escapeHtml(provider.name)}</strong>
			<small>${escapeHtml(formatProviderDesc(provider))}</small>
		</span>
		<i aria-hidden="true"></i>
	`;
	option.addEventListener('click', () => applyProviderPreset(provider.id));
	return option;
}

function updateProviderSelect(providerId) {
	const provider = providers.find((item) => item.id === providerId) || providers[0];
	if (!provider) return;

	selectedProviderId = provider.id;
	providerPresetName.textContent = provider.name;
	providerPresetDesc.textContent = formatProviderDesc(provider);
	providerPresetMenu.querySelectorAll('.provider-option').forEach((option) => {
		const active = option.dataset.providerId === provider.id;
		option.classList.toggle('active', active);
		option.setAttribute('aria-selected', String(active));
	});
}

function formatProviderDesc(provider) {
	if (!provider?.baseURL) return '手动填写接口地址和模型名称';
	if (!provider.model) return `${provider.baseURL}，手动填写模型`;
	return `${provider.baseURL}，推荐 ${provider.model}`;
}

async function loadConfig() {
	const config = await window.ocsClient.getConfig();
	savedConfig = config;

	for (const [key, value] of Object.entries(config)) {
		const field = form.elements[key];
		if (!field) continue;
		if (field.type === 'checkbox') {
			field.checked = Boolean(value);
		} else {
			field.value = value ?? '';
		}
	}

	syncSelectedProvider(config);
	updateConfigSummary(config);
	updateAccuracyModeState(readForm());
}

async function loadHealth() {
	const health = await window.ocsClient.getHealth();
	serverDot.classList.toggle('error', !health.ok);
	healthText.textContent = health.ok ? '本地服务已启动' : `本地服务异常：${health.error || '未知错误'}`;
	serverUrl.textContent = `127.0.0.1:${health.port}`;
	overviewServerStatus.textContent = health.ok ? '运行中' : '异常';
	document.querySelector('.hero-status')?.classList.toggle('error', !health.ok);
}

async function loadStats() {
	const stats = await window.ocsClient.getStats();
	overviewCacheDetail.textContent = `当前缓存 ${stats.cache.count} 题，运行日志 ${stats.logs.count} 条。`;
	metricCacheCount.textContent = stats.cache.count;
	metricLogCount.textContent = stats.logs.count;
	metricInflightCount.textContent = stats.inFlight || 0;
}

function updateConfigSummary(config) {
	const port = config.port || 32145;
	serverUrl.textContent = `127.0.0.1:${port}`;
	overviewUrl.textContent = `http://127.0.0.1:${port}/search`;
	overviewModel.textContent = config.autoVisionEnabled
		? `${config.model || '未配置'} / 图片或失败自动切换`
		: config.model || '未配置';
	overviewModelSmall.textContent = config.model || '等待模型';
	overviewProvider.textContent = config.baseURL || '等待配置';
	overviewCache.textContent = config.cacheEnabled ? `已启用，最多 ${config.maxCacheItems || 500} 题` : '未启用';
}

function syncSelectedProvider(config) {
	const matched = providers.find((provider) => provider.baseURL && provider.baseURL === config.baseURL);
	updateProviderSelect(matched?.id || 'custom');
}

function setProviderMenuOpen(open) {
	providerPreset.classList.toggle('open', open);
	providerPresetTrigger.setAttribute('aria-expanded', String(open));
}

function applyProviderPreset(providerId) {
	const provider = providers.find((item) => item.id === providerId);
	if (!provider) return;

	updateProviderSelect(provider.id);
	setProviderMenuOpen(false);
	if (provider.id === 'custom') {
		showToast('已切换为自定义配置');
		return;
	}

	form.elements.baseURL.value = provider.baseURL;
	form.elements.model.value = provider.model;
	form.elements.useJsonResponseFormat.checked = Boolean(provider.useJsonResponseFormat);
	clearModelList();
	updateConfigSummary({ ...readForm(), baseURL: provider.baseURL, model: provider.model });
	showToast(`已应用 ${provider.name} 模板`);
}

function applyAccuracyMode(mode) {
	const preset = ACCURACY_MODE_PRESETS[mode];
	if (!preset) return;

	for (const [name, value] of Object.entries(preset.values)) {
		const field = form.elements[name];
		if (!field) continue;
		if (field.type === 'checkbox') {
			field.checked = Boolean(value);
		} else {
			field.value = value;
		}
	}

	const data = readForm();
	updateAccuracyModeState(data);
	updateConfigSummary(data);
	showToast(`已应用${preset.name}`);
}

function updateAccuracyModeState(config) {
	const mode = findMatchingAccuracyMode(config);
	document.querySelectorAll('[data-accuracy-mode]').forEach((button) => {
		const active = button.dataset.accuracyMode === mode;
		button.classList.toggle('active', active);
		button.setAttribute('aria-pressed', String(active));
	});
}

function findMatchingAccuracyMode(config) {
	for (const [mode, preset] of Object.entries(ACCURACY_MODE_PRESETS)) {
		if (isAccuracyPresetMatch(config, preset.values)) return mode;
	}
	return '';
}

function isAccuracyPresetMatch(config, values) {
	return Object.entries(values).every(([name, expected]) => {
		if (typeof expected === 'boolean') return Boolean(config[name]) === expected;
		if (typeof expected === 'string') return String(config[name] || '') === expected;
		return Number(config[name]) === Number(expected);
	});
}

function readForm() {
	const data = Object.fromEntries(new FormData(form).entries());
	data.port = Number(data.port);
	data.temperature = Number(data.temperature);
	data.timeoutMs = Number(data.timeoutMs);
	data.maxRetries = Number(data.maxRetries);
	data.maxCacheItems = Number(data.maxCacheItems);
	data.minConfidence = Number(data.minConfidence);
	data.cacheEnabled = form.elements.cacheEnabled.checked;
	data.useJsonResponseFormat = form.elements.useJsonResponseFormat.checked;
	data.autoVisionEnabled = form.elements.autoVisionEnabled.checked;
	data.visionUseJsonResponseFormat = form.elements.visionUseJsonResponseFormat.checked;
	data.accuracyGuardEnabled = form.elements.accuracyGuardEnabled.checked;
	data.blockLowConfidence = form.elements.blockLowConfidence.checked;
	data.validateReaderAnswerCount = form.elements.validateReaderAnswerCount.checked;
	data.validateCompletionAnswerCount = form.elements.validateCompletionAnswerCount.checked;
	data.reviewEnabled = form.elements.reviewEnabled.checked;
	data.reviewAllAnswers = form.elements.reviewAllAnswers.checked;
	return data;
}

function hasSavedApiKey() {
	return Boolean(savedConfig?.apiKey && savedConfig.apiKey === '********');
}

function getCleanValue(fieldName) {
	return String(form.elements[fieldName]?.value || '').trim();
}

function validateUrl(value) {
	try {
		const url = new URL(value);
		return ['http:', 'https:'].includes(url.protocol);
	} catch {
		return false;
	}
}

function markField(fieldName, invalid) {
	const field = form.elements[fieldName];
	if (!field) return;
	field.classList.toggle('field-error', invalid);
}

function markQuestionField(fieldName, invalid) {
	const field = questionTestForm.elements[fieldName];
	if (!field) return;
	field.classList.toggle('field-error', invalid);
}

function clearFieldErrors() {
	[
		'baseURL',
		'apiKey',
		'model',
		'visionBaseURL',
		'visionApiKey',
		'visionModel',
		'port',
		'temperature',
		'timeoutMs',
		'maxRetries',
		'maxCacheItems',
		'minConfidence'
	].forEach((name) => {
		markField(name, false);
	});
}

function showValidationError(message, targetPage = 'model') {
	if (targetPage) switchPage(targetPage);
	saveMessage.textContent = message;
	showToast(message);
}

function validateConfigForm(options = {}) {
	clearFieldErrors();
	const errors = [];
	const baseURL = getCleanValue('baseURL');
	const apiKey = getCleanValue('apiKey');
	const model = getCleanValue('model');
	const visionBaseURL = getCleanValue('visionBaseURL');
	const port = Number(getCleanValue('port'));
	const temperature = Number(getCleanValue('temperature'));
	const timeoutMs = Number(getCleanValue('timeoutMs'));
	const maxRetries = Number(getCleanValue('maxRetries'));
	const maxCacheItems = Number(getCleanValue('maxCacheItems'));
	const minConfidence = Number(getCleanValue('minConfidence'));

	if (!baseURL || !validateUrl(baseURL)) {
		errors.push(['baseURL', '请填写完整的接口地址，例如 https://api.example.com/v1']);
	}
	if (options.requireApiKey !== false && !apiKey && !hasSavedApiKey()) {
		errors.push(['apiKey', '请先填写接口密钥']);
	}
	if (options.requireModel !== false && !model) {
		errors.push(['model', '请先填写或获取模型名称']);
	}
	if (visionBaseURL && !validateUrl(visionBaseURL)) {
		errors.push(['visionBaseURL', '视觉接口地址必须是完整的 http 或 https 地址；不单独配置时可以留空']);
	}
	if (!Number.isInteger(port) || port < 1024 || port > 65535) {
		errors.push(['port', '本地端口必须在 1024 到 65535 之间']);
	}
	if (!Number.isFinite(temperature) || temperature < 0 || temperature > 2) {
		errors.push(['temperature', '随机度必须在 0 到 2 之间']);
	}
	if (!Number.isInteger(timeoutMs) || timeoutMs < 5000) {
		errors.push(['timeoutMs', '超时时间不能小于 5000 毫秒']);
	}
	if (!Number.isInteger(maxRetries) || maxRetries < 0 || maxRetries > 3) {
		errors.push(['maxRetries', '失败重试次数必须在 0 到 3 之间']);
	}
	if (!Number.isInteger(maxCacheItems) || maxCacheItems < 50 || maxCacheItems > 5000) {
		errors.push(['maxCacheItems', '缓存题目上限必须在 50 到 5000 之间']);
	}
	if (!Number.isFinite(minConfidence) || minConfidence < 0 || minConfidence > 1) {
		errors.push(['minConfidence', '置信度阈值必须在 0 到 1 之间']);
	}

	errors.forEach(([field]) => markField(field, true));
	return {
		ok: errors.length === 0,
		message: errors[0]?.[1] || ''
	};
}

function validateQuestionForm() {
	const question = String(questionTestForm.elements.question.value || '').trim();
	const type = String(questionTestForm.elements.type.value || '').trim();
	const options = String(questionTestForm.elements.options.value || '')
		.split(/\r?\n/)
		.map((item) => item.trim())
		.filter(Boolean);
	const optionRequiredTypes = ['single', 'multiple', 'reader', 'fill'];
	markQuestionField('question', !question);
	markQuestionField('options', optionRequiredTypes.includes(type) && options.length === 0);
	if (!question) return '请先输入测试题目';
	if (optionRequiredTypes.includes(type) && options.length === 0) {
		return '选择题和阅读理解必须填写选项，每行一个，例如 A 冲突、B 确定性';
	}
	return '';
}

function readModelFetchConfig() {
	const data = readForm();
	return {
		baseURL: data.baseURL,
		apiKey: data.apiKey,
		timeoutMs: data.timeoutMs,
		apiKeySource: data.apiKey === '********' ? 'text' : undefined
	};
}

function readVisionModelFetchConfig() {
	const data = readForm();
	const visionApiKey = getCleanValue('visionApiKey');
	const textApiKey = getCleanValue('apiKey');
	return {
		baseURL: data.visionBaseURL || data.baseURL,
		apiKey: visionApiKey || textApiKey,
		timeoutMs: data.timeoutMs,
		apiKeySource:
			visionApiKey === '********' ? 'vision' : !visionApiKey && textApiKey === '********' ? 'text' : undefined
	};
}

function clearModelList() {
	clearModelListTarget(modelList, modelListMessage);
}

function clearVisionModelList() {
	clearModelListTarget(visionModelList, visionModelListMessage);
}

function clearModelListTarget(listEl, messageEl) {
	listEl.replaceChildren();
	listEl.classList.remove('show');
	messageEl.textContent = '';
}

function renderModelList(models, options = {}) {
	const targetList = options.listEl || modelList;
	const targetMessage = options.messageEl || modelListMessage;
	const fieldName = options.fieldName || 'model';
	const label = options.label || '模型';
	targetList.replaceChildren(
		...models.map((model) => {
			const item = document.createElement('button');
			item.type = 'button';
			item.className = 'model-option';
			item.textContent = model;
			item.addEventListener('click', () => {
				form.elements[fieldName].value = model;
				updateConfigSummary(readForm());
				targetMessage.textContent = `已选择${label}：${model}`;
				showToast(`${label}名称已填入`);
			});
			return item;
		})
	);
	targetList.classList.add('show');
}

async function fetchModels(button) {
	const validation = validateConfigForm({ requireModel: false });
	if (!validation.ok) {
		modelListMessage.textContent = validation.message;
		showValidationError(validation.message, 'model');
		return;
	}

	await withButtonLoading(button, '获取中...', async () => {
		modelListMessage.textContent = '正在读取模型列表...';
		modelList.replaceChildren();
		modelList.classList.remove('show');
		try {
			const result = await window.ocsClient.listModels(readModelFetchConfig());
			renderModelList(result.models);
			modelListMessage.textContent = `已获取 ${result.models.length} 个模型，点击即可填入。`;
			showToast('模型列表已获取');
		} catch (error) {
			modelListMessage.textContent = `${error.message}。如果该服务商不开放模型列表接口，请手动填写模型名称后直接测试连接。`;
			showToast('获取模型列表失败');
		}
	});
}

function validateVisionModelFetchConfig() {
	clearFieldErrors();
	const errors = [];
	const baseURL = getCleanValue('visionBaseURL') || getCleanValue('baseURL');
	const apiKey = getCleanValue('visionApiKey') || getCleanValue('apiKey');

	if (!baseURL || !validateUrl(baseURL)) {
		errors.push([
			getCleanValue('visionBaseURL') ? 'visionBaseURL' : 'baseURL',
			'请先填写可用的视觉接口地址，或让视觉接口地址留空以复用上面的接口地址'
		]);
	}
	if (!apiKey && !hasSavedApiKey()) {
		errors.push([
			getCleanValue('visionApiKey') ? 'visionApiKey' : 'apiKey',
			'请先填写视觉接口密钥，或让视觉接口密钥留空以复用上面的接口密钥'
		]);
	}

	errors.forEach(([field]) => markField(field, true));
	return {
		ok: errors.length === 0,
		message: errors[0]?.[1] || ''
	};
}

async function fetchVisionModels(button) {
	const validation = validateVisionModelFetchConfig();
	if (!validation.ok) {
		visionModelListMessage.textContent = validation.message;
		showValidationError(validation.message, 'model');
		return;
	}

	await withButtonLoading(button, '获取中...', async () => {
		visionModelListMessage.textContent = '正在读取视觉模型列表...';
		visionModelList.replaceChildren();
		visionModelList.classList.remove('show');
		try {
			const result = await window.ocsClient.listModels(readVisionModelFetchConfig());
			renderModelList(result.models, {
				listEl: visionModelList,
				messageEl: visionModelListMessage,
				fieldName: 'visionModel',
				label: '视觉模型'
			});
			visionModelListMessage.textContent = `已获取 ${result.models.length} 个模型，点击即可填入视觉模型名称。`;
			showToast('视觉模型列表已获取');
		} catch (error) {
			visionModelListMessage.textContent = `${error.message}。如果该服务商不开放模型列表接口，请手动填写视觉模型名称后直接测试图片题。`;
			showToast('获取视觉模型列表失败');
		}
	});
}

async function loadOcsConfig() {
	ocsConfig.value = await window.ocsClient.getOcsConfig();
}

async function loadLogs() {
	if (logsLoading) return;
	logsLoading = true;
	try {
	const items = await window.ocsClient.getLogs();
	updateLogSummary(items);
	logs.replaceChildren(...(items.length ? items.map(createLogItem) : [emptyLogs()]));
	} finally {
		logsLoading = false;
	}
}

function createLogItem(item) {
	const el = document.createElement('div');
	el.className = 'log-item';
	if (item.status === 'error') el.classList.add('log-error');

	const statusText = item.fallback
		? '视觉回退'
		: ({
				ok: '模型返回',
				cache: '缓存命中',
				warning: '带警告提交',
				blocked: '已拦截',
				error: '请求失败'
		  }[item.status] || item.status);

	if (item.status === 'cache') el.classList.add('log-cache');
	if (item.status === 'blocked' || item.status === 'warning') el.classList.add('log-warning');
	const tags = [
		item.type ? questionTypeLabel(item.type) : '',
		item.modelMode ? formatModelMode(item.modelMode) : '',
		item.fallback ? '文本失败已回退' : '',
		item.guardAutoSubmitted ? '自动提交警告' : item.guard?.issues?.length ? '准确性保护' : '',
		item.imageUrls?.length ? `${item.imageUrls.length} 张图片` : '',
		item.model ? item.model : ''
	].filter(Boolean);
	const tagHtml = tags.length
		? `<div class="log-tags">${tags.map((tag) => `<span>${escapeHtml(tag)}</span>`).join('')}</div>`
		: '';

	el.innerHTML = `
		<div class="log-meta">
			<span class="log-badge">${escapeHtml(statusText)}</span>
			<span>${escapeHtml(formatTime(item.time))}</span>
		</div>
		<div class="log-question">${escapeHtml(item.question || item.error || '无内容')}</div>
		${tagHtml}
		${item.answer ? `<div class="log-answer">答案：${escapeHtml(item.answer)}</div>` : ''}
		${item.error && item.question ? `<div class="log-answer">错误：${escapeHtml(item.error)}</div>` : ''}
		${item.fallback ? `<div class="log-answer">回退原因：${escapeHtml(item.textModelError || item.fallback.reason || '文本模型连接失败')}</div>` : ''}
		${
			item.guardAutoSubmitted
				? `<div class="log-answer">处理：${escapeHtml(formatSubmittedAnswerSource(item.submittedAnswerSource))}</div>`
				: ''
		}
		${
			item.guard?.issues?.length
				? `<div class="log-answer">${item.guardAutoSubmitted ? '风险原因' : '拦截原因'}：${escapeHtml(item.guard.issues.join('；'))}</div>`
				: ''
		}
	`;
	return el;
}

function updateLogSummary(items) {
	logSummaryCount.textContent = items.length;
	logSummaryCache.textContent = items.filter((item) => item.status === 'cache').length;
	logSummaryError.textContent = items.filter((item) => item.status === 'error' || item.status === 'blocked' || item.status === 'warning').length;
}

function emptyLogs() {
	const el = document.createElement('div');
	el.className = 'empty';
	el.textContent = '暂无请求日志。开始刷题后，这里会显示 OCS 发来的题目。';
	return el;
}

function formatTime(value) {
	if (!value) return '';
	const date = new Date(value);
	if (Number.isNaN(date.getTime())) return value;
	return date.toLocaleString('zh-CN', { hour12: false });
}

function escapeHtml(value) {
	return String(value)
		.replace(/&/g, '&amp;')
		.replace(/</g, '&lt;')
		.replace(/>/g, '&gt;')
		.replace(/"/g, '&quot;')
		.replace(/'/g, '&#039;');
}

function switchPage(page) {
	currentPage = page;
	document.querySelectorAll('.nav-item').forEach((item) => {
		item.classList.toggle('active', item.dataset.page === page);
	});
	document.querySelectorAll('.page').forEach((panel) => {
		panel.classList.toggle('active', panel.dataset.pagePanel === page);
	});
	pageTitle.textContent = pageNames[page] || '总览';
	if (page === 'logs') loadLogs();
	if (page === 'overview') loadStats();
}

async function copyOcsConfig() {
	if (!ocsConfig.value.trim()) {
		showValidationError('OCS 配置还没有生成，请稍后再试。', 'ocs');
		return;
	}
	try {
		await navigator.clipboard.writeText(ocsConfig.value);
		showToast('OCS 配置已复制');
		saveMessage.textContent = 'OCS 配置已复制。';
	} catch (error) {
		showToast('复制失败，请手动选中配置内容复制');
		saveMessage.textContent = error.message || '复制失败，请手动选中配置内容复制。';
	}
}

function setResultPanel(container, options) {
	const { status = 'empty', title, message, details = [], nextSteps = [], raw, rawLabel = '技术详情' } = options;
	const statusLabel =
		{
			success: '已通过',
			error: '需处理',
			warning: '需确认',
			loading: '处理中',
			empty: '待测试'
		}[status] || '提示';
	const detailHtml = details
		.filter((item) => item.value !== undefined && item.value !== null && String(item.value).trim() !== '')
		.map(
			(item) => `
				<div class="result-detail">
					<span>${escapeHtml(item.label)}</span>
					<strong>${escapeHtml(item.value)}</strong>
				</div>
			`
		)
		.join('');
	const nextHtml = nextSteps.length
		? `
			<div class="result-next">
				<span>下一步</span>
				<ol>
					${nextSteps.map((step) => `<li>${escapeHtml(step)}</li>`).join('')}
				</ol>
			</div>
		`
		: '';
	const rawHtml =
		raw === undefined
			? ''
			: `
				<details class="technical-details">
					<summary>${escapeHtml(rawLabel)}</summary>
					<pre>${escapeHtml(formatRawDetail(raw))}</pre>
				</details>
			`;

	container.className = `result-panel result-${status}`;
	container.setAttribute('role', 'status');
	container.setAttribute('aria-busy', String(status === 'loading'));
	container.innerHTML = `
		<div class="result-head">
			<span class="result-pill">${statusLabel}</span>
			<div>
				<strong>${escapeHtml(title)}</strong>
				<p>${escapeHtml(message)}</p>
			</div>
		</div>
		${detailHtml ? `<div class="result-detail-grid">${detailHtml}</div>` : ''}
		${nextHtml}
		${rawHtml}
	`;
}

function formatRawDetail(value) {
	if (typeof value === 'string') return value;
	try {
		return JSON.stringify(value, null, 2);
	} catch {
		return String(value);
	}
}

function formatDuration(ms) {
	const value = Number(ms);
	if (!Number.isFinite(value)) return '未返回';
	if (value >= 1000) return `${(value / 1000).toFixed(1)} 秒`;
	return `${Math.round(value)} 毫秒`;
}

function formatConfidence(value) {
	const number = Number(value);
	if (!Number.isFinite(number)) return '模型未返回';
	return `${Math.round(number * 100)}%`;
}

function questionTypeLabel(type) {
	return (
		{
			single: '单选题',
			multiple: '多选题',
			judgement: '判断题',
			completion: '填空题',
			reader: '阅读理解',
			fill: '完形填空'
		}[type] || '未识别'
	);
}

function formatModelMode(mode) {
	return (
		{
			text: '文本模型',
			vision: '视觉模型',
			'vision-fallback': '视觉模型回退',
			cache: '缓存结果'
		}[mode] ||
		mode ||
		'未返回'
	);
}

function createFallbackDetails(result) {
	if (!result?.fallback) return [];
	return [
		{ label: '回退状态', value: '文本模型连接失败，已自动调用视觉模型' },
		{ label: '文本模型错误', value: result.textModelError || result.fallback.reason || '未知错误' }
	];
}

function createReviewFallbackDetails(review) {
	if (!review?.fallback) return [];
	return [
		{ label: '复核回退', value: '复核时文本模型连接失败，已自动调用视觉模型' },
		{ label: '复核文本错误', value: review.textModelError || review.fallback.reason || '未知错误' }
	];
}

function formatSubmittedAnswerSource(source) {
	return (
		{
			primary: '已采用初答继续自动作答',
			review: '已采用复核答案继续自动作答',
			blocked: '未提交'
		}[source] ||
		source ||
		'已自动作答'
	);
}

function formatImageCount(imageUrls) {
	const count = Array.isArray(imageUrls) ? imageUrls.length : 0;
	return count ? `${count} 张` : '无';
}

function diagnoseError(error) {
	const message = error?.message || String(error || '未知错误');
	const text = message.toLowerCase();

	if (/图片题|视觉模型|图片识别|多模态|image_url|vision/.test(text)) {
		return {
			reason: '图片题需要视觉模型配置。',
			advice: '如果题目必须看图才能回答，请在“模型配置 → 图片题识别”开启自动切换，并填写支持图片输入的视觉模型。',
			nextSteps: ['确认视觉模型名称支持图片输入。', '如果图片链接需要登录访问，后续需要二开脚本把图片转成 base64。']
		};
	}
	if (/网页 html|html|doctype|openai 兼容的 json|控制台网页地址|api 根地址/.test(text)) {
		return {
			reason: '接口返回的是网页，不是模型接口响应。',
			advice: '你现在填的可能是服务商控制台地址或缺少 /v1。请填写 OpenAI 兼容 API 根地址，例如 https://域名/v1，然后保存后重新测试。',
			nextSteps: ['回到“模型配置”检查接口地址。', '优先使用服务商文档里的 Base URL/API URL，不要使用网页登录页面地址。', '清空客户端缓存后重新测试。']
		};
	}
	if (/401|403|unauthorized|forbidden|api key|apikey|token|鉴权|认证|密钥/.test(text)) {
		return {
			reason: '接口密钥或账号权限异常。',
			advice: '重新检查 Key 是否复制完整，确认账号余额、调用权限和服务商区域是否正确。',
			nextSteps: ['回到“模型配置”重新填写接口密钥。', '保存后再次点击“开始测试”。']
		};
	}
	if (/429|rate limit|too many requests|quota|余额|额度|限流/.test(text)) {
		return {
			reason: '账号额度或请求频率受限。',
			advice: '检查服务商余额、套餐额度或稍后重试，也可以降低并发调用。',
			nextSteps: ['确认大模型账号余额。', '等待限制解除后重新测试。']
		};
	}
	if (
		/free promotion has ended|promotion has ended|subscribe|subscription|订阅|活动结束|套餐不可用|模型不可用/.test(text)
	) {
		return {
			reason: '当前模型活动结束或套餐权限不可用。',
			advice: '这个模型能出现在列表里，不代表当前 Key 可以调用。请在服务商后台确认订阅、套餐权限，或换成可调用的模型。',
			nextSteps: ['更换一个当前 Key 有权限调用的模型。', '保存后重新测试文本模型和视觉模型。']
		};
	}
	if (/timeout|timed out|abort|超时/.test(text)) {
		return {
			reason: '模型接口响应超时。',
			advice: '网络较慢或模型响应时间过长，可以调大超时时间，或换成响应更快的模型。',
			nextSteps: ['在“模型配置”把超时时间调大。', '确认接口地址能正常访问。']
		};
	}
	if (/response_format|json_object|json mode|unsupported|invalid parameter|结构化/.test(text)) {
		return {
			reason: '当前模型可能不支持强制结构化响应。',
			advice: '结构化响应默认建议开启；只有接口提示不支持 response_format、json_object 或 invalid parameter 时再关闭。',
			nextSteps: ['回到“模型配置”关闭对应的结构化响应开关。', '保存后重新测试连接或试题。']
		};
	}
	if (/未命中任何选项|缺少选项|选择题/.test(text)) {
		return {
			reason: '模型返回的内容没有匹配到题目选项。',
			advice: '选择题必须把选项一起传入客户端，并让模型只从选项中选择。',
			nextSteps: ['检查手动测试或 OCS 日志里的选项数量。', '如果选项为空，请重新复制新版 OCS 题库配置。']
		};
	}
	if (/准确性保护|置信度|复核|拦截|答案数量/.test(text)) {
		return {
			reason: '答案被准确性保护拦截。',
			advice: '客户端认为这次答案不够稳定，因此没有交给 OCS 自动点击。',
			nextSteps: ['查看请求日志里的拦截原因。', '确认题干和选项完整后，清空缓存重新请求模型。']
		};
	}
	if (/model|not found|404|模型/.test(text)) {
		return {
			reason: '模型名称或接口路径可能不正确。',
			advice: '优先点击“获取模型”选择真实存在的模型；如果接口地址缺少 /v1，也会出现类似错误。',
			nextSteps: ['点击“获取模型”读取模型列表。', '确认接口地址以服务商要求的路径结尾。']
		};
	}
	if (
		/fetch failed|network|enotfound|econnrefused|econnreset|getaddrinfo|connect|socket|ssl|certificate|网络/.test(text)
	) {
		return {
			reason: '接口地址或网络连接不可用。',
			advice: '检查接口地址是否填错，代理或本地网络是否能访问该服务商。',
			nextSteps: ['确认接口地址包含 http 或 https。', '检查代理、防火墙或本地网络。']
		};
	}

	return {
		reason: '模型调用没有完成。',
		advice: '根据错误信息检查接口地址、密钥、模型名和服务商状态。',
		nextSteps: ['按错误信息修改配置。', '保存后重新测试。']
	};
}

function renderValidationResult(container, message) {
	setResultPanel(container, {
		status: 'warning',
		title: '配置还不完整',
		message,
		details: [{ label: '需要处理', value: message }],
		nextSteps: ['根据红色标记补全配置项。', '保存配置后重新测试。']
	});
}

function renderConnectionResult(result) {
	const fallbackDetails = createFallbackDetails(result);
	if (!result.ok) {
		setResultPanel(connectionResult, {
			status: 'warning',
			title: '连接返回异常',
			message: '模型接口有响应，但没有返回可用答案。',
			details: [
				{ label: '模型答案', value: result.answer || '空' },
				{ label: '调用模式', value: formatModelMode(result.modelMode) },
				...fallbackDetails,
				{ label: '测试图片', value: result.imageCount ? `${result.imageCount} 张` : '' },
				{ label: '耗时', value: formatDuration(result.elapsedMs) }
			],
			nextSteps: ['检查模型是否适合答题。', '必要时关闭强制结构化响应后再试。'],
			raw: result
		});
		return;
	}

	setResultPanel(connectionResult, {
		status: result.fallback ? 'warning' : 'success',
		title: result.fallback ? '文本模型失败，已回退视觉模型' : '连接成功',
		message: result.fallback
			? '视觉模型已返回可用答案，但文本模型连接仍需要检查。'
			: '接口地址、接口密钥和模型名称已经跑通，可以继续测试真实题目。',
		details: [
			{ label: '模型答案', value: result.answer },
			{ label: '调用模式', value: formatModelMode(result.modelMode) },
			...fallbackDetails,
			{ label: '模型名称', value: result.model },
			{ label: '测试图片', value: result.imageCount ? `${result.imageCount} 张` : '' },
			{ label: '置信度', value: formatConfidence(result.confidence) },
			{ label: '响应耗时', value: formatDuration(result.elapsedMs) },
			{ label: '链路状态', value: '可用于 OCS 调用' }
		],
		nextSteps: result.fallback
			? ['检查文本模型接口地址、密钥或模型权限。', '确认视觉模型配置可长期承担回退请求。', '通过后复制 OCS 接入配置。']
			: [
					'在右侧输入一道真实题目，确认答案能被标准化。',
					'图片题请把图片链接粘贴到题干或选项中，确认调用模式显示为“视觉模型”。',
					'通过后复制 OCS 接入配置。'
			  ],
		raw: result
	});
}

function renderConnectionError(error) {
	const diagnosis = diagnoseError(error);
	setResultPanel(connectionResult, {
		status: 'error',
		title: '连接测试失败',
		message: diagnosis.reason,
		details: [
			{ label: '建议处理', value: diagnosis.advice },
			{ label: '错误信息', value: error?.message || '未知错误' }
		],
		nextSteps: diagnosis.nextSteps,
		raw: { message: error?.message || String(error || '未知错误') }
	});
}

function renderQuestionResult(result, payload) {
	const options = Array.isArray(result.options) ? result.options : payload.options;
	const fallbackDetails = createFallbackDetails(result);
	const reviewFallbackDetails = createReviewFallbackDetails(result.review);
	if (!result.blocked && result.guard?.allowed === false && result.answer) {
		setResultPanel(questionResult, {
			status: 'warning',
			title: result.fallback ? '已回退视觉模型并自动作答，但存在风险' : '已自动作答，但存在风险',
			message: result.fallback
				? '文本模型连接失败后已调用视觉模型，答案仍存在准确性保护警告。'
				: '客户端按自动优先策略返回了答案给 OCS，请在日志中关注风险原因。',
			details: [
				{ label: '题型', value: questionTypeLabel(payload.type) },
				{ label: '调用模式', value: formatModelMode(result.modelMode) },
				...fallbackDetails,
				{ label: '提交答案', value: result.answer },
				{ label: '初答候选', value: result.proposedAnswer },
				{ label: '复核答案', value: result.review?.answer },
				...reviewFallbackDetails,
				{ label: '采用策略', value: formatSubmittedAnswerSource(result.submittedAnswerSource) },
				{ label: '答案数量', value: result.guard?.answerCount },
				{ label: '预计数量', value: result.guard?.expectedAnswerCount },
				{ label: '预计空位', value: result.guard?.expectedBlankCount },
				{ label: '置信度', value: formatConfidence(result.confidence) },
				{ label: '风险原因', value: result.guard?.issues?.join('；') }
			],
			nextSteps: ['真实刷题时这类题会继续自动填写。', '如果这类风险题错误较多，请切换更强模型或改用高准确模式。'],
			raw: result
		});
		return;
	}
	if (result.blocked || result.guard?.allowed === false) {
		setResultPanel(questionResult, {
			status: 'warning',
			title: result.fallback ? '已回退视觉模型，但答案被拦截' : '答案已被准确性保护拦截',
			message: result.fallback
				? '文本模型连接失败后已调用视觉模型，但视觉模型答案仍无法安全提交。'
				: '答案缺失、数量不匹配或格式无法安全提交，客户端没有把它交给 OCS 自动作答。',
			details: [
				{ label: '题型', value: questionTypeLabel(payload.type) },
				{ label: '调用模式', value: formatModelMode(result.modelMode) },
				...fallbackDetails,
				{ label: '候选答案', value: result.proposedAnswer || result.answer || '空' },
				{ label: '选项数量', value: `${options.length} 个` },
				{ label: '答案数量', value: result.guard?.answerCount },
				{ label: '预计数量', value: result.guard?.expectedAnswerCount },
				{ label: '预计空位', value: result.guard?.expectedBlankCount },
				{ label: '置信度', value: formatConfidence(result.confidence) },
				{ label: '复核答案', value: result.review?.answer },
				...reviewFallbackDetails,
				{ label: '拦截原因', value: result.guard?.issues?.join('；') }
			],
			nextSteps: [
				'如果你确认候选答案正确，可以降低阈值或关闭二次复核。',
				'如果答案确实错了，清空缓存后换更强模型重试。'
			],
			raw: result
		});
		return;
	}
	setResultPanel(questionResult, {
		status: result.fallback ? 'warning' : 'success',
		title: result.fallback ? '文本模型失败，已回退视觉模型' : '试题测试成功',
		message: result.fallback
			? '视觉模型已返回 OCS 可用答案，但文本模型连接仍需要检查。'
			: '客户端已把模型返回内容整理成 OCS 可用答案。',
		details: [
			{ label: '题型', value: questionTypeLabel(payload.type) },
			{ label: '选项数量', value: `${options.length} 个` },
			{ label: '图片数量', value: formatImageCount(result.imageUrls) },
			{ label: '调用模式', value: formatModelMode(result.modelMode) },
			...fallbackDetails,
			{ label: '调用模型', value: result.model },
			{ label: '标准化答案', value: result.answer },
			{ label: '置信度', value: formatConfidence(result.confidence) },
			{ label: '复核答案', value: result.review?.answer },
			...reviewFallbackDetails,
			{ label: '复核状态', value: result.review?.checked ? (result.review?.passed ? '一致' : '不一致') : '' },
			{ label: '保护状态', value: result.guard?.allowed === true ? '已通过' : '' },
			{ label: '响应耗时', value: formatDuration(result.elapsedMs) }
		],
		nextSteps: result.fallback
			? ['确认视觉模型答案与题目预期一致。', '检查文本模型接口地址、密钥或模型权限。', '真实刷题时在“请求日志”观察每次 OCS 调用。']
			: ['确认答案与题目预期一致。', '真实刷题时在“请求日志”观察每次 OCS 调用。'],
		raw: result
	});
}

function renderQuestionError(error) {
	const diagnosis = diagnoseError(error);
	setResultPanel(questionResult, {
		status: 'error',
		title: '试题测试失败',
		message: diagnosis.reason,
		details: [
			{ label: '建议处理', value: diagnosis.advice },
			{ label: '错误信息', value: error?.message || '未知错误' }
		],
		nextSteps: diagnosis.nextSteps,
		raw: { message: error?.message || String(error || '未知错误') }
	});
}

function renderOcsConfigCheck(result) {
	setResultPanel(ocsConfigCheck, {
		status: result.ok ? 'success' : 'error',
		title: result.ok ? '配置格式符合 OCS 规则' : '配置格式需要处理',
		message: result.ok
			? '已模拟 OCS 解析流程：题目、选项、题型和答案解析都能正常工作。'
			: '模拟解析没有完全通过，请重新生成配置或检查客户端端口。',
		details: [
			{ label: '请求方式', value: result.config?.method?.toUpperCase() },
			{ label: '跨域模式', value: result.config?.type },
			{ label: '接口地址', value: result.config?.url },
			{
				label: '模拟选项',
				value: Array.isArray(result.requestData?.options) ? `${result.requestData.options.length} 个` : '未解析'
			},
			{
				label: '模拟图片',
				value: Array.isArray(result.requestData?.imageUrls) ? `${result.requestData.imageUrls.length} 张` : '未解析'
			},
			{ label: '解析答案', value: Array.isArray(result.parsedResult) ? result.parsedResult[1] : '未解析' },
			{
				label: '回退标签',
				value: result.fallbackParsedResult?.[2]?.tags?.some((tag) => tag.text === '视觉回退') ? '已支持' : '未解析'
			}
		],
		nextSteps: result.ok
			? ['复制这份配置到 OCS 的题库配置。', '真实答题后到“请求日志”确认是否收到请求。']
			: ['保存模型配置后重新检查。', '确认本地服务端口没有被占用。'],
		raw: result,
		rawLabel: '检查详情'
	});
}

function renderOcsConfigCheckError(error) {
	setResultPanel(ocsConfigCheck, {
		status: 'error',
		title: '配置检查失败',
		message: '客户端没有完成 OCS 配置模拟检查。',
		details: [{ label: '错误信息', value: error?.message || '未知错误' }],
		nextSteps: ['确认客户端本地服务正在运行。', '保存配置后重新检查。'],
		raw: { message: error?.message || String(error || '未知错误') },
		rawLabel: '检查详情'
	});
}

async function runConnectionTest(button) {
	const validation = validateConfigForm();
	if (!validation.ok) {
		renderValidationResult(connectionResult, validation.message);
		showValidationError(validation.message, 'model');
		return;
	}
	switchPage('debug');

	await withButtonLoading(button, '测试中...', async () => {
		setResultPanel(connectionResult, {
			status: 'loading',
			title: '正在测试连接',
			message: '客户端正在请求大模型接口，请等待返回结果。',
			details: [
				{ label: '测试内容', value: '鉴权、模型响应、答案解析' },
				{ label: '当前模型', value: getCleanValue('model') }
			]
		});
		try {
			const result = await window.ocsClient.testConnection();
			renderConnectionResult(result);
			showToast(result.fallback ? '文本失败，已回退视觉模型' : '连接测试成功');
		} catch (error) {
			renderConnectionError(error);
			showToast('连接测试失败');
		}
	});
}

async function runVisionConnectionTest(button) {
	const validation = validateConfigForm();
	if (!validation.ok) {
		renderValidationResult(connectionResult, validation.message);
		showValidationError(validation.message, 'model');
		return;
	}
	switchPage('debug');

	await withButtonLoading(button, '测试中...', async () => {
		const visionModel = getCleanValue('visionModel') || getCleanValue('model');
		setResultPanel(connectionResult, {
			status: 'loading',
			title: '正在测试视觉模型',
			message: '客户端正在发送内置测试图片，验证视觉接口是否支持图片输入和答案解析。',
			details: [
				{ label: '测试内容', value: '鉴权、图片输入、视觉模型响应、答案解析' },
				{ label: '当前视觉模型', value: visionModel || '未配置' },
				{ label: '接口来源', value: getCleanValue('visionBaseURL') ? '视觉接口地址' : '复用文本接口地址' }
			]
		});
		try {
			const result = await window.ocsClient.testVisionConnection();
			renderConnectionResult(result);
			showToast('视觉模型测试成功');
		} catch (error) {
			renderConnectionError(error);
			showToast('视觉模型测试失败');
		}
	});
}

function readQuestionTestForm() {
	const data = Object.fromEntries(new FormData(questionTestForm).entries());
	return {
		type: data.type,
		question: data.question,
		options: String(data.options || '')
			.split(/\r?\n/)
			.map((item) => item.trim())
			.filter(Boolean)
	};
}

async function withButtonLoading(button, loadingText, task) {
	const target = button || document.activeElement;
	const originalText = target?.textContent;
	if (target) {
		target.disabled = true;
		target.textContent = loadingText;
	}
	try {
		return await task();
	} finally {
		if (target) {
			target.disabled = false;
			target.textContent = originalText;
		}
	}
}

function showToast(message) {
	clearTimeout(toastTimer);
	toast.textContent = message;
	toast.classList.add('show');
	toastTimer = setTimeout(() => toast.classList.remove('show'), 2200);
}

providerPresetTrigger.addEventListener('click', () => {
	setProviderMenuOpen(!providerPreset.classList.contains('open'));
});

document.addEventListener('click', (event) => {
	if (!providerPreset.contains(event.target)) setProviderMenuOpen(false);
});

document.addEventListener('keydown', (event) => {
	if (event.key === 'Escape') setProviderMenuOpen(false);
});

form.addEventListener('input', (event) => {
	if (event.target?.classList?.contains('field-error')) {
		event.target.classList.remove('field-error');
	}
	if (['baseURL', 'apiKey', 'model'].includes(event.target?.name)) {
		clearModelList();
	}
	if (['baseURL', 'apiKey', 'visionBaseURL', 'visionApiKey', 'visionModel'].includes(event.target?.name)) {
		clearVisionModelList();
	}
});

questionTestForm.addEventListener('input', (event) => {
	if (event.target?.classList?.contains('field-error')) {
		event.target.classList.remove('field-error');
	}
});

form.addEventListener('submit', async (event) => {
	event.preventDefault();
	const validation = validateConfigForm();
	if (!validation.ok) {
		saveMessage.textContent = validation.message;
		showToast(validation.message);
		return;
	}

	await withButtonLoading(event.submitter, '保存中...', async () => {
		saveMessage.textContent = '正在保存...';
		try {
			const saved = await window.ocsClient.saveConfig(readForm());
			savedConfig = saved;
			updateConfigSummary(saved);
			updateAccuracyModeState(saved);
			await loadHealth();
			await loadStats();
			await loadOcsConfig();
			saveMessage.textContent = '配置已保存。';
			showToast('配置已保存');
		} catch (error) {
			saveMessage.textContent = error.message;
			showToast('配置保存失败');
		}
	});
});

questionTestForm.addEventListener('submit', async (event) => {
	event.preventDefault();
	const configValidation = validateConfigForm();
	if (!configValidation.ok) {
		renderValidationResult(questionResult, configValidation.message);
		showValidationError(configValidation.message, 'model');
		return;
	}
	const questionError = validateQuestionForm();
	if (questionError) {
		renderValidationResult(questionResult, questionError);
		showToast(questionError);
		return;
	}

	await withButtonLoading(event.submitter, '请求中...', async () => {
		const payload = readQuestionTestForm();
		setResultPanel(questionResult, {
			status: 'loading',
			title: '正在请求模型',
			message: '客户端正在模拟 OCS 发题，并等待模型返回答案。',
			details: [
				{ label: '题型', value: questionTypeLabel(payload.type) },
				{ label: '题目', value: payload.question }
			]
		});
		try {
			const result = await window.ocsClient.testQuestion(payload);
			renderQuestionResult(result, payload);
			await loadLogs();
			await loadStats();
			showToast('试题测试完成');
		} catch (error) {
			renderQuestionError(error);
			showToast('试题测试失败');
		}
	});
});

document.querySelectorAll('.nav-item').forEach((item) => {
	item.addEventListener('click', () => switchPage(item.dataset.page));
});

document.querySelectorAll('[data-jump]').forEach((item) => {
	item.addEventListener('click', () => switchPage(item.dataset.jump));
});

document.querySelectorAll('[data-open-url]').forEach((item) => {
	item.addEventListener('click', async () => {
		const url = item.dataset.openUrl;
		if (!url) return;
		try {
			await window.ocsClient.openExternal(url);
			showToast('已打开浏览器');
		} catch (error) {
			showToast(`无法打开链接：${error.message || error}`);
		}
	});
});

document.querySelectorAll('[data-accuracy-mode]').forEach((button) => {
	button.addEventListener('click', () => applyAccuracyMode(button.dataset.accuracyMode));
});

[
	'temperature',
	'minConfidence',
	'accuracyGuardEnabled',
	'blockLowConfidence',
	'validateReaderAnswerCount',
	'validateCompletionAnswerCount',
	'reviewEnabled',
	'reviewAllAnswers'
].forEach((name) => {
	form.elements[name]?.addEventListener('change', () => updateAccuracyModeState(readForm()));
});

document.querySelector('#copy-config').addEventListener('click', copyOcsConfig);
document.querySelector('#copy-config-top').addEventListener('click', copyOcsConfig);
document.querySelector('#verify-ocs-config').addEventListener('click', async (event) => {
	await withButtonLoading(event.currentTarget, '检查中...', async () => {
		setResultPanel(ocsConfigCheck, {
			status: 'loading',
			title: '正在检查配置',
			message: '客户端正在模拟 OCS 题库配置解析流程。',
			details: [{ label: '检查范围', value: '请求字段、选项解析、答案解析' }]
		});
		try {
			renderOcsConfigCheck(await window.ocsClient.verifyOcsConfig());
			showToast('OCS 配置检查完成');
		} catch (error) {
			renderOcsConfigCheckError(error);
			showToast('OCS 配置检查失败');
		}
	});
});
fetchModelsButton.addEventListener('click', (event) => fetchModels(event.currentTarget));
fetchVisionModelsButton.addEventListener('click', (event) => fetchVisionModels(event.currentTarget));
document.querySelector('#test-connection').addEventListener('click', (event) => runConnectionTest(event.currentTarget));
document
	.querySelector('#test-vision-connection')
	.addEventListener('click', (event) => runVisionConnectionTest(event.currentTarget));
document
	.querySelector('#test-connection-top')
	.addEventListener('click', (event) => runConnectionTest(event.currentTarget));
document.querySelector('#refresh-logs').addEventListener('click', async (event) => {
	await withButtonLoading(event.currentTarget, '刷新中...', loadLogs);
});
document.querySelector('#clear-logs').addEventListener('click', async (event) => {
	const items = await window.ocsClient.getLogs();
	if (!items.length) {
		showToast('当前没有日志可清空');
		return;
	}
	await withButtonLoading(event.currentTarget, '清空中...', async () => {
		await window.ocsClient.clearLogs();
		await loadLogs();
		await loadStats();
		showToast('日志已清空');
	});
});
document.querySelector('#clear-cache').addEventListener('click', async (event) => {
	await withButtonLoading(event.currentTarget, '清空中...', async () => {
		await window.ocsClient.clearCache();
		saveMessage.textContent = '缓存已清空。';
		await loadLogs();
		await loadStats();
		showToast('缓存已清空');
	});
});

boot();
setInterval(loadHealth, 3000);
setInterval(loadStats, 5000);
setInterval(() => {
	if (currentPage === 'logs') loadLogs();
}, 3000);

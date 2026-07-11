const { app, BrowserWindow, Menu, ipcMain, shell } = require('electron');
const path = require('node:path');
const { configureUtf8Console } = require('./lib/encoding');
const { loadConfig, saveConfig, saveCache, flushCache, getCacheStats } = require('./lib/config-store');
const {
	createRuntime,
	startServer,
	stopServer,
	createOcsConfig,
	verifyOcsConfig,
	resolveAnswer
} = require('./lib/http-server');
const { PROVIDER_PRESETS } = require('./lib/provider-presets');
const { testLLMConnection, testVisionLLMConnection, listModels } = require('./lib/llm-provider');

const runtime = createRuntime();

configureUtf8Console();

function createWindow() {
	const win = new BrowserWindow({
		width: 1220,
		height: 780,
		minWidth: 960,
		minHeight: 620,
		icon: path.join(__dirname, '..', 'assets', 'icon.png'),
		webPreferences: {
			preload: path.join(__dirname, 'preload.js'),
			contextIsolation: true,
			nodeIntegration: false
		}
	});

	win.webContents.setWindowOpenHandler(({ url }) => {
		openExternalUrl(url).catch(() => {});
		return { action: 'deny' };
	});
	win.webContents.on('will-navigate', (event, url) => {
		if (url === win.webContents.getURL()) return;
		event.preventDefault();
		openExternalUrl(url).catch(() => {});
	});
	win.loadFile(path.join(__dirname, 'renderer', 'index.html'));
	return win;
}

app.whenReady().then(() => {
	const config = loadConfig();
	Menu.setApplicationMenu(createMenu());
	startServer(runtime, config.port);
	createWindow();

	app.on('activate', () => {
		if (BrowserWindow.getAllWindows().length === 0) createWindow();
	});
});

app.on('window-all-closed', async () => {
	await stopServer(runtime);
	flushCache();
	if (process.platform !== 'darwin') app.quit();
});

app.on('before-quit', () => {
	flushCache();
});

ipcMain.handle('config:get', () => {
	const config = loadConfig();
	return maskConfig(config);
});

ipcMain.handle('config:save', async (_, config) => {
	const current = loadConfig();
	const next = { ...config };
	if (next.apiKey === '********') {
		next.apiKey = current.apiKey;
	}
	if (next.visionApiKey === '********') {
		next.visionApiKey = current.visionApiKey;
	}
	if (next.localAdminToken === '********') {
		next.localAdminToken = current.localAdminToken;
	}
	const saved = saveConfig(next);
	if (Number(saved.port) !== Number(current.port)) {
		await stopServer(runtime);
		startServer(runtime, saved.port);
	}
	return maskConfig(saved);
});

ipcMain.handle('health:get', () => {
	const config = loadConfig();
	return {
		ok: !runtime.lastError,
		port: runtime.port || config.port,
		model: config.model,
		cacheEnabled: config.cacheEnabled,
		error: runtime.lastError?.message
	};
});

ipcMain.handle('providers:get', () => PROVIDER_PRESETS);

ipcMain.handle('models:list', async (_, input) => {
	const current = loadConfig();
	const next = { ...current, ...(input || {}) };
	if (next.apiKey === '********') {
		next.apiKey = input?.apiKeySource === 'vision' ? current.visionApiKey || current.apiKey : current.apiKey;
	}
	return listModels(next);
});

ipcMain.handle('stats:get', () => ({
	cache: getCacheStats(),
	logs: { count: runtime.logs.length },
	inFlight: runtime.inFlight.size
}));

ipcMain.handle('connection:test', async () => {
	const startedAt = Date.now();
	return {
		...(await testLLMConnection(loadConfig())),
		elapsedMs: Date.now() - startedAt
	};
});

ipcMain.handle('vision-connection:test', async () => {
	const startedAt = Date.now();
	return {
		...(await testVisionLLMConnection(loadConfig())),
		elapsedMs: Date.now() - startedAt
	};
});

ipcMain.handle('question:test', async (_, input) => {
	const startedAt = Date.now();
	const result = await resolveAnswer(runtime, input, { skipCache: true });
	return {
		...result,
		elapsedMs: Date.now() - startedAt
	};
});

ipcMain.handle('logs:get', () => runtime.logs);

ipcMain.handle('logs:clear', () => {
	runtime.logs = [];
	return { ok: true };
});

ipcMain.handle('cache:clear', () => {
	saveCache({}, { immediate: true });
	runtime.logs.unshift({
		time: new Date().toISOString(),
		status: 'ok',
		question: '缓存已清空',
		answer: ''
	});
	return { ok: true };
});

ipcMain.handle('ocs-config:get', () => JSON.stringify(createOcsConfig(loadConfig().port), null, 2));
ipcMain.handle('ocs-config:verify', async () => verifyOcsConfig(loadConfig().port));

ipcMain.handle('external:open', (_, url) => openExternalUrl(url));

function openExternalUrl(value) {
	const url = new URL(String(value || ''));
	if (!['http:', 'https:'].includes(url.protocol)) {
		throw new Error('只允许打开 http 或 https 链接');
	}
	return shell.openExternal(url.href);
}

function maskConfig(config) {
	return {
		...config,
		apiKey: config.apiKey ? '********' : '',
		visionApiKey: config.visionApiKey ? '********' : '',
		localAdminToken: config.localAdminToken ? '********' : ''
	};
}

function createMenu() {
	return Menu.buildFromTemplate([
		{
			label: '文件',
			submenu: [{ role: 'quit', label: '退出' }]
		},
		{
			label: '编辑',
			submenu: [
				{ role: 'undo', label: '撤销' },
				{ role: 'redo', label: '重做' },
				{ type: 'separator' },
				{ role: 'cut', label: '剪切' },
				{ role: 'copy', label: '复制' },
				{ role: 'paste', label: '粘贴' },
				{ role: 'selectAll', label: '全选' }
			]
		},
		{
			label: '查看',
			submenu: [
				{ role: 'reload', label: '刷新' },
				{ role: 'toggleDevTools', label: '开发者工具' },
				{ type: 'separator' },
				{ role: 'resetZoom', label: '重置缩放' },
				{ role: 'zoomIn', label: '放大' },
				{ role: 'zoomOut', label: '缩小' },
				{ role: 'togglefullscreen', label: '全屏' }
			]
		},
		{
			label: '窗口',
			submenu: [
				{ role: 'minimize', label: '最小化' },
				{ role: 'close', label: '关闭' }
			]
		}
	]);
}

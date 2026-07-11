const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('ocsClient', {
	getConfig: () => ipcRenderer.invoke('config:get'),
	saveConfig: (config) => ipcRenderer.invoke('config:save', config),
	getHealth: () => ipcRenderer.invoke('health:get'),
	getProviders: () => ipcRenderer.invoke('providers:get'),
	listModels: (config) => ipcRenderer.invoke('models:list', config),
	getStats: () => ipcRenderer.invoke('stats:get'),
	testConnection: () => ipcRenderer.invoke('connection:test'),
	testVisionConnection: () => ipcRenderer.invoke('vision-connection:test'),
	testQuestion: (question) => ipcRenderer.invoke('question:test', question),
	getLogs: () => ipcRenderer.invoke('logs:get'),
	clearLogs: () => ipcRenderer.invoke('logs:clear'),
	clearCache: () => ipcRenderer.invoke('cache:clear'),
	getOcsConfig: () => ipcRenderer.invoke('ocs-config:get'),
	verifyOcsConfig: () => ipcRenderer.invoke('ocs-config:verify'),
	openExternal: (url) => ipcRenderer.invoke('external:open', url)
});

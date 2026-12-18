const path = require('node:path');
const { Worker } = require('node:worker_threads');

function parseDocumentFile(filePath, kind, options = {}) {
	const timeoutMs = clampInteger(options.timeoutMs, 1000, 120000, 30000);
	return new Promise((resolve, reject) => {
		if (options.signal?.aborted) {
			reject(createAbortError(options.signal.reason));
			return;
		}

		const worker = new Worker(path.join(__dirname, 'document-parser-worker.js'), {
			workerData: {
				filePath: path.resolve(filePath),
				kind: String(kind),
				limits: {
					maxFileBytes: clampInteger(options.maxFileBytes, 1024 * 1024, 100 * 1024 * 1024, 30 * 1024 * 1024),
					maxArchiveEntries: clampInteger(options.maxArchiveEntries, 100, 20000, 2000),
					maxExpandedBytes: clampInteger(options.maxExpandedBytes, 1024 * 1024, 256 * 1024 * 1024, 64 * 1024 * 1024),
					maxEntryBytes: clampInteger(options.maxEntryBytes, 1024 * 1024, 64 * 1024 * 1024, 12 * 1024 * 1024),
					maxTotalCells: clampInteger(options.maxTotalCells, 1000, 1000000, 200000),
					maxQuestions: clampInteger(options.maxQuestions, 100, 50000, 5000),
					maxEmbeddedImages: clampInteger(options.maxEmbeddedImages, 1, 500, 100),
					maxImageBytes: clampInteger(options.maxImageBytes, 1024 * 1024, 64 * 1024 * 1024, 32 * 1024 * 1024),
					maxTotalImageBytes: clampInteger(options.maxTotalImageBytes, 1024 * 1024, 64 * 1024 * 1024, 20 * 1024 * 1024),
					maxTableRows: clampInteger(options.maxTableRows, 100, 50000, 10000),
					maxColumns: clampInteger(options.maxColumns, 10, 500, 200),
					maxCellCharacters: clampInteger(options.maxCellCharacters, 1000, 1000000, 100000)
				}
			},
			resourceLimits: { maxOldGenerationSizeMb: 128, maxYoungGenerationSizeMb: 32, stackSizeMb: 4 }
		});
		let settled = false;
		let timer;
		const finish = (error, value) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			options.signal?.removeEventListener('abort', onAbort);
			if (error) {
				worker.terminate().catch(() => {});
				reject(error);
			} else {
				resolve(value);
			}
		};
		const onAbort = () => {
			finish(createAbortError(options.signal.reason));
		};
		timer = setTimeout(() => {
			const error = new Error(`文件解析超过 ${Math.ceil(timeoutMs / 1000)} 秒，已停止处理`);
			error.code = 'DOCUMENT_PARSE_TIMEOUT';
			finish(error);
		}, timeoutMs);
		options.signal?.addEventListener('abort', onAbort, { once: true });
		worker.once('message', (message) => {
			if (message?.error) {
				const error = new Error(String(message.error.message || '文件解析失败'));
				error.code = String(message.error.code || 'DOCUMENT_PARSE_FAILED');
				finish(error);
				return;
			}
			finish(null, message);
		});
		worker.once('error', (error) => finish(error));
		worker.once('exit', (code) => {
			if (!settled) finish(new Error(`文件解析工作线程未返回结果而退出 (${code})`));
		});
	});
}

function createAbortError(reason) {
	const error = new Error(reason instanceof Error && reason.message ? reason.message : '文档解析已取消');
	const code = reason?.code;
	error.code = typeof code === 'string' && code ? code : 'DOCUMENT_PARSE_CANCELED';
	return error;
}

function clampInteger(value, min, max, fallback) {
	const parsed = Number.parseInt(value, 10);
	return Number.isFinite(parsed) ? Math.min(max, Math.max(min, parsed)) : fallback;
}

module.exports = { parseDocumentFile };

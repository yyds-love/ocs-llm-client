const { configureUtf8Console } = require('./lib/encoding');
const { flushCache, loadConfig } = require('./lib/config-store');
const { createRuntime, startServer, stopServer } = require('./lib/http-server');

configureUtf8Console();

const config = loadConfig();
const runtime = createRuntime();

const server = startServer(runtime, config.port);

server.on('listening', () => {
	console.log(`OCS LLM client API listening on http://127.0.0.1:${config.port}`);
	console.log('Health check: GET /health');
});

server.on('error', (error) => {
	console.error(`OCS LLM client API failed to start: ${error.message}`);
	if (error.code === 'EADDRINUSE') {
		console.error(
			`Port ${config.port} is already in use. Change the port in the desktop client or close the other instance.`
		);
	}
	process.exitCode = 1;
});

for (const signal of ['SIGINT', 'SIGTERM']) {
	process.once(signal, async () => {
		flushCache();
		await stopServer(runtime);
		process.exit(signal === 'SIGINT' ? 130 : 143);
	});
}

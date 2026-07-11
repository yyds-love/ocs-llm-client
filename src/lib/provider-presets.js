const PROVIDER_PRESETS = [
	{
		id: 'openai',
		name: 'OpenAI',
		baseURL: 'https://api.openai.com/v1',
		model: 'gpt-4o-mini',
		useJsonResponseFormat: true
	},
	{
		id: 'deepseek',
		name: 'DeepSeek 官方 Flash',
		baseURL: 'https://api.deepseek.com',
		model: 'deepseek-v4-flash',
		useJsonResponseFormat: true
	},
	{
		id: 'deepseek-pro',
		name: 'DeepSeek 官方 Pro',
		baseURL: 'https://api.deepseek.com',
		model: 'deepseek-v4-pro',
		useJsonResponseFormat: true
	},
	{
		id: 'asaiuta',
		name: 'Asaiuta 中转',
		baseURL: 'https://api.asaiuta.me/v1',
		model: 'deepseek-chat',
		useJsonResponseFormat: false
	},
	{
		id: 'openai-compatible',
		name: 'OpenAI 兼容中转',
		baseURL: 'https://api.example.com/v1',
		model: '',
		useJsonResponseFormat: false
	},
	{
		id: 'siliconflow',
		name: '硅基流动',
		baseURL: 'https://api.siliconflow.cn/v1',
		model: 'deepseek-ai/DeepSeek-V3',
		useJsonResponseFormat: false
	},
	{
		id: 'ollama',
		name: 'Ollama 本地',
		baseURL: 'http://127.0.0.1:11434/v1',
		model: 'qwen2.5:7b',
		useJsonResponseFormat: false
	},
	{
		id: 'custom',
		name: '自定义',
		baseURL: '',
		model: '',
		useJsonResponseFormat: true
	}
];

module.exports = { PROVIDER_PRESETS };

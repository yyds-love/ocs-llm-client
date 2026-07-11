const DEFAULT_CONFIG = {
	port: 32145,
	baseURL: 'https://api.openai.com/v1',
	apiKey: '',
	model: 'gpt-4o-mini',
	temperature: 0,
	timeoutMs: 60000,
	maxRetries: 1,
	maxCacheItems: 500,
	cacheEnabled: true,
	useJsonResponseFormat: true,
	autoVisionEnabled: true,
	visionBaseURL: '',
	visionApiKey: '',
	visionModel: '',
	visionUseJsonResponseFormat: true,
	visionMaxImages: 4,
	accuracyGuardEnabled: true,
	blockLowConfidence: true,
	minConfidence: 0.75,
	validateReaderAnswerCount: true,
	validateCompletionAnswerCount: true,
	reviewEnabled: true,
	reviewAllAnswers: false,
	blockedAnswerPolicy: 'prefer_review',
	localAdminToken: '',
	systemPrompt:
		'你是一个网课练习题答题助手。请根据题目、题型和选项判断答案。只返回严格 JSON，不要解释。'
};

module.exports = { DEFAULT_CONFIG };

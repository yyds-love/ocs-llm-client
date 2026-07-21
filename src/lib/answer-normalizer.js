const TYPE_LABELS = {
	single: '单选题',
	multiple: '多选题',
	completion: '填空题',
	judgement: '判断题',
	reader: '阅读理解',
	fill: '完形填空'
};
const GROUP_CHOICE_TYPES = new Set(['reader', 'fill']);
const CHOICE_TYPES = new Set(['single', 'multiple', 'judgement', ...GROUP_CHOICE_TYPES]);
const REQUIRED_OPTION_TYPES = new Set(['single', 'multiple', 'reader', 'fill']);
const IMAGE_URL_PATTERN = /(https?:\/\/[^\s"'<>]+|data:image\/[a-zA-Z0-9.+-]+;base64,[a-zA-Z0-9+/=]+)/gi;
const URL_START_PATTERN = /https?:\/\//gi;
const IMAGE_EXTENSION_PATTERN = /\.(png|jpe?g|gif|webp|bmp|svg)(?:[?#]|$)/i;
const LIKELY_IMAGE_URL_PATTERN = /\/(?:image|img|pic|photo|upload|attachment|file)\b|[?&](?:image|img|pic|photo|file)=/i;
const LIKELY_IMAGE_HOST_PATTERN = /(^|\.)((p\.)?ananas\.chaoxing\.com|.*(image|img|pic|photo|cdn|oss|cos|obs|qpic|alicdn|myqcloud|cloudfront).*)$/i;

const TYPE_ALIASES = {
	0: 'single',
	1: 'multiple',
	3: 'completion',
	4: 'judgement',
	14: 'fill',
	15: 'reader',
	single: 'single',
	'单选': 'single',
	'单选题': 'single',
	multiple: 'multiple',
	'多选': 'multiple',
	'多选题': 'multiple',
	completion: 'completion',
	'填空': 'completion',
	'填空题': 'completion',
	judgement: 'judgement',
	judgment: 'judgement',
	'判断': 'judgement',
	'判断题': 'judgement',
	reader: 'reader',
	'阅读理解': 'reader',
	'阅读理解题': 'reader',
	fill: 'fill',
	'完形填空': 'fill',
	'完形填空题': 'fill'
};

function normalizeOptions(options) {
	if (Array.isArray(options)) {
		return options.map((item) => String(item || '').trim()).filter(Boolean);
	}
	if (typeof options === 'string') {
		return options
			.split(/\r?\n|;/)
			.map((item) => item.trim())
			.filter(Boolean);
	}
	return [];
}

function normalizeQuestionPayload(payload) {
	const options = normalizeOptions(payload.options);
	const type = normalizeType(payload.type) || inferType(options);
	const question = normalizeQuestionText(payload.question || payload.title || '', type);
	const imageUrls = extractImageUrls([question, ...options, ...collectImageInputs(payload)]);
	return { question, options, type, imageUrls };
}

function normalizeType(type) {
	const key = String(type ?? '').trim();
	return TYPE_ALIASES[key] || undefined;
}

function inferType(options) {
	if (
		options.length === 2 &&
		options.some((item) => /正确|对|true|是/i.test(item)) &&
		options.some((item) => /错误|错|false|否/i.test(item))
	) {
		return 'judgement';
	}
	if (options.length > 0) return 'single';
	return 'completion';
}

function compactText(value) {
	return String(value || '')
		.replace(/\s+/g, ' ')
		.trim();
}

function normalizeQuestionText(value, type) {
	if (!GROUP_CHOICE_TYPES.has(type)) return compactText(value);
	return String(value || '')
		.replace(/\r\n/g, '\n')
		.split('\n')
		.map((line) => line.trim())
		.filter(Boolean)
		.join('\n');
}

function cacheKey(payload) {
	return JSON.stringify({
		question: payload.question,
		options: payload.options,
		type: payload.type,
		imageUrls: payload.imageUrls || []
	});
}

function buildPrompt(payload) {
	const typeLabel = TYPE_LABELS[payload.type] || payload.type || '未知题型';
	const optionsText = formatOptionsForPrompt(payload);
	const choiceRules = GROUP_CHOICE_TYPES.has(payload.type)
		? [
				'这是组合选择题，题目可能包含阅读材料、多个小题和每个小题的选项。',
				'必须按小题顺序返回每个小题的选项字母，例如 {"answer":["A","C","B"],"confidence":0.8}。',
				'不要返回选项原文，不要合并成一句解释；如果某题不确定，也要从该小题的选项字母中选择最可能的一项。'
		  ]
		: CHOICE_TYPES.has(payload.type)
		? [
				'选择题必须只从上面的选项列表中选择答案，禁止输出选项之外的自拟答案。',
				'如果答案是某个选项，请返回该选项编号（如 "B"）或完整选项原文。',
				'如果题干中有空格或括号，也不能直接填写概念词，必须对应到某个给定选项。'
		  ]
		: createCompletionRules(payload);
	const imageRules = payload.imageUrls?.length
		? [
				`图片数量：${payload.imageUrls.length}`,
				...formatImagePromptReferences(payload.imageUrls),
				'如果题目需要看图，请结合随请求附带的图片内容判断答案。'
		  ]
		: [];

	return [
		`题型：${typeLabel}`,
		`题目：${payload.question}`,
		`${payload.type === 'completion' ? '空位' : '选项'}：\n${optionsText}`,
		...imageRules,
		'请只返回严格 JSON，不要返回解释、Markdown 或代码块。',
		'JSON 格式：{"answer":["答案1"],"confidence":0.8}',
		'单选题返回一个答案；多选题返回多个答案；判断题返回“正确”或“错误”；填空题返回每个空位的答案；阅读理解和完形填空返回每个小题的选项字母。',
		...choiceRules
	].join('\n\n');
}

function validateAnswerPayload(payload) {
	if (!payload.question) throw new Error('题目内容不能为空');
	if (REQUIRED_OPTION_TYPES.has(payload.type) && payload.options.length === 0) {
		throw new Error('选择题缺少选项，无法稳定判断答案。请把 A/B/C/D 等选项传入客户端。');
	}
}

function extractJson(text) {
	const raw = String(text || '')
		.trim()
		.replace(/^```(?:json)?/i, '')
		.replace(/```$/i, '')
		.trim();

	if (isHtmlLikeText(raw)) {
		throw new Error('模型返回了网页 HTML，不是可用答案。请检查模型接口地址是否为 OpenAI 兼容 API 地址。');
	}

	try {
		return JSON.parse(raw);
	} catch {
		const objectMatch = raw.match(/\{[\s\S]*\}/);
		if (objectMatch) return JSON.parse(objectMatch[0]);

		const arrayMatch = raw.match(/\[[\s\S]*\]/);
		if (arrayMatch) return { answer: JSON.parse(arrayMatch[0]) };

		if (raw) return { answer: [raw] };
		throw new Error('模型没有返回可解析的答案');
	}
}

function normalizeModelAnswer(modelText, payload) {
	validateAnswerPayload(payload);
	if (typeof modelText === 'string' && isHtmlLikeText(modelText)) {
		throw new Error('模型返回了网页 HTML，不是可用答案。请检查模型接口地址是否为 OpenAI 兼容 API 地址。');
	}
	const parsed = typeof modelText === 'string' ? extractJson(modelText) : modelText || {};
	const rawAnswer =
		parsed.answer ??
		parsed.answers ??
		parsed.result ??
		parsed.data?.answer ??
		parsed.data?.answers ??
		parsed.choice ??
		parsed.choices;
	const conflictingSingleAnswer = payload.type === 'single' ? compactChoiceLetters(rawAnswer) : '';
	if (conflictingSingleAnswer.length > 1) {
		throw new Error(
			`单选题识别到多个答案字母 ${conflictingSingleAnswer}，可能取到了相邻行答案。请同时核对题干、选项和原图答案列。`
		);
	}

	const answerList = (Array.isArray(rawAnswer) ? rawAnswer : splitAnswerByQuestionType(String(rawAnswer ?? ''), payload)).flatMap((item) =>
		expandCompactChoiceAnswer(String(item || ''), payload)
	);
	if (GROUP_CHOICE_TYPES.has(payload.type)) {
		const normalizedGroupAnswers = normalizeGroupChoiceAnswers(answerList, payload);
		if (normalizedGroupAnswers.length === 0) {
			throw new Error(
				`模型返回的组合题答案未解析到选项字母：${formatRawAnswer(rawAnswer)}。请确认阅读理解题目和选项已完整传入。`
			);
		}
		return {
			answer: normalizedGroupAnswers.join(';'),
			confidence: normalizeConfidence(parsed.confidence),
			raw: parsed
		};
	}

	if (payload.type === 'completion') {
		const normalizedCompletionAnswers = answerList.map((item) => stripCompletionAnswerLabel(item)).filter(Boolean);
		if (normalizedCompletionAnswers.length === 0) {
			throw new Error('模型返回了空填空答案');
		}
		return {
			answer: normalizedCompletionAnswers.join(';'),
			confidence: normalizeConfidence(parsed.confidence),
			raw: parsed
		};
	}

	const normalized = answerList
		.map((item) => matchAnswerToOption(String(item || '').trim(), payload))
		.filter(Boolean);

	if (normalized.length === 0) {
		if (CHOICE_TYPES.has(payload.type) && payload.options.length > 0) {
			throw new Error(
				`模型返回的答案未命中任何选项：${formatRawAnswer(rawAnswer)}。请确认选项已完整传入，或降低随机度后重试。`
			);
		}
		throw new Error('模型返回了空答案');
	}

	const uniqueAnswers = [...new Set(normalized)];
	if (payload.type === 'single' && uniqueAnswers.length > 1) {
		throw new Error(`单选题只能返回一个答案，但模型返回了多个：${uniqueAnswers.join('；')}`);
	}

	return {
		answer: uniqueAnswers.join(';'),
		confidence: normalizeConfidence(parsed.confidence),
		raw: parsed
	};
}

function compactChoiceLetters(value) {
	const text = (Array.isArray(value) ? value.join('') : String(value || ''))
		.replace(/[\s,，、;；|.。:：()（）\[\]【】]/g, '')
		.toUpperCase();
	return /^[A-Z]+$/.test(text) ? text : '';
}

function splitAnswer(answer) {
	if (!answer) return [];
	return answer
		.split(/\s*[;；,，、|]\s*/)
		.map((item) => item.trim())
		.filter(Boolean);
}

function isHtmlLikeText(value) {
	const text = String(value || '').trim().toLowerCase();
	return (
		text.startsWith('<!doctype html') ||
		text.startsWith('<html') ||
		(text.includes('<html') && text.includes('</html>')) ||
		(text.includes('<head') && text.includes('<body')) ||
		(text.includes('<script') && text.includes('</script>'))
	);
}

function splitAnswerByQuestionType(answer, payload) {
	if (payload.type !== 'completion') return splitAnswer(answer);
	return splitCompletionAnswer(answer, payload);
}

function splitCompletionAnswer(answer, payload) {
	const text = String(answer || '').trim();
	if (!text) return [];

	const expected = expectedCompletionAnswerCount(payload.options);
	if (expected <= 1) return [text];

	const lineItems = splitByPattern(text, /\r?\n/);
	if (lineItems.length > 1) return lineItems;

	const strongDelimiterItems = splitByPattern(text, /\s*[;；|]\s*/);
	if (strongDelimiterItems.length > 1) return strongDelimiterItems;

	const weakDelimiterItems = splitByPattern(text, /\s*[,，、]\s*/);
	if (weakDelimiterItems.length === expected) return weakDelimiterItems;

	return [text];
}

function splitByPattern(value, pattern) {
	return String(value || '')
		.split(pattern)
		.map((item) => item.trim())
		.filter(Boolean);
}

function createCompletionRules(payload) {
	const blankCount = expectedCompletionAnswerCount(payload.options);
	if (blankCount > 1) {
		return [
			`这是多空填空题，共 ${blankCount} 个空。`,
			`必须按空位顺序返回 ${blankCount} 个答案，例如 {"answer":["第1空答案","第2空答案"],"confidence":0.8}。`,
			'不要返回“第1空：”这类标签，不要把多个空合并成一句话，不要解释推导过程。'
		];
	}
	return ['填空题返回需要填写的文本；只返回空内答案，不要解释。'];
}

function stripCompletionAnswerLabel(value) {
	return String(value || '')
		.trim()
		.replace(/^(?:第?\s*\d+\s*空|空\s*\d+|答案\s*\d*)\s*[.、:：-]?\s*/i, '')
		.replace(/^[A-Za-z\u4e00-\u9fa5][A-Za-z0-9_\u4e00-\u9fa5]{0,8}\s*[=＝:：]\s*/, '')
		.trim();
}

function formatOptionsForPrompt(payload) {
	if (!payload.options.length) return payload.type === 'completion' ? '无空位信息' : '无选项';
	if (payload.type === 'completion') {
		return payload.options.map((option, index) => `${index + 1}. ${option}`).join('\n');
	}
	if (!GROUP_CHOICE_TYPES.has(payload.type)) {
		return payload.options.map((option, index) => `${optionLabel(index)}. ${option}`).join('\n');
	}
	return getGroupChoiceOptionGroups(payload.options)
		.flatMap((group, groupIndex) =>
			group.map((option, optionIndex) => `第 ${groupIndex + 1} 小题 ${optionLabel(optionIndex)}. ${stripChoicePrefix(option)}`)
		)
		.join('\n');
}

function formatImagePromptReferences(imageUrls = []) {
	const remoteUrls = imageUrls.filter((url) => !String(url || '').startsWith('data:image/'));
	if (!remoteUrls.length) return ['图片已随请求发送，不需要在答案中复述图片内容。'];
	return [`图片链接：\n${remoteUrls.map((url, index) => `${index + 1}. ${url}`).join('\n')}`];
}

function normalizeConfidence(value) {
	const num = Number(value);
	if (!Number.isFinite(num)) return undefined;
	return Math.max(0, Math.min(1, num));
}

function matchAnswerToOption(answer, payload) {
	if (!answer) return '';

	if (payload.type === 'judgement') {
		if (/正确|对|true|是/i.test(answer)) return findJudgementOption(payload.options, true);
		if (/错误|错|false|否/i.test(answer)) return findJudgementOption(payload.options, false);
	}

	const optionFromLetter = matchLetter(answer, payload.options);
	if (optionFromLetter) return optionFromLetter;

	const exact = payload.options.find((option) => option === answer);
	if (exact) return exact;

	const optionFromOrdinal = matchOrdinal(answer, payload.options);
	if (optionFromOrdinal) return optionFromOrdinal;

	const normalizedAnswer = normalizeComparable(answer);
	const normalizedExact = payload.options.find((option) => normalizeComparable(option) === normalizedAnswer);
	if (normalizedExact) return normalizedExact;

	const contains = matchContainedOption(normalizedAnswer, payload.options);
	if (contains) return contains;
	if (CHOICE_TYPES.has(payload.type) && payload.options.length > 0) return '';
	return answer;
}

function matchContainedOption(normalizedAnswer, options) {
	if (!isMeaningfulPartialAnswer(normalizedAnswer)) return '';
	const matches = options.filter((option) => {
		const normalizedOption = normalizeComparable(option);
		if (!isMeaningfulPartialAnswer(normalizedOption)) return false;
		return normalizedOption.includes(normalizedAnswer) || normalizedAnswer.includes(normalizedOption);
	});
	return matches.length === 1 ? matches[0] : '';
}

function isMeaningfulPartialAnswer(value) {
	const text = String(value || '');
	if (text.length < 2) return false;
	if (/^[a-z0-9]+$/i.test(text) && text.length < 3) return false;
	return true;
}

function matchLetter(answer, options) {
	const text = String(answer || '').trim();
	const match =
		text.match(/^[\s（(【\[]*([A-Z])[\s）).、:：】\]]*$/i) ||
		text.match(/^([A-Z])[\s.、:：)）-]+/i) ||
		text.match(/(?:答案|选择|选项|选|为|是)[:：\s]*(?:第)?([A-Z])(?:项|选项)?(?:[\s。.!！]|$)/i);
	if (!match) return '';
	const index = match[1].toUpperCase().charCodeAt(0) - 65;
	return options[index] || '';
}

function matchOrdinal(answer, options) {
	const match = String(answer || '')
		.trim()
		.match(/^(?:第)?([1-9]\d*)(?:项|个|题|\.|、|:|：)?$/);
	if (!match) return '';
	const index = Number(match[1]) - 1;
	return options[index] || '';
}

function findJudgementOption(options, isTrue) {
	const matched = options.find((option) =>
		isTrue ? /正确|对|true|是/i.test(option) : /错误|错|false|否/i.test(option)
	);
	return matched || (isTrue ? '正确' : '错误');
}

function expandCompactChoiceAnswer(answer, payload) {
	const text = answer.trim();
	if (GROUP_CHOICE_TYPES.has(payload.type)) {
		const compact = text.replace(/[\s,，;；、|]/g, '').toUpperCase();
		if (/^[A-D]{2,}$/.test(compact)) return compact.split('');
		return [text];
	}
	if (payload.type !== 'multiple') return [text];
	const compact = text.replace(/[\s,，;；、|]/g, '');
	if (/^[A-Z]{2,}$/i.test(compact)) return compact.toUpperCase().split('');
	return [text];
}

function normalizeGroupChoiceAnswers(answerList, payload) {
	const normalized = [];
	for (let index = 0; index < answerList.length; index += 1) {
		const answer = String(answerList[index] || '').trim();
		const letters = extractChoiceLetters(answer);
		if (letters.length) {
			normalized.push(...letters);
			continue;
		}

		const letterFromOption = matchGroupOptionToLetter(answer, payload.options, index);
		if (letterFromOption) normalized.push(letterFromOption);
	}
	return normalized;
}

function extractChoiceLetters(answer) {
	const text = String(answer || '').trim();
	if (!text) return [];

	const compact = text.replace(/[\s,，;；、|.。:：)）(（\[\]【】]/g, '').toUpperCase();
	if (/^[A-D]{1,20}$/.test(compact)) return compact.split('');

	const labeled = [...text.matchAll(/(?:^|[\s,，;；、|])(?:第?\s*\d+\s*[题小题]?\s*[.、:：-]?\s*)?([A-D])(?:$|[\s,，;；、|).）:：。-])/gi)].map(
		(match) => match[1].toUpperCase()
	);
	if (labeled.length > 1) return labeled;

	const prefixed = text.match(/^(?:第?\s*\d+\s*[题小题]?\s*)?[\s（(【\[]*([A-D])[\s）).、:：】\]-]+/i);
	if (prefixed) return [prefixed[1].toUpperCase()];

	return labeled;
}

function matchGroupOptionToLetter(answer, options, answerIndex) {
	if (!answer || !options.length) return '';
	const normalizedAnswer = normalizeComparable(stripChoicePrefix(answer));
	if (!normalizedAnswer) return '';

	const groups = getGroupChoiceOptionGroups(options);
	const group = groups[answerIndex] || [];
	const localIndex = group.findIndex((option) => normalizeComparable(stripChoicePrefix(option)) === normalizedAnswer);
	if (localIndex >= 0) return optionLabel(localIndex);

	const globalMatch = findOptionInGroups(groups, normalizedAnswer);
	if (globalMatch) return globalMatch;

	return '';
}

function stripChoicePrefix(value) {
	return String(value || '')
		.trim()
		.replace(/^[A-Z][.、:：)）\-\s]+/i, '')
		.trim();
}

function optionLabel(index) {
	if (index >= 0 && index < 26) return String.fromCharCode(65 + index);
	return String(index + 1);
}

function getGroupChoiceOptionGroups(options = []) {
	const normalizedOptions = Array.isArray(options) ? options : [];
	if (normalizedOptions.length === 0) return [];
	if (isAllJudgementPairs(normalizedOptions)) return chunkOptions(normalizedOptions, 2);
	return chunkOptions(normalizedOptions, 4);
}

function expectedCompletionAnswerCount(options = []) {
	const count = Array.isArray(options) ? options.length : 0;
	return count;
}

function isAllJudgementPairs(options) {
	if (options.length < 2 || options.length % 2 !== 0) return false;
	for (let index = 0; index < options.length; index += 2) {
		if (!isJudgementPair(options[index], options[index + 1])) return false;
	}
	return true;
}

function isJudgementPair(left, right) {
	const first = String(left || '');
	const second = String(right || '');
	return (
		(/正确|对|true|是/i.test(first) && /错误|错|false|否/i.test(second)) ||
		(/错误|错|false|否/i.test(first) && /正确|对|true|是/i.test(second))
	);
}

function chunkOptions(options, size) {
	const groups = [];
	for (let index = 0; index < options.length; index += size) {
		groups.push(options.slice(index, index + size));
	}
	return groups;
}

function findOptionInGroups(groups, normalizedAnswer) {
	for (const group of groups) {
		const optionIndex = group.findIndex((option) => normalizeComparable(stripChoicePrefix(option)) === normalizedAnswer);
		if (optionIndex >= 0) return optionLabel(optionIndex);
	}
	return '';
}

function formatRawAnswer(rawAnswer) {
	if (Array.isArray(rawAnswer)) return rawAnswer.join('；');
	return String(rawAnswer ?? '');
}

function normalizeComparable(value) {
	return String(value || '')
		.toLowerCase()
		.replace(/^[a-z][.、:：\s]+/i, '')
		.replace(/\s+/g, '')
		.trim();
}

function extractImageUrls(values) {
	const urls = [];
	for (const value of values) {
		const text = String(value || '');
		for (const match of text.matchAll(IMAGE_URL_PATTERN)) {
			for (const item of splitJoinedUrls(match[0])) {
				const url = cleanupUrl(item);
				if (isImageUrl(url) && !urls.includes(url)) urls.push(url);
			}
		}
	}
	return urls;
}

function splitJoinedUrls(value) {
	const text = String(value || '');
	if (!text || text.startsWith('data:image/')) return [text];

	const starts = [...text.matchAll(URL_START_PATTERN)].map((match) => match.index || 0);
	if (starts.length <= 1) return [text];

	return starts.map((start, index) => text.slice(start, starts[index + 1] || text.length));
}

function collectImageInputs(payload) {
	const values = [];
	for (const key of ['images', 'imageUrls', 'imageURLS', 'imgUrls', 'imgURLS', 'image', 'imageUrl', 'img', 'imgUrl']) {
		const value = payload?.[key];
		if (Array.isArray(value)) {
			values.push(...value);
		} else if (value) {
			values.push(value);
		}
	}
	return values;
}

function cleanupUrl(url) {
	return String(url || '').replace(/[),），。；;！!】\]]+$/g, '').trim();
}

function isImageUrl(url) {
	if (!url) return false;
	if (url.startsWith('data:image/')) return true;
	try {
		const parsed = new URL(url);
		return (
			IMAGE_EXTENSION_PATTERN.test(parsed.pathname) ||
			LIKELY_IMAGE_URL_PATTERN.test(`${parsed.pathname}${parsed.search}`) ||
			LIKELY_IMAGE_HOST_PATTERN.test(parsed.hostname)
		);
	} catch {
		return false;
	}
}

module.exports = {
	normalizeQuestionPayload,
	buildPrompt,
	normalizeModelAnswer,
	validateAnswerPayload,
	cacheKey,
	extractImageUrls,
	collectImageInputs,
	getGroupChoiceOptionGroups,
	expectedCompletionAnswerCount
};

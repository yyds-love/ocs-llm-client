const assert = require('node:assert/strict');
const test = require('node:test');
const { extractDocumentQuestions } = require('../src/services/document-extraction-service');

const config = { baseURL: 'https://model.example/v1', apiKey: 'test-secret', model: 'text-model' };

test('returns multiple source-bound questions per unit and uses only validated answer labels', async () => {
	const text = [
		'1. 原文中的第一题是什么？',
		'A. 甲选项',
		'B. 乙选项',
		'第1题答案：B',
		'2. 原文中的第二题是什么？',
		'A. 丙选项',
		'B. 丁选项',
		'第2题答案：A'
	].join('\n');
	const unit = { id: 'unit-1', locator: { type: 'word_table_row', row: 4 }, payload: { text } };
	const result = await extractDocumentQuestions([unit], config, {
		fetch: responseFor({ questions: [
			{ id: 'unit-1', question: '原文中的第一题是什么？', type: 'single', options: ['A. 甲选项', 'B. 乙选项'], answer: 'B', answerEvidence: '第1题答案：B', locator: { forged: true } },
			{ id: 'unit-1', question: '原文中的第二题是什么？', type: 'single', options: ['A. 丙选项', 'B. 丁选项'], answer: 'A', answerEvidence: '第2题答案：A', locator: { forged: true } },
			{ id: 'unknown-unit', question: '原文中的第二题是什么？', type: 'single', options: ['A. 丙选项'], answer: 'A' }
		] })
	});
	assert.ok(Array.isArray(result.get('unit-1')));
	assert.equal(result.get('unit-1').length, 2);
	assert.equal(result.get('unit-1')[0].question, '原文中的第一题是什么？');
	assert.deepEqual(result.get('unit-1')[0].options, ['A. 甲选项', 'B. 乙选项']);
	assert.equal(result.get('unit-1')[0].answer, 'B');
	assert.equal(result.get('unit-1')[0].answerEvidence, '第1题答案：B');
	assert.equal(result.get('unit-1')[0].locator, undefined);
	assert.equal(result.get('unit-1')[1].answer, 'A');
});

test('restores exact source snippets and refuses model-rewritten text/options', async () => {
	const result = await extractDocumentQuestions([{
		id: 'unit', payload: { text: '題幹：　選項內容？\nA. Ａ型文字\n答案：A' }
	}], config, {
		fetch: responseFor({ questions: [
			{ id: 'unit', question: '選項內容?', type: 'single', options: ['A型文字'], answer: 'A', answerEvidence: '答案：A' },
			{ id: 'unit', question: '模型编造的新题目？', type: 'single', options: ['A. Ａ型文字'], answer: 'A' },
			{ id: 'unit', question: '選項內容?', type: 'single', options: ['模型编造的选项'], answer: 'A' }
		] })
	});
	assert.equal(result.get('unit').length, 1);
	assert.equal(result.get('unit')[0].question, '選項內容？');
	assert.deepEqual(result.get('unit')[0].options, ['Ａ型文字']);
});

test('only accepts a clearly attributable answer label and rejects guesses or other-question answers', async () => {
	const text = '1. 第一道题是什么？\nA. 甲\nB. 乙\n2. 第二道题是什么？\nA. 丙\nB. 丁\n第2题答案：B';
	const result = await extractDocumentQuestions([{
		id: 'unit', payload: { text }
	}], config, {
		fetch: responseFor({ questions: [
			{ id: 'unit', question: '第一道题是什么？', type: 'single', options: ['A. 甲', 'B. 乙'], answer: 'B', answerEvidence: '第2题答案：B' },
			{ id: 'unit', question: '第二道题是什么？', type: 'single', options: ['A. 丙', 'B. 丁'], answer: 'B', answerEvidence: '第2题答案：B' }
		] })
	});
	assert.equal(result.get('unit').length, 2);
	assert.equal(result.get('unit')[0].answer, '');
	assert.equal(result.get('unit')[0].answerSource, 'unknown');
	assert.equal(result.get('unit')[1].answer, 'B');
});

test('does not assign one detached answer to multiple unnumbered questions', async () => {
	const text = [
		'甲问题是什么？', 'A. 甲选项一', 'B. 甲选项二',
		'乙问题是什么？', 'A. 乙选项一', 'B. 乙选项二',
		'答案：A'
	].join('\n');
	const result = await extractDocumentQuestions([{ id: 'unit', payload: { text } }], config, {
		fetch: responseFor({ questions: [
			{ id: 'unit', question: '甲问题是什么？', type: 'single', options: ['A. 甲选项一', 'B. 甲选项二'], answer: 'A', answerEvidence: '答案：A' },
			{ id: 'unit', question: '乙问题是什么？', type: 'single', options: ['A. 乙选项一', 'B. 乙选项二'], answer: 'A', answerEvidence: '答案：A' }
		] })
	});
	assert.equal(result.get('unit').length, 2);
	assert.deepEqual(result.get('unit').map((item) => item.answer), ['', 'A']);
});

test('does not treat a later question as the first question answer when the model omits it', async () => {
	const text = [
		'第一道题的事实是否正确', '第二道题的事实是否正确', '答案：正确'
	].join('\n');
	const result = await extractDocumentQuestions([{ id: 'unit', payload: { text } }], config, {
		fetch: responseFor({ questions: [
			{ id: 'unit', question: '第一道题的事实是否正确', type: 'judgement', options: [], answer: '正确', answerEvidence: '答案：正确' }
		] })
	});
	assert.equal(result.get('unit')[0].answer, '');
	assert.equal(result.get('unit')[0].answerEvidence, '');
	assert.equal(result.get('unit')[0].answerSource, 'unknown');
});

test('does not borrow options from the next question and deduplicates repeated candidates', async () => {
	const text = '1. 第一道问题是什么？\n2. 第二道问题是什么？\nA. 唯一选项甲\nB. 唯一选项乙\n答案：B';
	const result = await extractDocumentQuestions([{ id: 'unit', payload: { text } }], config, {
		fetch: responseFor({ questions: [
			{ id: 'unit', question: '第一道问题是什么？', type: 'single', options: ['A. 唯一选项甲', 'B. 唯一选项乙'], answer: 'B', answerEvidence: '答案：B' },
			{ id: 'unit', question: '第二道问题是什么？', type: 'single', options: ['A. 唯一选项甲', 'B. 唯一选项乙'], answer: 'B', answerEvidence: '答案：B' },
			{ id: 'unit', question: '第二道问题是什么？', type: 'single', options: ['A. 唯一选项甲', 'B. 唯一选项乙'], answer: 'B', answerEvidence: '答案：B' }
		] })
	});
	assert.equal(result.get('unit').length, 1);
	assert.equal(result.get('unit')[0].question, '第二道问题是什么？');
	assert.deepEqual(result.get('unit')[0].options, ['A. 唯一选项甲', 'B. 唯一选项乙']);
	assert.equal(result.get('unit')[0].answer, 'B');
});

test('option validation detects an omitted unnumbered question and preserves source option order', async () => {
	const text = [
		'第一题的说明内容',
		'第二题的说明内容', 'A. 正确选项甲', 'B. 正确选项乙'
	].join('\n');
	const result = await extractDocumentQuestions([{ id: 'unit', payload: { text } }], config, {
		fetch: responseFor({ questions: [
			{ id: 'unit', question: '第一题的说明内容', type: 'single', options: ['A. 正确选项甲', 'B. 正确选项乙'] },
			{ id: 'unit', question: '第二题的说明内容', type: 'single', options: ['B. 正确选项乙', 'A. 正确选项甲'] },
			{ id: 'unit', question: '第二题的说明内容', type: 'single', options: ['A. 正确选项甲', 'B. 正确选项乙'] }
		] })
	});
	assert.equal(result.get('unit').length, 1);
	assert.equal(result.get('unit')[0].question, '第二题的说明内容');
	assert.deepEqual(result.get('unit')[0].options, ['A. 正确选项甲', 'B. 正确选项乙']);
});

test('does not reuse another occurrence of an identical unnumbered answer label', async () => {
	const text = [
		'第一题的事实是否正确', '答案：正确',
		'第二题的事实是否正确', '答案：正确'
	].join('\n');
	const result = await extractDocumentQuestions([{ id: 'unit', payload: { text } }], config, {
		fetch: responseFor({ questions: [
			{ id: 'unit', question: '第一题的事实是否正确', type: 'judgement', options: [], answer: '正确', answerEvidence: '答案：正确' },
			{ id: 'unit', question: '第二题的事实是否正确', type: 'judgement', options: [], answer: '正确', answerEvidence: '答案：正确' }
		] })
	});
	assert.deepEqual(result.get('unit').map((item) => item.answer), ['', '']);
});

test('deduplicates the same source question across candidate types and option subsets', async () => {
	const text = '同一个问题是什么？\nA. 选项甲\nB. 选项乙\n答案：B';
	const result = await extractDocumentQuestions([{ id: 'unit', payload: { text } }], config, {
		fetch: responseFor({ questions: [
			{ id: 'unit', question: '同一个问题是什么？', type: 'completion', options: [], answer: '' },
			{ id: 'unit', question: '同一个问题是什么？', type: 'single', options: ['A. 选项甲'], answer: '' },
			{ id: 'unit', question: '同一个问题是什么？', type: 'single', options: ['A. 选项甲', 'B. 选项乙'], answer: 'B', answerEvidence: '答案：B' }
		] })
	});
	assert.equal(result.get('unit').length, 1);
	assert.equal(result.get('unit')[0].type, 'single');
	assert.deepEqual(result.get('unit')[0].options, ['A. 选项甲', 'B. 选项乙']);
	assert.equal(result.get('unit')[0].answer, 'B');
});

test('duplicate candidates with conflicting numbered answer evidence stay unanswered', async () => {
	const text = '1. 同一个问题是什么？\nA. 选项甲\nB. 选项乙\n第1题答案：A\n第1题答案：B';
	const candidate = { id: 'unit', question: '同一个问题是什么？', type: 'single', options: ['A. 选项甲', 'B. 选项乙'] };
	const result = await extractDocumentQuestions([{ id: 'unit', payload: { text } }], config, {
		fetch: responseFor({ questions: [
			{ ...candidate, answer: 'A', answerEvidence: '第1题答案：A' },
			{ ...candidate, answer: 'B', answerEvidence: '第1题答案：B' },
			{ ...candidate, answer: 'A', answerEvidence: '第1题答案：A' }
		] })
	});
	assert.equal(result.get('unit').length, 1);
	assert.equal(result.get('unit')[0].answer, '');
	assert.equal(result.get('unit')[0].answerEvidence, '');
});

test('accepts a JSON-only code fence but rejects prose outside it', async () => {
	const text = '判断题是什么？\n答案：正确';
	const payload = { questions: [{ id: 'unit', question: '判断题是什么？', type: 'judgement', options: [], answer: '正确', answerEvidence: '答案：正确' }] };
	const fenced = await extractDocumentQuestions([{ id: 'unit', payload: { text } }], config, {
		fetch: responseWithContent(`\`\`\`json\n${JSON.stringify(payload)}\n\`\`\``)
	});
	assert.equal(fenced.get('unit')[0].answer, '正确');
	const plainFence = await extractDocumentQuestions([{ id: 'unit', payload: { text } }], config, {
		fetch: responseWithContent(`\`\`\`\r\n${JSON.stringify(payload)}\r\n\`\`\``)
	});
	assert.equal(plainFence.get('unit')[0].answer, '正确');
	for (const invalid of [
		`以下是结果：\n\`\`\`json\n${JSON.stringify(payload)}\n\`\`\``,
		`\`\`\`json\n${JSON.stringify(payload)}\n\`\`\`\n结果如上`,
		`\`\`\`javascript\n${JSON.stringify(payload)}\n\`\`\``,
		`\`\`\`json\n${JSON.stringify(payload)}\n\`\`\`\n\`\`\`json\n{}\n\`\`\``
	]) {
		await assert.rejects(
			extractDocumentQuestions([{ id: 'unit', payload: { text } }], config, { fetch: responseWithContent(invalid) }),
			{ code: 'DOCUMENT_EXTRACTION_INVALID_RESPONSE' }
		);
	}
});

test('limits extracted candidates to 100 per unit', async () => {
	const questions = Array.from({ length: 101 }, (_, index) => `第${index + 1}题，填空内容${index}是什么？`);
	const text = questions.join('\n');
	const response = { questions: questions.map((question) => ({ id: 'unit', question, type: 'completion', options: [], answer: '' })) };
	const hundred = await extractDocumentQuestions([{ id: 'unit', payload: { text } }], config, {
		fetch: responseFor({ questions: [...response.questions.slice(0, 100), response.questions[0]] })
	});
	assert.equal(hundred.get('unit').length, 100);
	await assert.rejects(
		extractDocumentQuestions([{ id: 'unit', payload: { text } }], config, { fetch: responseFor(response) }),
		{ code: 'DOCUMENT_EXTRACTION_QUESTION_LIMIT' }
	);
});

test('does not follow redirects and validates model IDs before sending credentials', async () => {
	let requestOptions;
	await assert.rejects(
		extractDocumentQuestions([{ id: 'unit', payload: { text: '问题是什么？' } }], config, {
			fetch: async (_url, options) => {
				requestOptions = options;
				return new Response('', { status: 302, headers: { location: 'https://attacker.example/steal' } });
			}
		}),
		{ code: 'DOCUMENT_EXTRACTION_FAILED' }
	);
	assert.equal(requestOptions.redirect, 'error');

	let called = false;
	await assert.rejects(
		extractDocumentQuestions([{ id: 'unit', payload: { text: '问题是什么？' } }], { ...config, model: 'model\nAuthorization: forged' }, {
			fetch: async () => { called = true; return responseFor({ questions: [] })(); }
		}),
		{ code: 'DOCUMENT_EXTRACTION_INVALID_MODEL' }
	);
	assert.equal(called, false);
});

test('reasoning models omit temperature and retry unsupported JSON mode without it', async () => {
	const calls = [];
	const result = await extractDocumentQuestions([{ id: 'unit', payload: { text: '判断题是什么？\n答案：正确' } }], {
		...config,
		model: 'deepseek-r1'
	}, {
		fetch: async (_url, options) => {
			const body = JSON.parse(options.body);
			calls.push(body);
			if (calls.length === 1) {
				return new Response(JSON.stringify({ error: { message: 'response_format json_object unsupported' } }), {
					status: 400,
					headers: { 'content-type': 'application/json' }
				});
			}
			return responseFor({ questions: [{ id: 'unit', question: '判断题是什么？', type: 'judgement', options: [], answer: '正确', answerEvidence: '答案：正确' }] })(undefined, options);
		}
	});
	assert.equal(calls.length, 2);
	assert.equal('temperature' in calls[0], false);
	assert.deepEqual(calls[0].response_format, { type: 'json_object' });
	assert.equal('response_format' in calls[1], false);
	assert.equal(result.get('unit')[0].answer, '正确');
});

test('enforces response byte limit, request timeout, and cancellation', async () => {
	const oversized = new ReadableStream({
		start(controller) {
			controller.enqueue(new Uint8Array(1024 * 1024 + 1));
			controller.close();
		}
	});
	await assert.rejects(
		extractDocumentQuestions([{ id: 'unit', payload: { text: '题目是什么？' } }], config, {
			fetch: async () => new Response(oversized)
		}),
		{ code: 'DOCUMENT_EXTRACTION_RESPONSE_LIMIT' }
	);

	await assert.rejects(
		extractDocumentQuestions([{ id: 'unit', payload: { text: '题目是什么？' } }], config, {
			timeoutMs: 1000,
			fetch: async (_url, options) => new Promise((_resolve, reject) => {
				options.signal.addEventListener('abort', () => reject(options.signal.reason), { once: true });
			})
		}),
		{ code: 'DOCUMENT_EXTRACTION_TIMEOUT' }
	);

	const controller = new AbortController();
	const canceled = extractDocumentQuestions([{ id: 'unit', payload: { text: '题目是什么？' } }], config, {
		signal: controller.signal,
		fetch: async (_url, options) => new Promise((_resolve, reject) => {
			options.signal.addEventListener('abort', () => reject(options.signal.reason), { once: true });
		})
	});
	controller.abort(new Error('用户取消'));
	await assert.rejects(canceled, { code: 'IMPORT_CANCELED' });
});

test('unit count, malformed response, and non-JSON provider errors are explicit', async () => {
	const tooMany = Array.from({ length: 21 }, (_, index) => ({ id: String(index), payload: { text: '题目？' } }));
	await assert.rejects(extractDocumentQuestions(tooMany, config), { code: 'DOCUMENT_EXTRACTION_LIMIT' });
	await assert.rejects(
		extractDocumentQuestions([{ id: 'unit', payload: { text: '题目？' } }], config, {
			fetch: responseFor({ choices: [{ message: { content: 'not json' } }] })
		}),
		{ code: 'DOCUMENT_EXTRACTION_INVALID_RESPONSE' }
	);
	await assert.rejects(
		extractDocumentQuestions([{ id: 'unit', payload: { text: '题目？' } }], config, {
			fetch: async () => new Response(JSON.stringify({ error: { message: 'billing unavailable' } }), {
				status: 400,
				headers: { 'content-type': 'application/json' }
			})
		}),
		{ code: 'DOCUMENT_EXTRACTION_FAILED' }
	);
});

function responseFor(payload) {
	return async (_url, options) => {
		if (options) assert.equal(options.redirect, 'error');
		return responseWithContent(JSON.stringify(payload))();
	};
}

function responseWithContent(content) {
	return async (_url, options) => {
		if (options) assert.equal(options.redirect, 'error');
		const envelope = { choices: [{ message: { content } }] };
		return new Response(JSON.stringify(envelope), { status: 200, headers: { 'content-type': 'application/json' } });
	};
}

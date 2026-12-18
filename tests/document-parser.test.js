const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');
const AdmZip = require('adm-zip');
const { parseDocumentFile } = require('../src/services/document-parser');
const { ImportProcessor, validateExtractedQuestion } = require('../src/services/import-processor');
const { openDatabase } = require('../src/db/database');
const { ImportRepository } = require('../src/db/import-repository');
const { QuestionRepository } = require('../src/db/question-repository');
const { QuestionService } = require('../src/services/question-service');
const { ImportResultService } = require('../src/services/import-result-service');

const WORD_NS = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const REL_NS = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const DRAWING_NS = 'http://schemas.openxmlformats.org/drawingml/2006/main';
const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
const ANSWER_GUARD = { accuracyGuardEnabled: true, blockLowConfidence: true, minConfidence: 0.75 };

test('table option columns follow their labels across CSV, XLSX and DOCX', async (context) => {
	const directory = temporaryDirectory(context);
	for (const kind of ['csv', 'xlsx', 'docx']) {
		const filename = tableFile(directory, `reordered.${kind}`, [
			['question', 'B', 'A', 'answer'],
			['Which option is correct?', 'beta', 'alpha', 'A']
		]);
		const result = await parseDocumentFile(filename, kind);
		assert.equal(result.units.length, 1, kind);
		const [unit] = result.units;
		assert.deepEqual(unit.candidate.options, ['A. alpha', 'B. beta'], kind);
		assert.equal(unit.candidate.answer, 'A');
		assert.match(unit.candidate.answerEvidence, /D2: A/);
		const checked = validateExtractedQuestion(unit.candidate, ANSWER_GUARD);
		assert.equal(checked.validation.allowed, true, kind);
		assert.equal(checked.answer, 'A. alpha', kind);
	}
});

test('ambiguous table option labels and missing values cannot enter the question bank automatically', async (context) => {
	const directory = temporaryDirectory(context);
	const cases = [
		{ name: 'duplicate', header: ['question', 'A', 'A', 'answer'], values: ['Which option is correct?', 'alpha', 'beta', 'A'], warning: /标签重复/ },
		{ name: 'gap', header: ['question', 'A', 'C', 'answer'], values: ['Which option is correct?', 'alpha', 'gamma', 'B'], warning: /标签不连续/ },
		{ name: 'starts-at-b', header: ['question', 'B', 'C', 'answer'], values: ['Which option is correct?', 'beta', 'gamma', 'A'], warning: /未从 A 开始/ },
		{ name: 'missing-middle', header: ['question', 'A', 'B', 'C', 'answer'], values: ['Which option is correct?', 'alpha', '', 'gamma', 'B'], warning: /选项单元格为空/ },
		{ name: 'missing-last', header: ['question', 'A', 'B', 'answer'], values: ['Which option is correct?', 'alpha', '', 'A'], warning: /选项单元格为空/ }
	];
	for (const fixture of cases) {
		const filename = tableFile(directory, `${fixture.name}.csv`, [fixture.header, fixture.values]);
		const result = await parseDocumentFile(filename, 'csv');
		assert.equal(result.units.length, 1, fixture.name);
		assert.equal(result.units[0].candidate, null, fixture.name);
		assert.equal(result.units[0].requiresModel, true, fixture.name);
		assert.ok(result.units[0].warnings.some((warning) => fixture.warning.test(warning)), fixture.name);
		assert.match(result.units[0].text, /Which option is correct/);
		await assertImportRequiresReview(directory, filename, 'csv', result);
	}
});

test('DOCX paragraph options use labels and keep repeated or missing labels for review', async (context) => {
	const directory = temporaryDirectory(context);
	const correct = docxFile(directory, 'paragraph-options.docx', [
		paragraph('1. Which option is correct?'), paragraph('B. beta'), paragraph('A. alpha'), paragraph('answer: A')
	].join(''));
	const [unit] = (await parseDocumentFile(correct, 'docx')).units;
	assert.deepEqual(unit.candidate.options, ['A. alpha', 'B. beta']);
	assert.equal(validateExtractedQuestion(unit.candidate, ANSWER_GUARD).answer, 'A. alpha');
	for (const [name, secondOption] of [['duplicate', 'A. beta'], ['gap', 'C. gamma']]) {
		const filename = docxFile(directory, `${name}-paragraph.docx`, [
			paragraph('1. Which option is correct?'), paragraph('A. alpha'), paragraph(secondOption), paragraph('answer: A')
		].join(''));
		const parsed = await parseDocumentFile(filename, 'docx');
		assert.equal(parsed.units.length, 1);
		assert.equal(parsed.units[0].candidate, null);
		assert.equal(parsed.units[0].requiresModel, true);
		await assertImportRequiresReview(directory, filename, 'docx', parsed);
	}
});

test('DOCX keeps every ambiguous answer block instead of merging questions and replacing answers', async (context) => {
	const directory = temporaryDirectory(context);
	const numberedParagraph = (value) => `<w:p><w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr></w:pPr><w:r><w:t>${value}</w:t></w:r></w:p>`;
	const automaticNumbering = numberedParagraph('The sun rises in the east.') + paragraph('answer: true') +
		numberedParagraph('The sun rises in the west.') + paragraph('answer: false');
	const oneParagraph = '<w:p><w:r><w:t>1. The sun rises in the east.</w:t><w:br/><w:t>answer: true</w:t><w:br/><w:t>2. The sun rises in the west.</w:t><w:br/><w:t>answer: false</w:t></w:r></w:p>';
	for (const [name, content] of [['automatic-numbering', automaticNumbering], ['same-paragraph', oneParagraph]]) {
		const filename = docxFile(directory, `${name}.docx`, content);
		const parsed = await parseDocumentFile(filename, 'docx');
		assert.equal(parsed.units.length, 1, name);
		assert.equal(parsed.units[0].candidate, null, name);
		assert.equal(parsed.units[0].requiresModel, true, name);
		assert.ok(parsed.units[0].warnings.some((warning) => /多个答案字段/.test(warning)), name);
		assert.match(parsed.units[0].text, /answer: true/);
		assert.match(parsed.units[0].text, /answer: false/);
		assert.match(parsed.units[0].text, /rises in the east/);
		assert.match(parsed.units[0].text, /rises in the west/);
		await assertImportRequiresReview(directory, filename, 'docx', parsed);
	}
});

test('DOCX distinguishes decimal values from question numbers in stems and continued paragraphs', async (context) => {
	const directory = temporaryDirectory(context);
	const cases = [
		{ name: 'decimal', lines: ['1.5 plus 0.5 equals what?'], expected: '1.5 plus 0.5 equals what?' },
		{ name: 'numbered-decimal', lines: ['1. 1.5 plus 0.5 equals what?'], expected: '1.5 plus 0.5 equals what?' },
		{ name: 'continued-decimal', lines: ['1. Calculate this sum:', '1.5 plus 0.5 equals what?'], expected: 'Calculate this sum:\n1.5 plus 0.5 equals what?' }
	];
	for (const fixture of cases) {
		const filename = docxFile(directory, `${fixture.name}.docx`, [...fixture.lines, 'answer: 2'].map(paragraph).join(''));
		const parsed = await parseDocumentFile(filename, 'docx');
		assert.equal(parsed.units.length, 1, fixture.name);
		assert.equal(parsed.units[0].candidate.question, fixture.expected, fixture.name);
		assert.equal(parsed.units[0].candidate.answerEvidence, 'answer: 2');
		const checked = validateExtractedQuestion(parsed.units[0].candidate, ANSWER_GUARD);
		assert.equal(checked.validation.allowed, true, fixture.name);
		assert.match(checked.question, /1\.5 plus 0\.5/);
		assert.equal(checked.answer, '2');
	}
});

test('DOCX table cells preserve paragraph boundaries while keeping runs within a paragraph together', async (context) => {
	const directory = temporaryDirectory(context);
	const stem = '<w:tc><w:p><w:r><w:t>Which of </w:t></w:r><w:r><w:t>the</w:t></w:r></w:p>' + paragraph('following is true?') + '</w:tc>';
	const filename = docxFile(directory, 'cell-paragraphs.docx', `<w:tbl>${tableRow(['question', 'answer'])}<w:tr>${stem}<w:tc>${paragraph('yes')}</w:tc></w:tr></w:tbl>`);
	const parsed = await parseDocumentFile(filename, 'docx');
	assert.equal(parsed.units.length, 1);
	assert.equal(parsed.units[0].candidate.question, 'Which of the\nfollowing is true?');
	assert.equal(parsed.units[0].cells.A2.value, 'Which of the\nfollowing is true?');
	const checked = validateExtractedQuestion(parsed.units[0].candidate, ANSWER_GUARD);
	assert.equal(checked.question, 'Which of the following is true?');
	assert.equal(checked.answer, 'yes');
	assert.equal(checked.validation.allowed, true);
});

test('DOCX keeps continued paragraphs, table source positions and embedded image origins', async (context) => {
	const directory = temporaryDirectory(context);
	const document = `<w:document xmlns:w="${WORD_NS}" xmlns:r="${REL_NS}" xmlns:a="${DRAWING_NS}"><w:body>
		${paragraph('1. 跨段题干第一部分')}${paragraph('继续说明并问结果是什么？')}${paragraph('A. 选项甲')}${paragraph('B. 选项乙')}${paragraph('答案：B')}
		<w:p><w:r><w:drawing><a:blip r:embed="rIdImage"/></w:drawing></w:r></w:p>
		<w:tbl>${tableRow(['题干', '答案'])}${tableRow(['表格中的问题是什么？', '明确答案'])}</w:tbl>
	</w:body></w:document>`;
	const filename = archiveFile(directory, 'questions.docx', {
		'word/document.xml': document,
		'word/_rels/document.xml.rels': relationships([['rIdImage', 'media/photo.png']]),
		'word/media/photo.png': PNG
	});
	const result = await parseDocumentFile(filename, 'docx');
	assert.equal(result.units.length, 2);
	assert.match(result.units[0].candidate.question, /跨段题干第一部分\n继续说明/);
	assert.equal(result.units[0].candidate.answer, 'B');
	assert.deepEqual(result.units[0].candidate.options, ['A. 选项甲', 'B. 选项乙']);
	assert.equal(result.units[1].locator.type, 'word_table_row');
	assert.equal(result.units[1].locator.table, 1);
	assert.equal(result.units[1].locator.row, 2);
	assert.deepEqual(result.units[1].locator.cells, ['A2', 'B2']);
	assert.equal(result.images.length, 1);
	assert.equal(result.images[0].locator.paragraph, 6);
	assert.ok(Buffer.from(result.images[0].dataBase64, 'base64').equals(PNG));
});

test('DOCX reads UTF-16 XML and refuses DTD or excessively nested XML', async (context) => {
	const directory = temporaryDirectory(context);
	const xml = `<w:document xmlns:w="${WORD_NS}"><w:body>${paragraph('1. 这是一个问题？')}${paragraph('答案：正确')}</w:body></w:document>`;
	const utf16 = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(xml, 'utf16le')]);
	const filename = archiveFile(directory, 'utf16.docx', { 'word/document.xml': utf16 });
	assert.equal((await parseDocumentFile(filename, 'docx')).units[0].candidate.answer, '正确');
	const dtd = archiveFile(directory, 'dtd.docx', { 'word/document.xml': '<!DOCTYPE test [<!ENTITY x "secret">]>' + xml });
	await assert.rejects(parseDocumentFile(dtd, 'docx'), { code: 'OFFICE_XML_DTD' });
	const nested = archiveFile(directory, 'deep.docx', { 'word/document.xml': '<a>'.repeat(129) + '</a>'.repeat(129) });
	await assert.rejects(parseDocumentFile(nested, 'docx'), { code: 'OFFICE_XML_DEPTH' });
});

test('XLSX preserves sparse header columns and routes formula errors into per-row warnings', async (context) => {
	const directory = temporaryDirectory(context);
	const rows = [
		`<row r="1">${inlineCell('B1', '题干')}${inlineCell('D1', '答案')}${inlineCell('E1', '选项A')}${inlineCell('G1', '选项B')}</row>`,
		`<row r="2">${inlineCell('B2', '稀疏列题目是什么？')}${inlineCell('D2', 'B')}${inlineCell('E2', '甲')}${inlineCell('G2', '乙')}</row>`,
		`<row r="3">${inlineCell('B3', '缓存答案是什么？')}<c r="D3"><f>1+1</f><v>2</v></c></row>`,
		`<row r="4">${inlineCell('B4', '公式缺失答案是什么？')}<c r="D4"><f>1+1</f></c></row>`,
		`<row r="5">${inlineCell('B5', '错误值答案是什么？')}<c r="D5" t="e"><v>#REF!</v></c></row>`
	].join('');
	const filename = xlsxFile(directory, 'sparse.xlsx', `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${rows}</sheetData><mergeCells><mergeCell ref="B2:C2"/><mergeCell ref="B12:C12"/></mergeCells></worksheet>`);
	const result = await parseDocumentFile(filename, 'xlsx');
	assert.equal(result.units.length, 4);
	assert.equal(result.units[0].candidate.question, '稀疏列题目是什么？');
	assert.deepEqual(result.units[0].candidate.options, ['A. 甲', 'B. 乙']);
	assert.equal(result.units[0].candidate.answer, 'B');
	assert.equal(result.units[0].locator.range, 'B2:G2');
	assert.deepEqual(result.units[0].locator.mergedRanges, ['B2:C2']);
	assert.equal(result.units[1].candidate.answer, '2');
	assert.equal(result.units[1].cells.D3.formula, '1+1');
	assert.equal(result.units[2].candidate.answerSource, 'unknown');
	assert.ok(result.units[2].warnings.some((warning) => warning.includes('缓存值')));
	assert.ok(result.units[3].warnings.some((warning) => warning.includes('Excel 错误值')));
});

test('XLSX resolves non-default worksheet names and anchored embedded images', async (context) => {
	const directory = temporaryDirectory(context);
	const sheet = `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="${REL_NS}"><sheetData/><drawing r:id="draw"/></worksheet>`;
	const drawing = `<xdr:wsDr xmlns:xdr="http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing" xmlns:a="${DRAWING_NS}" xmlns:r="${REL_NS}"><xdr:oneCellAnchor><xdr:from><xdr:col>2</xdr:col><xdr:row>4</xdr:row></xdr:from><xdr:pic><a:blip r:embed="picture"/></xdr:pic></xdr:oneCellAnchor></xdr:wsDr>`;
	const filename = xlsxFile(directory, 'images.xlsx', sheet, {
		'xl/worksheets/_rels/custom.xml.rels': relationships([['draw', '../drawings/custom.xml']]),
		'xl/drawings/custom.xml': drawing,
		'xl/drawings/_rels/custom.xml.rels': relationships([['picture', '../media/image.png']]),
		'xl/media/image.png': PNG
	});
	const result = await parseDocumentFile(filename, 'xlsx');
	assert.equal(result.images.length, 1);
	assert.equal(result.images[0].locator.sheetName, '题目表');
	assert.equal(result.images[0].locator.cell, 'C5');
});

test('XLSX reads every worksheet through its relationship and preserves shared rich strings', async (context) => {
	const directory = temporaryDirectory(context);
	const namespace = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
	const sheetA = `<worksheet xmlns="${namespace}"><sheetData><row r="1">${inlineCell('A1', '题干')}${inlineCell('B1', '答案')}</row><row r="2"><c r="A2" t="s"><v>0</v></c>${inlineCell('B2', '甲')}</row></sheetData></worksheet>`;
	const sheetB = `<worksheet xmlns="${namespace}"><sheetData><row r="1">${inlineCell('A1', '题干')}${inlineCell('B1', '答案')}</row><row r="2">${inlineCell('A2', '另一张表的问题是什么？')}${inlineCell('B2', '乙')}</row></sheetData></worksheet>`;
	const filename = archiveFile(directory, 'multiple.xlsx', {
		'xl/workbook.xml': `<workbook xmlns="${namespace}" xmlns:r="${REL_NS}"><sheets><sheet name="第一张表" sheetId="9" r:id="first"/><sheet name="第二张表" sheetId="2" r:id="second"/></sheets></workbook>`,
		'xl/_rels/workbook.xml.rels': relationships([['first', 'worksheets/other-name.xml'], ['second', 'worksheets/next.xml']]),
		'xl/sharedStrings.xml': `<sst xmlns="${namespace}"><si><r><t>共享字符串</t></r><r><t>的问题是什么？</t></r></si></sst>`,
		'xl/worksheets/other-name.xml': sheetA,
		'xl/worksheets/next.xml': sheetB
	});
	const result = await parseDocumentFile(filename, 'xlsx');
	assert.equal(result.units.length, 2);
	assert.equal(result.units[0].locator.sheetName, '第一张表');
	assert.equal(result.units[0].candidate.question, '共享字符串的问题是什么？');
	assert.equal(result.units[1].locator.sheetName, '第二张表');
	assert.equal(result.units[1].candidate.answer, '乙');
});

test('CSV preserves quoted commas, escaped quotes, logical row numbers and missing answers', async (context) => {
	const directory = temporaryDirectory(context);
	const filename = path.join(directory, 'questions.csv');
	fs.writeFileSync(filename, '\ufeff题干,答案,A,B\r\n"含逗号,和换行\n的题目？",B,"选项""甲""",乙\r\n没有答案的问题？,,甲,乙\r\n');
	const result = await parseDocumentFile(filename, 'csv');
	assert.equal(result.encoding, 'utf-8');
	assert.equal(result.units.length, 2);
	assert.equal(result.units[0].candidate.question, '含逗号,和换行\n的题目？');
	assert.equal(result.units[0].candidate.options[0], 'A. 选项"甲"');
	assert.equal(result.units[0].locator.row, 2);
	assert.equal(result.units[1].locator.row, 3);
	assert.equal(result.units[1].candidate.answerSource, 'unknown');
});

test('CSV handles no-header records and detects GB18030 only after strict UTF-8 fails', async (context) => {
	const directory = temporaryDirectory(context);
	const plain = path.join(directory, 'no-header.csv');
	fs.writeFileSync(plain, '第一道题是什么？\n第二道题是什么？');
	const plainResult = await parseDocumentFile(plain, 'csv');
	assert.equal(plainResult.units.length, 2);
	assert.equal(plainResult.units[0].locator.row, 1);
	assert.equal(plainResult.units[0].candidate.answerSource, 'unknown');
	const chinese = path.join(directory, 'gb18030.csv');
	fs.writeFileSync(chinese, Buffer.from([0xcc, 0xe2, 0xc4, 0xbf, 0xce, 0xca, 0xcc, 0xe2, 0xb2, 0xe2, 0xca, 0xd4, 0xca, 0xc7, 0xca, 0xb2, 0xc3, 0xb4, 0xa3, 0xbf]));
	const chineseResult = await parseDocumentFile(chinese, 'csv');
	assert.equal(chineseResult.encoding, 'gb18030');
	assert.equal(chineseResult.units[0].candidate.question, '题目问题测试是什么？');
});

test('CSV rejects malformed quoting and enforces limits on a final row without newline', async (context) => {
	const directory = temporaryDirectory(context);
	const filename = path.join(directory, 'invalid.csv');
	fs.writeFileSync(filename, '题干,答案\n坏"引号,正确');
	await assert.rejects(parseDocumentFile(filename, 'csv'), { code: 'INVALID_CSV' });
	fs.writeFileSync(filename, '题干,答案\n"没有闭合,正确');
	await assert.rejects(parseDocumentFile(filename, 'csv'), { code: 'INVALID_CSV' });
	fs.writeFileSync(filename, ['题干,答案', ...Array(100).fill('问题是什么？,正确')].join('\n'));
	await assert.rejects(parseDocumentFile(filename, 'csv', { maxTableRows: 100 }), { code: 'DOCUMENT_ROW_LIMIT' });
});

test('Office rejects macro content types, repeated paths and escaping relationships', async (context) => {
	const directory = temporaryDirectory(context);
	const document = `<w:document xmlns:w="${WORD_NS}" xmlns:r="${REL_NS}" xmlns:a="${DRAWING_NS}"><w:body><w:p><w:r><w:drawing><a:blip r:embed="photo"/></w:drawing></w:r></w:p></w:body></w:document>`;
	const macro = archiveFile(directory, 'macro.docx', { 'word/document.xml': document, '[Content_Types].xml': '<Types><Override ContentType="application/vnd.ms-word.document.macroEnabled.main+xml"/></Types>' });
	await assert.rejects(parseDocumentFile(macro, 'docx'), { code: 'MACRO_OFFICE_FILE' });
	const duplicate = archiveFile(directory, 'duplicate.docx', { 'word/document.xml': document, 'WORD/DOCUMENT.XML': document });
	await assert.rejects(parseDocumentFile(duplicate, 'docx'), { code: 'OFFICE_ARCHIVE_PATH' });
	const traversal = archiveFile(directory, 'traversal.docx', { 'word/document.xml': document, 'word/_rels/document.xml.rels': relationships([['photo', '../../outside.png']]) });
	await assert.rejects(parseDocumentFile(traversal, 'docx'), { code: 'OFFICE_RELATIONSHIP_PATH' });
	const bomb = archiveFile(directory, 'bomb.docx', { 'word/document.xml': document, 'filler.xml': 'a'.repeat(2 * 1024 * 1024) });
	await assert.rejects(parseDocumentFile(bomb, 'docx'), { code: 'OFFICE_COMPRESSION_RATIO' });
});

test('Office refuses encrypted entries and malformed XML without silently repairing it', async (context) => {
	const directory = temporaryDirectory(context);
	const document = `<w:document xmlns:w="${WORD_NS}"><w:body>${paragraph('题目是什么？')}</w:body></w:document>`;
	const filename = archiveFile(directory, 'encrypted.docx', { 'word/document.xml': document });
	const bytes = fs.readFileSync(filename);
	for (let index = 0; index + 10 < bytes.length; index += 1) {
		const signature = bytes.readUInt32LE(index);
		if (signature === 0x04034b50) bytes.writeUInt16LE(bytes.readUInt16LE(index + 6) | 1, index + 6);
		else if (signature === 0x02014b50) bytes.writeUInt16LE(bytes.readUInt16LE(index + 8) | 1, index + 8);
	}
	fs.writeFileSync(filename, bytes);
	await assert.rejects(parseDocumentFile(filename, 'docx'), { code: 'ENCRYPTED_OFFICE_FILE' });
	const malformed = archiveFile(directory, 'malformed.docx', { 'word/document.xml': `<w:document xmlns:w="${WORD_NS}"><w:body>${paragraph('题目是什么？')}</w:document>` });
	await assert.rejects(parseDocumentFile(malformed, 'docx'), { code: 'INVALID_OFFICE_XML' });
});

test('DOCX enforces image count and total image bytes across repeated references', async (context) => {
	const directory = temporaryDirectory(context);
	const drawing = '<w:p><w:r><w:drawing><a:blip r:embed="photo"/></w:drawing></w:r></w:p>';
	const document = `<w:document xmlns:w="${WORD_NS}" xmlns:r="${REL_NS}" xmlns:a="${DRAWING_NS}"><w:body>${drawing}${drawing}</w:body></w:document>`;
	const filename = archiveFile(directory, 'images.docx', {
		'word/document.xml': document,
		'word/_rels/document.xml.rels': relationships([['photo', 'media/photo.png']]),
		'word/media/photo.png': PNG
	});
	await assert.rejects(parseDocumentFile(filename, 'docx', { maxEmbeddedImages: 1 }), { code: 'DOCUMENT_IMAGE_LIMIT' });
	const paddedImage = Buffer.concat([PNG, require('node:crypto').randomBytes(600 * 1024)]);
	const totalFilename = archiveFile(directory, 'image-total.docx', {
		'word/document.xml': document,
		'word/_rels/document.xml.rels': relationships([['photo', 'media/photo.png']]),
		'word/media/photo.png': paddedImage
	});
	await assert.rejects(parseDocumentFile(totalFilename, 'docx', { maxTotalImageBytes: 1024 * 1024 }), { code: 'DOCUMENT_IMAGE_LIMIT' });
});

test('parser service times out and terminates an unresponsive worker', async () => {
	let terminated = false;
	class UnresponsiveWorker extends EventEmitter {
		terminate() { terminated = true; return Promise.resolve(0); }
	}
	const service = loadParserWithWorker(UnresponsiveWorker);
	await assert.rejects(service.parseDocumentFile('unused.docx', 'docx', { timeoutMs: 1000 }), { code: 'DOCUMENT_PARSE_TIMEOUT' });
	assert.equal(terminated, true);
});

test('parser service rejects a worker that exits cleanly before sending a result', async () => {
	class EmptyWorker extends EventEmitter {
		constructor() { super(); setImmediate(() => this.emit('exit', 0)); }
		terminate() { return Promise.resolve(0); }
	}
	const service = loadParserWithWorker(EmptyWorker);
	await assert.rejects(service.parseDocumentFile('unused.docx', 'docx'), /未返回结果而退出/);
});

test('pre-aborted and active cancellation reject, and a missing file fails explicitly', async (context) => {
	const controller = new AbortController();
	controller.abort();
	await assert.rejects(parseDocumentFile('unused.csv', 'csv', { signal: controller.signal }), (error) => error.name === 'AbortError' || error.code === 'DOCUMENT_PARSE_CANCELED');
	const directory = temporaryDirectory(context);
	const filename = path.join(directory, 'cancel.csv');
	fs.writeFileSync(filename, '题干,答案\n' + '正在解析的问题是什么？,答案\n'.repeat(1000));
	const activeController = new AbortController();
	const parsing = parseDocumentFile(filename, 'csv', { signal: activeController.signal });
	activeController.abort();
	await assert.rejects(parsing, { code: 'DOCUMENT_PARSE_CANCELED' });
	await assert.rejects(parseDocumentFile(path.join(directory, 'missing.csv'), 'csv'), { code: 'DOCUMENT_FILE_UNAVAILABLE' });
});

function temporaryDirectory(context) {
	const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'question-bank-parser-'));
	context.after(() => fs.rmSync(directory, { recursive: true, force: true }));
	return directory;
}

function archiveFile(directory, name, entries) {
	const zip = new AdmZip();
	for (const [entryName, value] of Object.entries(entries)) zip.addFile(entryName, Buffer.isBuffer(value) ? value : Buffer.from(value));
	const filename = path.join(directory, name);
	zip.writeZip(filename);
	return filename;
}

function docxFile(directory, name, body) {
	return archiveFile(directory, name, { 'word/document.xml': `<w:document xmlns:w="${WORD_NS}"><w:body>${body}</w:body></w:document>` });
}

function tableFile(directory, name, rows) {
	const extension = path.extname(name);
	if (extension === '.docx') return docxFile(directory, name, `<w:tbl>${rows.map(tableRow).join('')}</w:tbl>`);
	if (extension === '.xlsx') {
		const worksheetRows = rows.map((values, index) => `<row r="${index + 1}">${values.map((value, column) => inlineCell(`${String.fromCharCode(65 + column)}${index + 1}`, value)).join('')}</row>`).join('');
		return xlsxFile(directory, name, `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${worksheetRows}</sheetData></worksheet>`);
	}
	const filename = path.join(directory, name);
	fs.writeFileSync(filename, rows.map((values) => values.map((value) => `"${String(value).replace(/"/g, '""')}"`).join(',')).join('\r\n'));
	return filename;
}

async function assertImportRequiresReview(directory, filename, kind, parsed) {
	const database = openDatabase(path.join(directory, `${path.basename(filename)}.sqlite`));
	try {
		const imports = new ImportRepository(database);
		const questions = new QuestionRepository(database);
		const processor = new ImportProcessor({ imports, questions, modelConfig: { ...ANSWER_GUARD }, parseDocument: async () => parsed });
		const questionService = new QuestionService({ questions, modelConfig: {} });
		const results = new ImportResultService({ imports, questions, questionService });
		const job = imports.createFiles([{ id: 'review-source', kind, originalName: path.basename(filename), storedPath: filename, mimeType: 'application/octet-stream', sizeBytes: fs.statSync(filename).size }]);
		await processor.process(job.id);
		assert.equal(questions.count(), 0);
		assert.equal(results.get(job.id).summary.saved, 0);
		assert.equal(results.get(job.id).summary.pendingReview, parsed.units.length);
	} finally {
		database.close();
	}
}

function xlsxFile(directory, name, worksheet, extraEntries = {}) {
	return archiveFile(directory, name, {
		'xl/workbook.xml': `<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="${REL_NS}"><sheets><sheet name="题目表" sheetId="1" r:id="worksheet"/></sheets></workbook>`,
		'xl/_rels/workbook.xml.rels': relationships([['worksheet', 'worksheets/custom.xml']]),
		'xl/worksheets/custom.xml': worksheet,
		...extraEntries
	});
}

function relationships(items) {
	return `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${items.map(([id, target]) => `<Relationship Id="${id}" Target="${target}" Type="${REL_NS}/image"/>`).join('')}</Relationships>`;
}

function paragraph(value) {
	return `<w:p><w:r><w:t>${value}</w:t></w:r></w:p>`;
}

function tableRow(values) {
	return `<w:tr>${values.map((value) => `<w:tc>${paragraph(value)}</w:tc>`).join('')}</w:tr>`;
}

function inlineCell(reference, value) {
	return `<c r="${reference}" t="inlineStr"><is><t>${value}</t></is></c>`;
}

function loadParserWithWorker(WorkerClass) {
	const module = { exports: {} };
	const source = fs.readFileSync(path.join(__dirname, '../src/services/document-parser.js'), 'utf8');
	vm.runInNewContext(source, {
		module,
		exports: module.exports,
		__dirname: path.join(__dirname, '../src/services'),
		require(name) { return name === 'node:worker_threads' ? { Worker: WorkerClass } : require(name); },
		setTimeout,
		clearTimeout
	});
	return module.exports;
}

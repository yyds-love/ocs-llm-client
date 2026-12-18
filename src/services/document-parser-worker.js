const fs = require('node:fs');
const path = require('node:path');
const { parentPort, workerData } = require('node:worker_threads');
const yauzl = require('yauzl');
const { DOMParser } = require('@xmldom/xmldom');

const XML_NS = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const DRAWING_NS = 'http://schemas.openxmlformats.org/drawingml/2006/main';
const OFFICE_REL_NS = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const PACKAGE_REL_NS = 'http://schemas.openxmlformats.org/package/2006/relationships';
const MAX_XML_DEPTH = 128;
const MAX_OUTPUT_BYTES = 32 * 1024 * 1024;
const QUESTION_NUMBER_PREFIX = /^\s*(?:\d{1,6}\s*(?:\.(?!\d)|[、)）:])|[（(]\d{1,6}[）)]|第\s*\d+\s*题)\s*/;
const ANSWER_LINE_PATTERN = /^(?:参考答案|正确答案|答案|answer)\s*[:：=]\s*(.*)$/i;
const OPTION_LINE_PATTERN = /^([A-H])\s*[.、:：)）．]\s*(.+)$/i;

main().then(
	(result) => {
		if (Buffer.byteLength(JSON.stringify(result), 'utf8') > MAX_OUTPUT_BYTES) {
			throw documentError('文件解析结果超过安全上限，请拆分文档后重试', 'DOCUMENT_OUTPUT_LIMIT');
		}
		parentPort.postMessage(result);
	}
).catch((error) => parentPort.postMessage({ error: { message: safeErrorMessage(error), code: error.code || 'DOCUMENT_PARSE_FAILED' } }))
	.finally(() => parentPort.close());

async function main() {
	if (workerData.kind === 'csv') return parseCsvFile(workerData.filePath, workerData.limits);
	if (workerData.kind === 'docx' || workerData.kind === 'xlsx') {
		assertFileSize(workerData.filePath, workerData.limits.maxFileBytes);
		const entries = await readOfficeArchive(workerData.filePath, workerData.limits);
		return workerData.kind === 'docx'
			? parseDocx(entries, workerData.limits)
			: parseXlsx(entries, workerData.limits);
	}
	throw documentError('不支持的文档格式', 'UNSUPPORTED_DOCUMENT_FORMAT');
}

function readOfficeArchive(filePath, limits) {
	return new Promise((resolve, reject) => {
		const entries = new Map();
		const names = new Set();
		let zipFile;
		let entryCount = 0;
		let declaredExpandedBytes = 0;
		let settled = false;
		const fail = (error) => {
			if (settled) return;
			settled = true;
			zipFile?.close();
			reject(error);
		};
		yauzl.open(filePath, {
			lazyEntries: true,
			autoClose: true,
			decodeStrings: true,
			validateEntrySizes: true,
			strictFileNames: true
		}, (error, archive) => {
			if (error) return fail(documentError('Office 文件压缩包无效或已损坏', 'INVALID_OFFICE_ARCHIVE'));
			zipFile = archive;
			archive.on('error', (zipError) => fail(zipError));
			archive.on('end', () => {
				if (settled) return;
				settled = true;
				if (entries.has('word/vbaproject.bin') || entries.has('xl/vbaproject.bin')) {
					return reject(documentError('不支持包含宏的 Office 文件', 'MACRO_OFFICE_FILE'));
				}
				const types = entries.get('[content_types].xml')?.toString('utf8') || '';
				if (/macroEnabled|vbaProject/i.test(types)) {
					return reject(documentError('不支持包含宏的 Office 文件', 'MACRO_OFFICE_FILE'));
				}
				resolve(entries);
			});
			archive.on('entry', (entry) => {
				try {
					entryCount += 1;
					if (entryCount > limits.maxArchiveEntries) throw documentError('Office 文件条目数量超过安全上限', 'OFFICE_ARCHIVE_LIMIT');
					const name = validateArchivePath(entry.fileName);
					const normalizedName = name.toLowerCase();
					if (names.has(normalizedName)) throw documentError('Office 文件包含重复的压缩包路径', 'OFFICE_ARCHIVE_PATH');
					names.add(normalizedName);
					if (entry.generalPurposeBitFlag & 0x1) throw documentError('不支持加密的 Office 文件', 'ENCRYPTED_OFFICE_FILE');
					const expanded = Number(entry.uncompressedSize) || 0;
					const compressed = Number(entry.compressedSize) || 0;
					if (expanded > limits.maxEntryBytes) throw documentError('Office 文件中的单个内容超过安全上限', 'OFFICE_ENTRY_LIMIT');
					declaredExpandedBytes += expanded;
					if (declaredExpandedBytes > limits.maxExpandedBytes) throw documentError('Office 文件解压总量超过安全上限', 'OFFICE_ARCHIVE_LIMIT');
					if (expanded > 1024 * 1024 && (!compressed || expanded / compressed > 200)) {
						throw documentError('Office 文件压缩比超过安全上限', 'OFFICE_COMPRESSION_RATIO');
					}
					if (isMacroEntry(name)) throw documentError('不支持包含宏的 Office 文件', 'MACRO_OFFICE_FILE');
					if (!isParserEntry(name) || isDirectory(name)) {
						archive.readEntry();
						return;
					}
					archive.openReadStream(entry, (streamError, stream) => {
						if (streamError) return fail(streamError);
						const chunks = [];
						let size = 0;
						stream.on('data', (chunk) => {
							size += chunk.length;
							if (size > limits.maxEntryBytes || size > expanded) {
								stream.destroy(documentError('Office 文件实际解压内容超过声明或安全上限', 'OFFICE_ENTRY_LIMIT'));
								return;
							}
							chunks.push(Buffer.from(chunk));
						});
						stream.on('error', fail);
						stream.on('end', () => {
							if (size !== expanded) return fail(documentError('Office 文件内容长度校验失败', 'INVALID_OFFICE_ARCHIVE'));
						entries.set(normalizedName, Buffer.concat(chunks, size));
							archive.readEntry();
						});
					});
				} catch (entryError) {
					fail(entryError);
				}
			});
			archive.readEntry();
		});
	});
}

function validateArchivePath(value) {
	const name = String(value || '');
	if (!name || name.includes('\\') || name.startsWith('/') || /^[a-z]:/i.test(name) || name.includes('\0')) {
		throw documentError('Office 文件包含不安全的压缩包路径', 'OFFICE_ARCHIVE_PATH');
	}
	const parts = name.replace(/\/$/, '').split('/');
	if (parts.some((part) => !part || part === '.' || part === '..')) {
		throw documentError('Office 文件包含不安全的压缩包路径', 'OFFICE_ARCHIVE_PATH');
	}
	return name;
}

function isParserEntry(name) {
	const lower = name.toLowerCase();
	return lower.endsWith('.xml') || lower.endsWith('.rels') || lower === '[content_types].xml' || /(^|\/)media\/[^/]+\.(png|jpe?g|gif|webp|tiff?|avif)$/.test(lower);
}

function isMacroEntry(name) {
	return /(^|\/)vbaProject\.bin$/i.test(name) || /\.bin$/i.test(name) && /macro|vba/i.test(name);
}

function isDirectory(name) {
	return name.endsWith('/');
}

function parseDocx(entries, limits) {
	const documentXml = getRequiredEntry(entries, 'word/document.xml');
	const rels = parseRelationships(entries.get('word/_rels/document.xml.rels'), 'word/document.xml');
	const document = parseXml(documentXml, 'DOCX 正文');
	const body = firstDescendant(document, XML_NS, 'body');
	if (!body) throw documentError('DOCX 文件没有可读取的正文', 'INVALID_DOCX');
	const units = [];
	const images = [];
	const warnings = [];
	if (descendants(document, XML_NS, 'ins').length || descendants(document, XML_NS, 'del').length) {
		warnings.push('DOCX 包含修订内容；修订视图未处理，请人工核对');
	}
	if (descendants(document, XML_NS, 'txbxContent').length) {
		warnings.push('DOCX 包含文本框；文本框内容未纳入首版解析');
	}
	if ([...entries.keys()].some((name) => /^word\/(?:header|footer|footnotes|endnotes)\d*\.xml$/i.test(name))) {
		warnings.push('DOCX 包含页眉、页脚或注释区域；首版只解析正文，请人工核对');
	}
	let paragraphIndex = 0;
	let tableIndex = 0;
	let questionCount = 0;
	let totalCells = 0;
	let paragraphGroup = [];
	const flushParagraphGroup = () => {
		if (!paragraphGroup.length) return;
		const text = paragraphGroup.map((item) => item.text).filter(Boolean).join('\n').trim();
		const locator = {
			type: 'paragraph',
			paragraphs: paragraphGroup.map((item) => item.index),
			startParagraph: paragraphGroup[0].index,
			endParagraph: paragraphGroup.at(-1).index
		};
		const textWarnings = getQuestionTextWarnings(text);
		const candidate = parseQuestionText(text);
		if (candidate || looksQuestionLike(text) || textWarnings.length) {
			const groupWarnings = textWarnings.length ? textWarnings : candidate ? [] : ['题目结构不明确，需要核对原文'];
			units.push(createUnit('paragraph', locator, text, candidate, groupWarnings, limits));
			questionCount += candidate ? 1 : 0;
		}
		for (const paragraph of paragraphGroup) {
			for (const drawing of paragraph.drawings) {
				const imageLocator = { type: 'paragraph', paragraph: paragraph.index };
				const image = imageFromRelationship(entries, rels, drawing.relId, `${paragraph.index}:${drawing.index}`, imageLocator, limits);
				if (image) addEmbeddedImage(images, image, limits);
				else warnings.push(`段落 ${paragraph.index} 中有无法读取的嵌入图片`);
			}
		}
		paragraphGroup = [];
	};

	for (const child of elementChildren(body)) {
		if (isElement(child, XML_NS, 'p')) {
			paragraphIndex += 1;
			const text = readWordText(child).trim();
			const drawings = readWordDrawings(child);
			if (!text && !drawings.length) continue;
			if (paragraphGroup.length && text && startsQuestion(text)) flushParagraphGroup();
			if (paragraphGroup.length && text && !isAnswerLine(text) && !isOptionLine(text)) {
				const priorText = paragraphGroup.map((item) => item.text).join('\n');
				const currentStartsStandaloneQuestion = /[?？]/.test(text) && !startsQuestion(paragraphGroup[0].text);
				if (/[?？]/.test(priorText) || currentStartsStandaloneQuestion) flushParagraphGroup();
			}
			paragraphGroup.push({ index: paragraphIndex, text, drawings });
		} else if (isElement(child, XML_NS, 'tbl')) {
			flushParagraphGroup();
			tableIndex += 1;
			const rows = readWordTable(child, tableIndex, limits);
			totalCells += rows.reduce((total, row) => total + row.cells.length, 0);
			if (totalCells > limits.maxTotalCells) throw documentError('DOCX 表格单元格数量超过安全上限', 'DOCUMENT_CELL_LIMIT');
			const mapped = createTableUnits(rows, { type: 'word_table', table: tableIndex }, limits);
			units.push(...mapped);
			questionCount += mapped.filter((unit) => unit.candidate).length;
			for (const row of rows) {
				for (const cell of row.cells) {
					for (const drawing of cell.drawings) {
						const locator = { type: 'word_table_cell', table: tableIndex, row: row.row, column: cell.column };
						const image = imageFromRelationship(entries, rels, drawing.relId, `${tableIndex}:${row.row}:${cell.column}:${drawing.index}`, locator, limits);
						if (image) addEmbeddedImage(images, image, limits);
						else warnings.push(`表格 ${tableIndex} 第 ${row.row} 行含无法读取的嵌入图片`);
					}
				}
			}
		}
		if (units.length > limits.maxQuestions) throw documentError('文档题目数量超过安全上限', 'DOCUMENT_QUESTION_LIMIT');
	}
	flushParagraphGroup();
	return { units: units.filter((unit) => unit.text || unit.candidate), images, warnings, encoding: null };
}

function readWordTable(table, tableIndex, limits) {
	const rows = [];
	for (const [rowIndex, row] of elementChildren(table).filter((element) => isElement(element, XML_NS, 'tr')).entries()) {
		if (rows.length >= limits.maxTableRows) throw documentError('DOCX 表格行数超过安全上限', 'DOCUMENT_ROW_LIMIT');
		let nextColumn = 1;
		const cells = elementChildren(row).filter((element) => isElement(element, XML_NS, 'tc')).map((cell) => {
			const span = Math.max(1, Number(firstDescendant(cell, XML_NS, 'gridSpan')?.getAttributeNS(XML_NS, 'val')) || 1);
			const result = {
				column: nextColumn,
				value: readWordText(cell).trim(),
				drawings: readWordDrawings(cell)
			};
			nextColumn += span;
			return result;
		});
		if (nextColumn - 1 > limits.maxColumns) throw documentError('DOCX 表格列数超过安全上限', 'DOCUMENT_COLUMN_LIMIT');
		rows.push({ row: rowIndex + 1, cells, text: cells.map((cell) => cell.value).filter(Boolean).join(' | ') });
	}
	return rows;
}

function parseXlsx(entries, limits) {
	const workbook = parseXml(getRequiredEntry(entries, 'xl/workbook.xml'), 'XLSX 工作簿');
	const workbookRels = parseRelationships(entries.get('xl/_rels/workbook.xml.rels'), 'xl/workbook.xml');
	const sharedStrings = parseSharedStrings(entries.get('xl/sharedstrings.xml'));
	const sheets = descendants(workbook, '*', 'sheet');
	if (!sheets.length) throw documentError('XLSX 文件没有工作表', 'INVALID_XLSX');
	const units = [];
	const images = [];
	const warnings = [];
	let questionCount = 0;
	let totalRows = 0;
	let totalCells = 0;
	for (const sheetNode of sheets) {
		const sheetName = sheetNode.getAttribute('name') || '工作表';
		const relId = attributeNS(sheetNode, OFFICE_REL_NS, 'id', 'r:id');
		const relationship = workbookRels.get(relId);
		if (!relationship || relationship.external) {
			warnings.push(`工作表“${sheetName}”的内部关系无法解析`);
			continue;
		}
		const sheetPath = resolvePartPath('xl/workbook.xml', relationship.target);
		const sheetXml = entries.get(sheetPath.toLowerCase());
		if (!sheetXml) {
			warnings.push(`工作表“${sheetName}”内容缺失`);
			continue;
		}
		const sheet = parseXml(sheetXml, `工作表 ${sheetName}`);
		const rowNodes = descendants(sheet, '*', 'row');
		const rowRecords = [];
		const merges = descendants(sheet, '*', 'mergeCell').map((node) => node.getAttribute('ref')).filter(Boolean);
		for (const rowNode of rowNodes) {
			if (++totalRows > limits.maxTableRows) throw documentError('XLSX 工作表行数超过安全上限', 'DOCUMENT_ROW_LIMIT');
			const rowAttribute = rowNode.getAttribute('r');
			const rowNumber = rowAttribute ? Number(rowAttribute) : rowRecords.length + 1;
			if (!Number.isSafeInteger(rowNumber) || rowNumber < 1 || rowNumber > limits.maxTableRows) {
				throw documentError('XLSX 行号超过安全上限或格式无效', 'DOCUMENT_ROW_LIMIT');
			}
			const cells = [];
			for (const cellNode of elementChildren(rowNode).filter((element) => element.localName === 'c')) {
				if (++totalCells > limits.maxTotalCells) throw documentError('XLSX 单元格数量超过安全上限', 'DOCUMENT_CELL_LIMIT');
				const reference = cellNode.getAttribute('r') || '';
				const position = parseCellReference(reference);
				if (!position || position.row !== rowNumber) throw documentError('XLSX 单元格地址无效', 'INVALID_XLSX');
				if (position.column > limits.maxColumns) throw documentError('XLSX 表格列号超过安全上限', 'DOCUMENT_COLUMN_LIMIT');
				const raw = readXlsxCell(cellNode, sharedStrings);
				if (raw.warning) warnings.push(`工作表“${sheetName}”单元格 ${reference}：${raw.warning}`);
				if (raw.value || raw.formula || raw.warning) cells.push({ reference, column: columnNumber(reference), value: raw.value, formula: raw.formula, styleIndex: raw.styleIndex, warning: raw.warning });
			}
			if (cells.length > limits.maxColumns) throw documentError('XLSX 表格列数超过安全上限', 'DOCUMENT_COLUMN_LIMIT');
			if (cells.length) rowRecords.push({ row: rowNumber, cells });
		}
		const tableUnits = createSpreadsheetUnits(rowRecords, { type: 'worksheet_row', sheetName, sheetPath, merges }, limits);
		units.push(...tableUnits);
		questionCount += tableUnits.filter((unit) => unit.candidate).length;
		const drawing = firstDescendant(sheet, '*', 'drawing');
		if (drawing) {
			const drawingRelId = attributeNS(drawing, OFFICE_REL_NS, 'id', 'r:id');
			const sheetRelsPath = relationshipsPath(sheetPath);
			const sheetRels = parseRelationships(entries.get(sheetRelsPath.toLowerCase()), sheetPath);
			const drawingRel = sheetRels.get(drawingRelId);
			if (!drawingRel || drawingRel.external) {
				warnings.push(`工作表“${sheetName}”的图片关系无法解析`);
			} else {
				const drawingPath = resolvePartPath(sheetPath, drawingRel.target);
				const drawingXml = entries.get(drawingPath.toLowerCase());
				const drawingRelsPath = relationshipsPath(drawingPath);
				const drawingRels = parseRelationships(entries.get(drawingRelsPath.toLowerCase()), drawingPath);
				if (!drawingXml) {
					warnings.push(`工作表“${sheetName}”的图片内容缺失`);
				} else {
					const drawingDoc = parseXml(drawingXml, `工作表 ${sheetName} 图片`);
					const anchors = [...descendants(drawingDoc, '*', 'twoCellAnchor'), ...descendants(drawingDoc, '*', 'oneCellAnchor')];
					if (!anchors.length && descendants(drawingDoc, '*', 'blip').length) {
						warnings.push(`工作表“${sheetName}”包含无法定位的图片锚点`);
					}
					for (const [index, anchor] of anchors.entries()) {
						const blip = firstDescendant(anchor, DRAWING_NS, 'blip');
						const imageRelId = blip && attributeNS(blip, OFFICE_REL_NS, 'embed', 'r:embed');
						const imageRel = imageRelId && drawingRels.get(imageRelId);
						if (!imageRel || imageRel.external) {
							warnings.push(`工作表“${sheetName}”第 ${index + 1} 个图片关系无法解析`);
							continue;
						}
						const from = firstDescendant(anchor, '*', 'from');
						const rowIndex = Number(firstDescendant(from, '*', 'row')?.textContent);
						const columnIndex = Number(firstDescendant(from, '*', 'col')?.textContent);
						if (!Number.isSafeInteger(rowIndex) || rowIndex < 0 || rowIndex >= limits.maxTableRows) {
							throw documentError('XLSX 图片行锚点超过安全上限', 'DOCUMENT_ROW_LIMIT');
						}
						if (!Number.isSafeInteger(columnIndex) || columnIndex < 0 || columnIndex >= limits.maxColumns) {
							throw documentError('XLSX 图片列锚点超过安全上限', 'DOCUMENT_COLUMN_LIMIT');
						}
						const row = rowIndex + 1;
						const col = columnIndex + 1;
						const locator = { type: 'worksheet_image', sheetName, row, column: col, cell: `${columnName(col)}${row}` };
						const image = imageFromRelationship(entries, drawingRels, imageRelId, `${drawingPath}:${imageRelId}:${index}`, locator, limits, drawingPath);
							if (image) addEmbeddedImage(images, image, limits);
						else warnings.push(`工作表“${sheetName}”单元格 ${locator.cell} 的图片格式无法读取`);
					}
				}
			}
		}
		if (units.length > limits.maxQuestions) throw documentError('文档题目数量超过安全上限', 'DOCUMENT_QUESTION_LIMIT');
	}
	return { units, images, warnings, encoding: null };
}

function readXlsxCell(cell, sharedStrings) {
	const type = cell.getAttribute('t') || '';
	const formulaNode = firstDescendant(cell, '*', 'f');
	const formula = formulaNode?.textContent || '';
	const valueNode = firstDescendant(cell, '*', 'v');
	const raw = valueNode?.textContent ?? '';
	const styleIndex = cell.getAttribute('s') || '';
	let value = raw;
	if (type === 's') {
		const index = Number(raw);
		value = Number.isInteger(index) && index >= 0 && index < sharedStrings.length ? sharedStrings[index] : '';
	} else if (type === 'inlineStr') {
		value = [...descendants(cell, '*', 't')].map((node) => node.textContent || '').join('');
	} else if (type === 'b') {
		value = raw === '1' ? 'TRUE' : raw === '0' ? 'FALSE' : '';
	}
	return {
		value: String(value ?? '').trim(),
		rawValue: String(value ?? ''),
		formula,
		styleIndex,
		warning: formulaNode && !raw
			? '公式没有已保存的缓存值'
			: type === 'e'
				? '单元格是 Excel 错误值'
				: type === 's' && (!Number.isInteger(Number(raw)) || Number(raw) < 0 || Number(raw) >= sharedStrings.length)
					? '共享字符串索引无效'
					: ''
	};
}

function parseSharedStrings(xml) {
	if (!xml) return [];
	const document = parseXml(xml, 'XLSX 共享字符串');
	return descendants(document, '*', 'si').map((item) => [...descendants(item, '*', 't')].map((node) => node.textContent || '').join(''));
}

function parseCsvFile(filePath, limits) {
	assertFileSize(filePath, limits.maxFileBytes);
	const bytes = fs.readFileSync(filePath);
	let text;
	let encoding = 'utf-8';
	try {
		text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
	} catch {
		try {
			text = new TextDecoder('gb18030', { fatal: true }).decode(bytes);
			encoding = 'gb18030';
		} catch {
			throw documentError('CSV 编码无法识别，请另存为 UTF-8 格式', 'CSV_ENCODING_INVALID');
		}
	}
	if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
	const records = parseCsvRecords(text, limits);
	if (!records.length) return { units: [], images: [], warnings: ['CSV 文件没有内容'], encoding };
	const warnings = encoding === 'gb18030' ? ['CSV 已按 GB18030 编码读取'] : [];
	const hasHeader = buildHeaderMap(records[0]).question !== undefined;
	const firstDataRecord = hasHeader ? 1 : 0;
	const rowRecords = records.slice(firstDataRecord).map((values, index) => {
		const rowNumber = index + firstDataRecord + 1;
		return {
			row: rowNumber,
			cells: values.map((value, columnIndex) => ({ reference: `${columnName(columnIndex + 1)}${rowNumber}`, column: columnIndex + 1, value: String(value).slice(0, limits.maxCellCharacters), formula: '', styleIndex: '' }))
		};
	});
	return {
		units: createSpreadsheetUnits(rowRecords, { type: 'csv_row', sheetName: '', sheetPath: '', headerValues: hasHeader ? records[0] : undefined }, limits),
		images: [],
		warnings,
		encoding
	};
}

function parseCsvRecords(text, limits) {
	const rows = [];
	let row = [];
	let field = '';
	let quoted = false;
	let justClosedQuote = false;
	let cellCount = 0;
	const pushField = () => {
		row.push(field);
		cellCount += 1;
		if (row.length > limits.maxColumns) throw documentError('CSV 列数超过安全上限', 'DOCUMENT_COLUMN_LIMIT');
		if (cellCount > limits.maxTotalCells) throw documentError('CSV 单元格数量超过安全上限', 'DOCUMENT_CELL_LIMIT');
		field = '';
		justClosedQuote = false;
	};
	const pushRow = () => {
		if (rows.length >= limits.maxTableRows) throw documentError('CSV 行数超过安全上限', 'DOCUMENT_ROW_LIMIT');
		rows.push(row);
		row = [];
	};
	for (let index = 0; index < text.length; index += 1) {
		const character = text[index];
		if (quoted) {
			if (character === '"' && text[index + 1] === '"') {
				field += '"';
				index += 1;
			} else if (character === '"') {
				quoted = false;
				justClosedQuote = true;
			} else {
				field += character;
			}
		} else if (character === '"') {
			if (field.length !== 0 || justClosedQuote) throw documentError('CSV 引号位置无效', 'INVALID_CSV');
			quoted = true;
		} else if (character === ',') {
			pushField();
		} else if (character === '\n' || character === '\r') {
			if (character === '\r' && text[index + 1] === '\n') index += 1;
			pushField();
			pushRow();
		} else {
			if (justClosedQuote && !/\s/.test(character)) throw documentError('CSV 引号后的内容格式错误', 'INVALID_CSV');
			if (!justClosedQuote) field += character;
		}
		if (field.length > limits.maxCellCharacters) throw documentError('CSV 单元格超过安全长度', 'DOCUMENT_CELL_LIMIT');
	}
	if (quoted) throw documentError('CSV 引号没有闭合', 'INVALID_CSV');
	if (field.length || row.length) {
		pushField();
		pushRow();
	}
	return rows;
}

function assertFileSize(filePath, maxBytes) {
	let size;
	try {
		size = fs.statSync(filePath).size;
	} catch {
		throw documentError('无法读取上传文件', 'DOCUMENT_FILE_UNAVAILABLE');
	}
	if (!Number.isSafeInteger(size) || size < 0 || size > maxBytes) {
		throw documentError('文件大小超过解析上限', 'DOCUMENT_FILE_LIMIT');
	}
}

function addEmbeddedImage(images, image, limits) {
	const totalBytes = images.reduce((total, item) => total + item.sizeBytes, 0);
	if (images.length >= limits.maxEmbeddedImages) throw documentError('文档嵌入图片数量超过安全上限', 'DOCUMENT_IMAGE_LIMIT');
	if (totalBytes + image.sizeBytes > limits.maxTotalImageBytes) {
		throw documentError('文档嵌入图片总大小超过安全上限', 'DOCUMENT_IMAGE_LIMIT');
	}
	images.push(image);
}

function createSpreadsheetUnits(rows, context, limits) {
	if (!rows.length) return [];
	let headerValues = context.headerValues || [];
	let headerRow = 1;
	let headerMap = buildHeaderMap(headerValues);
	if (!context.headerValues) {
		const sample = rows.slice(0, 50);
		for (const row of sample) {
			const lastColumn = Math.max(0, ...row.cells.map((cell) => cell.column));
			const possible = Array(lastColumn).fill('');
			for (const cell of row.cells) possible[cell.column - 1] = cell.value;
			const mapped = buildHeaderMap(possible);
			if (mapped.question !== undefined) {
				headerValues = possible;
				headerRow = row.row;
				headerMap = mapped;
				break;
			}
		}
	}
	const hasHeader = headerMap.question !== undefined;
	const units = [];
	for (const row of rows) {
		if (hasHeader && row.row <= headerRow) continue;
		const nonEmpty = row.cells.filter((cell) => cell.value.trim());
		const relevantCells = row.cells.filter((cell) => cell.value.trim() || cell.warning || cell.formula);
		if (!relevantCells.length) continue;
		const cellMap = new Map(row.cells.map((cell) => [cell.column - 1, cell]));
		let candidate;
		const warnings = row.cells.filter((cell) => cell.warning).map((cell) => `${cell.reference || columnName(cell.column)}：${cell.warning}`);
		if (hasHeader) {
			const questionCell = cellMap.get(headerMap.question);
			const answerCell = headerMap.answer === undefined ? null : cellMap.get(headerMap.answer);
			const optionCells = (headerMap.options || []).map(({ column, label }) => ({ column, label, cell: cellMap.get(column) })).filter((item) => item.cell?.value);
			const optionWarnings = getOptionLabelWarnings((headerMap.options || []).map((item) => item.label));
			if (optionCells.length && optionCells.length !== headerMap.options.length) {
				optionWarnings.push('部分选项单元格为空，需核对选项与答案的对应关系');
			}
			warnings.push(...optionWarnings);
			const mappedCandidate = {
				question: questionCell?.value || '',
				type: (headerMap.type === undefined ? '' : cellMap.get(headerMap.type)?.value) || inferQuestionType(questionCell?.value, optionCells.map((item) => item.cell.value)),
				options: optionCells.map((item) => `${item.label}. ${item.cell.value}`),
				answer: answerCell?.value || '',
				answerEvidence: answerCell?.value ? `${answerCell.reference}: ${answerCell.value}` : '',
				explanation: headerMap.explanation === undefined ? '' : cellMap.get(headerMap.explanation)?.value || '',
				answerSource: answerCell?.value ? 'document' : 'unknown',
				extractionMethod: 'table_header',
				confidence: questionCell?.value ? (answerCell?.value ? 0.98 : 0.94) : 0
			};
			candidate = questionCell?.value && !optionWarnings.length ? mappedCandidate : null;
			if (!answerCell?.value) warnings.push('表格中没有明确答案');
			if (!questionCell?.value) warnings.push('题干单元格为空');
		} else {
			const textCells = nonEmpty.map((cell) => cell.value);
			const text = textCells.join('\n');
			const textWarnings = getQuestionTextWarnings(text);
			warnings.push(...textWarnings);
			candidate = parseQuestionText(text);
			if (candidate && textCells.length > 1 && !textCells.slice(1).every((value) => isOptionLine(value) || isAnswerLine(value))) {
				candidate = null;
			}
			if (!candidate && !textWarnings.length) {
				const first = textCells[0] || '';
				if (looksQuestionLike(first)) candidate = { question: first, options: [], type: 'completion', answer: '', answerSource: 'unknown', extractionMethod: 'row_heuristic', confidence: 0.45 };
			}
			if (candidate) warnings.push('未找到明确的题目表头，请核对列对应关系');
		}
		if (!candidate || !candidate.question) {
			if (relevantCells.length) {
				const unresolvedWarnings = [...warnings];
				if (!unresolvedWarnings.length) unresolvedWarnings.push('题目列无法自动识别');
				const locator = createRowLocator(row, relevantCells, context);
				units.push(createUnit(
					context.type,
					locator,
					relevantCells.map((cell) => `${cell.reference || columnName(cell.column)}: ${cell.value || '[无缓存值]'}`).join('\n'),
					null,
					unresolvedWarnings,
					limits,
					createRawCells(row.cells)
				));
			}
			continue;
		}
		const locator = createRowLocator(row, relevantCells, context);
		units.push(createUnit(context.type, locator, relevantCells.map((cell) => `${cell.reference || columnName(cell.column)}: ${cell.value}`).join('\n'), candidate, warnings, limits, createRawCells(row.cells)));
	}
	return units;
}

function createRowLocator(row, cells, context) {
	const firstColumn = Math.min(...cells.map((cell) => cell.column));
	const lastColumn = Math.max(...cells.map((cell) => cell.column));
	const range = `${columnName(firstColumn)}${row.row}:${columnName(lastColumn)}${row.row}`;
	if (context.type === 'csv_row') {
		return { type: 'csv_record', row: row.row, columns: cells.map((cell) => cell.reference) };
	}
	if (context.type === 'word_table') {
		return {
			type: 'word_table_row',
			table: context.table,
			row: row.row,
			range,
			cells: cells.map((cell) => cell.reference)
		};
	}
	return {
		type: 'worksheet_row',
		sheetName: context.sheetName,
		row: row.row,
		range,
		mergedRanges: (context.merges || []).filter((merge) => rangeIncludesRow(merge, row.row))
	};
}

function rangeIncludesRow(value, row) {
	const match = String(value).match(/^[A-Z]+(\d+):[A-Z]+(\d+)$/i);
	return match ? Number(match[1]) <= row && Number(match[2]) >= row : false;
}

function createRawCells(cells) {
	return Object.fromEntries(cells.map((cell) => [cell.reference, {
		value: cell.rawValue ?? cell.value,
		formula: cell.formula || '',
		styleIndex: cell.styleIndex || '',
		warning: cell.warning || ''
	}]));
}

function buildHeaderMap(values) {
	const map = { options: [] };
	for (const [column, value] of values.entries()) {
		const normalized = normalizeHeader(value);
		if (map.question === undefined && /^(题目|题干|问题|question|title|questiontext)$/.test(normalized)) map.question = column;
		else if (map.answer === undefined && /^(答案|正确答案|参考答案|标准答案|answer|correctanswer)$/.test(normalized)) map.answer = column;
		else if (map.type === undefined && /^(题型|questiontype|type)$/.test(normalized)) map.type = column;
		else if (map.explanation === undefined && /^(解析|说明|explanation|analysis)$/.test(normalized)) map.explanation = column;
		else {
			const option = normalized.match(/^(?:选项)?([a-h])(?:选项)?$/);
			if (option) map.options.push({ column, label: option[1].toUpperCase() });
		}
	}
	map.options.sort((left, right) => left.label.localeCompare(right.label));
	return map;
}

function normalizeHeader(value) {
	return String(value || '').normalize('NFKC').trim().toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
}

function parseQuestionText(value) {
	const lines = String(value || '').split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
	if (getQuestionTextWarnings(value).length) return null;
	let question = '';
	const options = [];
	let answer = '';
	let answerEvidence = '';
	for (const line of lines) {
		const answerMatch = line.match(ANSWER_LINE_PATTERN);
		if (answerMatch) {
			answer = answerMatch[1].trim();
			answerEvidence = line;
			continue;
		}
		const optionMatch = line.match(OPTION_LINE_PATTERN);
		if (optionMatch) {
			options.push(`${optionMatch[1].toUpperCase()}. ${optionMatch[2].trim()}`);
			continue;
		}
		question += `${question ? '\n' : ''}${stripQuestionNumber(line)}`;
	}
	question = question.trim();
	if (!question || !looksQuestionLike(question) && !options.length && !answer) return null;
	options.sort((left, right) => left.charCodeAt(0) - right.charCodeAt(0));
	return {
		question,
		options,
		type: inferQuestionType(question, options),
		answer,
		answerEvidence,
		answerSource: answer ? 'document' : 'unknown',
		extractionMethod: 'paragraph_rule',
		confidence: answer ? 0.86 : 0.78
	};
}

function getQuestionTextWarnings(value) {
	const lines = String(value || '').split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
	const warnings = [];
	if (lines.filter((line) => ANSWER_LINE_PATTERN.test(line)).length > 1) {
		warnings.push('同一文本块中存在多个答案字段，可能包含多道题，需核对题目分组');
	}
	const labels = lines.map((line) => line.match(OPTION_LINE_PATTERN)?.[1]?.toUpperCase()).filter(Boolean);
	warnings.push(...getOptionLabelWarnings(labels));
	return warnings;
}

function getOptionLabelWarnings(labels) {
	const ordered = labels.slice().sort();
	if (new Set(ordered).size !== ordered.length) return ['选项标签重复，需核对选项与答案的对应关系'];
	if (ordered.some((label, index) => label.charCodeAt(0) !== 65 + index)) {
		return ['选项标签不连续或未从 A 开始，需核对选项与答案的对应关系'];
	}
	return [];
}

function inferQuestionType(question, options) {
	const text = String(question || '');
	if (/完形填空/.test(text)) return 'fill';
	if (/阅读理解|阅读下列.{0,12}(?:回答|完成)|根据.{0,12}(?:材料|短文).{0,12}(?:回答|选择)/.test(text)) return 'reader';
	if (/多选|可多选|选择所有|多项选择/.test(text)) return 'multiple';
	if (/判断题|判断正误|是否正确/.test(text)) return 'judgement';
	if (/填空题|简答题/.test(text)) return 'completion';
	if (options.length === 2 && options.some((item) => /正确|对|true|是/i.test(item)) && options.some((item) => /错误|错|false|否/i.test(item))) {
		return 'judgement';
	}
	return options.length ? 'single' : 'completion';
}

function createTableUnits(rows, context, limits) {
	return createSpreadsheetUnits(rows.map((row) => ({
		row: row.row,
		cells: row.cells.map((cell) => ({
			reference: `${columnName(cell.column)}${row.row}`,
			column: cell.column,
			value: cell.value,
			formula: '',
			styleIndex: ''
		}))
	})), { ...context, sheetName: '' }, limits);
}

function createUnit(type, locator, text, candidate, warnings, limits, cells = null) {
	const rawText = String(text || '').slice(0, limits.maxCellCharacters * 4);
	return {
		type: String(type || 'text'),
		locator,
		text: rawText,
		cells,
		candidate,
		requiresModel: Boolean(!candidate && (looksQuestionLike(rawText) || warnings?.length)),
		warnings: Array.isArray(warnings) ? warnings : []
	};
}

function parseRelationships(xml, sourcePart) {
	const relationships = new Map();
	if (!xml) return relationships;
	const document = parseXml(xml, `${sourcePart} 关系`);
	for (const relation of descendants(document, PACKAGE_REL_NS, 'Relationship')) {
		const id = relation.getAttribute('Id');
		const target = relation.getAttribute('Target');
		const external = String(relation.getAttribute('TargetMode') || '').toLowerCase() === 'external';
		if (!id || !target) continue;
		relationships.set(id, { target, external });
	}
	return relationships;
}

function imageFromRelationship(entries, relationships, relId, key, locator, limits, sourcePart = 'word/document.xml') {
	if (!relId || !relationships.has(relId)) return null;
	const relation = relationships.get(relId);
	if (relation.external) return null;
	const target = resolvePartPath(sourcePart, relation.target);
	if (!/(^|\/)media\/[^/]+\.(png|jpe?g|gif|webp|tiff?|avif)$/i.test(target)) return null;
	const bytes = entries.get(target.toLowerCase());
	if (!bytes || !bytes.length || bytes.length > limits.maxImageBytes) return null;
	const format = detectImageFormat(bytes);
	if (!format) return null;
	return {
		key: String(key),
		originalName: `${path.posix.basename(target, path.posix.extname(target))}.${format.extension}`,
		mimeType: format.mimeType,
		sizeBytes: bytes.length,
		locator,
		dataBase64: bytes.toString('base64')
	};
}

function parseXml(input, label) {
	const source = Buffer.isBuffer(input) ? decodeXmlBuffer(input, label) : String(input || '');
	if (!source || source.length > 8 * 1024 * 1024) throw documentError(`${label}超过安全长度或为空`, 'OFFICE_XML_LIMIT');
	if (/<!DOCTYPE|<!ENTITY/i.test(source)) throw documentError(`${label}包含禁止的 XML DTD 或实体声明`, 'OFFICE_XML_DTD');
	if (estimateXmlDepth(source) > MAX_XML_DEPTH) throw documentError(`${label}的 XML 嵌套深度超过上限`, 'OFFICE_XML_DEPTH');
	let parserFailure;
	const parser = new DOMParser({
		onError(level, message) {
		parserFailure = documentError(`${label} XML 格式无效：${String(message).slice(0, 200)}`, 'INVALID_OFFICE_XML');
		throw parserFailure;
		}
	});
	let document;
	try {
		document = parser.parseFromString(source, 'application/xml');
	} catch (error) {
		if (parserFailure) throw parserFailure;
		throw documentError(`${label} XML 无法解析：${String(error?.message || error).slice(0, 200)}`, 'INVALID_OFFICE_XML');
	}
	if (document.getElementsByTagName('parsererror').length) throw documentError(`${label} XML 格式无效`, 'INVALID_OFFICE_XML');
	return document;
}

function decodeXmlBuffer(buffer, label) {
	try {
		if (buffer.length >= 2 && buffer[0] === 0xff && buffer[1] === 0xfe) {
			return new TextDecoder('utf-16le', { fatal: true }).decode(buffer.subarray(2));
		}
		if (buffer.length >= 2 && buffer[0] === 0xfe && buffer[1] === 0xff) {
			return new TextDecoder('utf-16be', { fatal: true }).decode(buffer.subarray(2));
		}
		if (buffer.length >= 4 && buffer[0] === 0x3c && buffer[1] === 0 && buffer[2] === 0x3f && buffer[3] === 0) {
			return new TextDecoder('utf-16le', { fatal: true }).decode(buffer);
		}
		if (buffer.length >= 4 && buffer[0] === 0 && buffer[1] === 0x3c && buffer[2] === 0 && buffer[3] === 0x3f) {
			return new TextDecoder('utf-16be', { fatal: true }).decode(buffer);
		}
		return new TextDecoder('utf-8', { fatal: true }).decode(buffer);
	} catch {
		throw documentError(`${label} XML 编码无效`, 'INVALID_OFFICE_XML');
	}
}

function estimateXmlDepth(source) {
	let depth = 0;
	let maxDepth = 0;
	let index = 0;
	while (index < source.length) {
		const start = source.indexOf('<', index);
		if (start < 0) break;
		if (source.startsWith('<!--', start)) {
			const end = source.indexOf('-->', start + 4);
			if (end < 0) return MAX_XML_DEPTH + 1;
			index = end + 3;
			continue;
		}
		if (source.startsWith('<![CDATA[', start)) {
			const end = source.indexOf(']]>', start + 9);
			if (end < 0) return MAX_XML_DEPTH + 1;
			index = end + 3;
			continue;
		}
		if (source.startsWith('<?', start)) {
			const end = source.indexOf('?>', start + 2);
			if (end < 0) return MAX_XML_DEPTH + 1;
			index = end + 2;
			continue;
		}
		let quote = '';
		let end = start + 1;
		for (; end < source.length; end += 1) {
			const character = source[end];
			if (quote) {
				if (character === quote) quote = '';
			} else if (character === '"' || character === "'") {
				quote = character;
			} else if (character === '>') {
				break;
			}
		}
		if (end >= source.length) return MAX_XML_DEPTH + 1;
		const tag = source.slice(start, end + 1);
		if (tag.startsWith('</')) depth = Math.max(0, depth - 1);
		else if (!tag.startsWith('<!') && !tag.endsWith('/>')) {
			depth += 1;
			maxDepth = Math.max(maxDepth, depth);
			if (maxDepth > MAX_XML_DEPTH) return maxDepth;
		}
		index = end + 1;
	}
	return maxDepth;
}

function resolvePartPath(basePart, target) {
	const raw = String(target || '');
	let value;
	try {
		value = decodeURIComponent(raw);
	} catch {
		throw documentError('Office 文件关系路径编码无效', 'OFFICE_RELATIONSHIP_PATH');
	}
	if (!value || /^[a-z][a-z0-9+.-]*:/i.test(value) || /[\\\0?#]/.test(value) || /%(?:2f|5c)/i.test(raw)) {
		throw documentError('Office 文件关系路径无效', 'OFFICE_RELATIONSHIP_PATH');
	}
	const base = value.startsWith('/') ? '' : path.posix.dirname(basePart);
	const normalized = path.posix.normalize(path.posix.join(base, value.replace(/^\/+/, '')));
	if (normalized === '..' || normalized.startsWith('../') || normalized.startsWith('/')) {
		throw documentError('Office 文件关系路径越界', 'OFFICE_RELATIONSHIP_PATH');
	}
	return normalized;
}

function relationshipsPath(part) {
	return path.posix.join(path.posix.dirname(part), '_rels', `${path.posix.basename(part)}.rels`);
}

function getRequiredEntry(entries, name) {
	const value = entries.get(String(name).toLowerCase());
	if (!value) throw documentError(`Office 文件缺少 ${name}`, 'INVALID_OFFICE_FILE');
	return value;
}

function parseQuestionTextSafe(value) {
	try { return parseQuestionText(value); } catch { return null; }
}

function readWordText(element) {
	let text = '';
	const visit = (node) => {
		for (const child of Array.from(node.childNodes || [])) {
			if (child.nodeType === 3) continue;
			if (isElement(child, XML_NS, 't')) text += child.textContent || '';
			else if (isElement(child, XML_NS, 'tab')) text += '\t';
			else if (isElement(child, XML_NS, 'br') || isElement(child, XML_NS, 'cr')) text += '\n';
			else if (isElement(child, XML_NS, 'txbxContent')) continue;
			else if (isElement(child, XML_NS, 'p')) {
				visit(child);
				text += '\n';
			}
			else visit(child);
		}
	};
	visit(element);
	return text;
}

function readWordDrawings(element) {
	const result = [];
	for (const node of descendants(element, DRAWING_NS, 'blip')) {
		const relId = attributeNS(node, OFFICE_REL_NS, 'embed', 'r:embed');
		if (relId) result.push({ relId, index: result.length + 1 });
	}
	return result;
}

function readSharedStringsSafe(entries) {
	try { return parseSharedStrings(entries.get('xl/sharedstrings.xml')); } catch { return []; }
}

function descendants(node, namespace, localName) {
	if (!node?.getElementsByTagNameNS) return [];
	return Array.from(node.getElementsByTagNameNS(namespace, localName));
}

function firstDescendant(node, namespace, localName) {
	return descendants(node, namespace, localName)[0] || null;
}

function elementChildren(node) {
	return Array.from(node?.childNodes || []).filter((child) => child.nodeType === 1);
}

function isElement(node, namespace, localName) {
	return node?.nodeType === 1 && node.namespaceURI === namespace && node.localName === localName;
}

function attributeNS(node, namespace, localName, fallbackName) {
	return node?.getAttributeNS?.(namespace, localName) || node?.getAttribute?.(fallbackName) || '';
}

function startsQuestion(text) {
	return QUESTION_NUMBER_PREFIX.test(String(text || ''));
}

function isAnswerLine(text) {
	return ANSWER_LINE_PATTERN.test(String(text || '').trim());
}

function isOptionLine(text) {
	return OPTION_LINE_PATTERN.test(String(text || '').trim());
}

function stripQuestionNumber(text) {
	return String(text || '').replace(QUESTION_NUMBER_PREFIX, '').trim();
}

function looksQuestionLike(text) {
	const value = String(text || '').trim();
	return value.length >= 4 && (/[？?]/.test(value) || startsQuestion(value) || /^(?:题干|题目|question)\s*[:：]/i.test(value));
}

function columnNumber(reference) {
	const letters = String(reference || '').match(/^[A-Z]+/i)?.[0]?.toUpperCase() || '';
	let value = 0;
	for (const character of letters) value = value * 26 + character.charCodeAt(0) - 64;
	return value;
}

function parseCellReference(reference) {
	const match = String(reference || '').match(/^([A-Z]{1,3})([1-9]\d*)$/i);
	if (!match) return null;
	const column = columnNumber(match[1]);
	const row = Number(match[2]);
	return Number.isSafeInteger(row) ? { column, row } : null;
}

function columnName(number) {
	let value = Math.max(1, Number(number) || 1);
	let result = '';
	while (value > 0) {
		const remainder = (value - 1) % 26;
		result = String.fromCharCode(65 + remainder) + result;
		value = Math.floor((value - 1) / 26);
	}
	return result;
}

function detectImageFormat(bytes) {
	if (bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) return { extension: 'png', mimeType: 'image/png' };
	if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return { extension: 'jpg', mimeType: 'image/jpeg' };
	if (bytes.length >= 6 && ['GIF87a', 'GIF89a'].includes(bytes.subarray(0, 6).toString('ascii'))) return { extension: 'gif', mimeType: 'image/gif' };
	if (bytes.length >= 12 && bytes.subarray(0, 4).toString('ascii') === 'RIFF' && bytes.subarray(8, 12).toString('ascii') === 'WEBP') return { extension: 'webp', mimeType: 'image/webp' };
	if (bytes.length >= 4 && ['49492a00', '4d4d002a', '49492b00', '4d4d002b'].includes(bytes.subarray(0, 4).toString('hex'))) return { extension: 'tiff', mimeType: 'image/tiff' };
	if (bytes.length >= 16 && bytes.subarray(4, 8).toString('ascii') === 'ftyp' && /(?:avif|avis)/.test(bytes.subarray(8, 32).toString('ascii'))) return { extension: 'avif', mimeType: 'image/avif' };
	return null;
}

function documentError(message, code) {
	const error = new Error(message);
	error.code = code;
	return error;
}

function safeErrorMessage(error) {
	const message = String(error?.message || '文件解析失败').replace(/[\r\n\0]/g, ' ').slice(0, 300);
	return message || '文件解析失败';
}

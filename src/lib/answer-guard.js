const GROUP_CHOICE_TYPES = new Set(['reader', 'fill']);
const { expectedCompletionAnswerCount, getGroupChoiceOptionGroups } = require('./answer-normalizer');

function shouldRunAnswerReview(config, payload, result) {
	if (!config.accuracyGuardEnabled || !config.reviewEnabled) return false;
	if (!result?.answer) return false;
	if (config.reviewAllAnswers) return true;
	if (payload.imageUrls?.length) return true;
	if (GROUP_CHOICE_TYPES.has(payload.type)) return true;
	if (payload.type === 'completion' && expectedCompletionAnswerCount(payload.options) > 1) return true;

	const confidence = Number(result.confidence);
	const threshold = Number(config.minConfidence || 0.75);
	return Number.isFinite(confidence) && confidence < Math.min(0.95, threshold + 0.1);
}

function evaluateAnswerGuard(config, payload, result, review) {
	if (!config.accuracyGuardEnabled) {
		return { allowed: true, issues: [], warnings: [], answerCount: countAnswers(result?.answer) };
	}

	const issues = [];
	const warnings = [];
	const answerCount = countAnswers(result?.answer);
	const confidence = Number(result?.confidence);
	const threshold = Number(config.minConfidence || 0.75);

	if (!result?.answer) {
		issues.push('模型没有返回可用答案');
	}
	if (isHtmlLikeAnswer(result?.answer)) {
		issues.push('模型返回了网页 HTML，不是可用答案');
	}

	if (config.blockLowConfidence && Number.isFinite(confidence) && confidence < threshold) {
		issues.push(`置信度 ${Math.round(confidence * 100)}% 低于阈值 ${Math.round(threshold * 100)}%`);
	} else if (!Number.isFinite(confidence)) {
		warnings.push('模型未返回置信度');
	}

	if (payload.type === 'single' && answerCount !== 1) {
		issues.push(`单选题需要 1 个答案，当前返回 ${answerCount} 个`);
	}

	if (config.validateReaderAnswerCount && payload.type === 'reader') {
		const expected = expectedReaderAnswerCount(payload.options);
		if (expected > 0 && answerCount !== expected) {
			issues.push(`阅读理解预计 ${expected} 个小题答案，当前返回 ${answerCount} 个`);
		}
	}

	if (config.validateCompletionAnswerCount && payload.type === 'completion') {
		const expected = expectedCompletionAnswerCount(payload.options);
		if (expected > 1 && answerCount !== expected) {
			issues.push(`填空题预计 ${expected} 个空位答案，当前返回 ${answerCount} 个`);
		}
	}

	if (config.reviewEnabled && review?.checked) {
		if (review.error) {
			issues.push(`二次复核调用失败：${review.error}`);
		} else if (!review.passed) {
			issues.push(`二次复核不一致：初答 ${result.answer}，复核 ${review.answer || '空'}`);
		}
		if (Number.isFinite(Number(review.confidence)) && Number(review.confidence) < threshold) {
			issues.push(`复核置信度 ${Math.round(Number(review.confidence) * 100)}% 低于阈值 ${Math.round(threshold * 100)}%`);
		}
	}

	return {
		allowed: issues.length === 0,
		issues,
		warnings,
		answerCount,
		expectedAnswerCount: payload.type === 'reader' ? expectedReaderAnswerCount(payload.options) : undefined,
		expectedBlankCount: payload.type === 'completion' ? expectedCompletionAnswerCount(payload.options) : undefined,
		review
	};
}

function countAnswers(answer) {
	if (!answer) return 0;
	return String(answer)
		.split(/\s*[;；,，、|]\s*/)
		.map((item) => item.trim())
		.filter(Boolean).length;
}

function expectedReaderAnswerCount(options = []) {
	return getGroupChoiceOptionGroups(options).length;
}

function isHtmlLikeAnswer(answer) {
	const text = String(answer || '').trim().toLowerCase();
	return (
		text.startsWith('<!doctype html') ||
		text.startsWith('<html') ||
		(text.includes('<html') && text.includes('</html>')) ||
		(text.includes('<head') && text.includes('<body')) ||
		(text.includes('<script') && text.includes('</script>'))
	);
}

module.exports = {
	shouldRunAnswerReview,
	evaluateAnswerGuard,
	countAnswers,
	expectedReaderAnswerCount,
	isHtmlLikeAnswer
};

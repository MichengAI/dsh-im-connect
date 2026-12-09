import { replyText, resolveLocalizedText } from './command-locale.js';
/** IM 审批等待上限。到期按取消结束，不按用户拒绝。 */
export const APPROVAL_WAIT_MS = 5 * 60 * 1000;
const APPROVAL_REASON_MAX_CHARS = 600;
const APPROVAL_ARGS_MAX_CHARS = 500;
const APPROVAL_SINGLE_FIELD_MAX_CHARS = 280;
const APPROVAL_TRUNCATION_TOLERANCE = 32;
const BOUNDED_RAW_SCAN_LIMIT = 8192;
const PRIORITY_ARG_KEYS = [
    'command', 'cmd', 'script', 'file_path', 'path', 'target_path',
    'url', 'query', 'pattern', 'workdir', 'cwd',
    'description', 'reason', 'content', 'text', 'code',
];
const COMMAND_ARG_KEYS = new Set(['command', 'cmd', 'script', 'code']);
/** 按码元边界安全切片，避免把 UTF-16 代理对拆成孤立代理。 */
function sliceSafeWindow(value, start, end) {
    let safeStart = Math.max(0, start);
    let safeEnd = Math.min(value.length, end);
    if (safeStart > 0 && safeStart < value.length) {
        const code = value.charCodeAt(safeStart);
        const prev = value.charCodeAt(safeStart - 1);
        if (code >= 0xDC00 && code <= 0xDFFF && prev >= 0xD800 && prev <= 0xDBFF) {
            safeStart++;
        }
    }
    if (safeEnd > safeStart && safeEnd < value.length) {
        const code = value.charCodeAt(safeEnd - 1);
        const next = value.charCodeAt(safeEnd);
        if (code >= 0xD800 && code <= 0xDBFF && next >= 0xDC00 && next <= 0xDFFF) {
            safeEnd--;
        }
    }
    return value.slice(safeStart, safeEnd);
}
function isWhitespaceCode(code) {
    return (code === 0x20 ||
        (code >= 0x09 && code <= 0x0d) ||
        code === 0xa0 ||
        code === 0x1680 ||
        (code >= 0x2000 && code <= 0x200a) ||
        code === 0x2028 ||
        code === 0x2029 ||
        code === 0x202f ||
        code === 0x205f ||
        code === 0x3000 ||
        code === 0xfeff);
}
function firstNonWhitespaceIndex(value) {
    for (let i = 0; i < value.length; i++) {
        if (!isWhitespaceCode(value.charCodeAt(i)))
            return i;
    }
    return -1;
}
function lastNonWhitespaceIndex(value) {
    for (let i = value.length - 1; i >= 0; i--) {
        if (!isWhitespaceCode(value.charCodeAt(i)))
            return i;
    }
    return -1;
}
function clipHeadCodePoints(value, max, tolerance = 0) {
    if (value.length <= max + tolerance)
        return { text: value, clipped: false };
    const chars = [...value];
    if (chars.length <= max + tolerance)
        return { text: value, clipped: false };
    return { text: `${chars.slice(0, Math.max(1, max - 1)).join('')}…`, clipped: true };
}
/** 对长命令或脚本做头尾保留截断，确保末尾危险指令留在可见区域。 */
function clipMiddleCodePoints(headText, tailText, max, forceClipped = false, tolerance = 0) {
    const headChars = [...headText];
    if (tailText === undefined) {
        if (!forceClipped && headChars.length <= max + tolerance)
            return { text: headText, clipped: false };
        if (max <= 4)
            return { text: `${headChars.slice(0, Math.max(1, max - 1)).join('')}…`, clipped: true };
        const multiline = headText.includes('\n');
        const sep = multiline ? '\n…\n' : ' … ';
        const available = max - sep.length;
        const tailBudget = Math.max(1, Math.floor(available * 0.35));
        const headBudget = Math.max(1, available - tailBudget);
        return {
            text: `${headChars.slice(0, headBudget).join('')}${sep}${headChars.slice(headChars.length - tailBudget).join('')}`,
            clipped: true,
        };
    }
    const tailChars = [...tailText];
    const multiline = headText.includes('\n') || tailText.includes('\n');
    const sep = max <= 4 ? '…' : (multiline ? '\n…\n' : ' … ');
    const available = Math.max(2, max - sep.length);
    let tailBudget = Math.max(1, Math.floor(available * 0.35));
    let headBudget = Math.max(1, available - tailBudget);
    if (headChars.length < headBudget) {
        headBudget = headChars.length;
        tailBudget = Math.min(tailChars.length, available - headBudget);
    }
    else if (tailChars.length < tailBudget) {
        tailBudget = tailChars.length;
        headBudget = Math.min(headChars.length, available - tailBudget);
    }
    return {
        text: `${headChars.slice(0, headBudget).join('')}${sep}${tailChars.slice(tailChars.length - tailBudget).join('')}`,
        clipped: true,
    };
}
function normalizeCommandText(value) {
    return value
        .replace(/\r\n?/g, '\n')
        .split('\n')
        .map((line) => line.replace(/[^\S\n]+/g, ' ').trim())
        .join('\n')
        .replace(/\n{3,}/g, '\n\n')
        .trim();
}
function formatSingleLineBounded(value, max, tolerance = 0) {
    if (value.length <= max + tolerance) {
        return { text: value.replace(/\s+/g, ' ').trim(), clipped: false };
    }
    const first = firstNonWhitespaceIndex(value);
    if (first === -1)
        return { text: '', clipped: false };
    const windowLimit = Math.max(BOUNDED_RAW_SCAN_LIMIT, max * 8);
    const last = lastNonWhitespaceIndex(value);
    if (last - first + 1 <= windowLimit) {
        const flat = sliceSafeWindow(value, first, last + 1).replace(/\s+/g, ' ').trim();
        return clipHeadCodePoints(flat, max, tolerance);
    }
    const headSlice = sliceSafeWindow(value, first, Math.min(last + 1, first + windowLimit));
    const flatHead = headSlice.replace(/\s+/g, ' ').trim();
    const clipped = clipHeadCodePoints(flatHead, max, tolerance);
    if (clipped.clipped)
        return clipped;
    // 中间存在超大空白块导致 headSlice 折叠后不足 max，但后面仍有非空白内容时，保留可见省略标记。
    const headChars = [...flatHead];
    return {
        text: `${headChars.slice(0, Math.max(1, max - 1)).join('')}…`,
        clipped: true,
    };
}
function formatCommandBounded(value, max, tolerance = 0) {
    if (value.length <= max + tolerance) {
        return { text: normalizeCommandText(value), clipped: false };
    }
    const first = firstNonWhitespaceIndex(value);
    if (first === -1)
        return { text: '', clipped: false };
    const last = lastNonWhitespaceIndex(value);
    const windowLimit = Math.max(BOUNDED_RAW_SCAN_LIMIT, max * 8);
    if (last - first + 1 <= windowLimit) {
        const normalized = normalizeCommandText(sliceSafeWindow(value, first, last + 1));
        return clipMiddleCodePoints(normalized, undefined, max, false, tolerance);
    }
    const halfWindow = Math.max(4096, max * 4);
    const headNorm = normalizeCommandText(sliceSafeWindow(value, first, Math.min(last + 1, first + halfWindow)));
    const tailNorm = normalizeCommandText(sliceSafeWindow(value, Math.max(first, last + 1 - halfWindow), last + 1));
    return clipMiddleCodePoints(headNorm, tailNorm, max, true);
}
function stringifyFieldValue(value) {
    if (value === undefined || value === null)
        return undefined;
    if (typeof value === 'string')
        return value;
    try {
        return JSON.stringify(value);
    }
    catch {
        return undefined;
    }
}
function formatFieldText(key, rawText, max, tolerance = 0) {
    if (key && COMMAND_ARG_KEYS.has(key)) {
        return formatCommandBounded(rawText, max, tolerance);
    }
    return formatSingleLineBounded(rawText, max, tolerance);
}
function isPlainRecord(value) {
    return !!value && typeof value === 'object' && !Array.isArray(value);
}
/** 把工具原始参数压成紧凑可读摘要，避免转义 JSON 占满移动端首屏并稳住各渠道按钮卡上限。 */
export function summarizeApprovalArguments(rawArgs) {
    if (rawArgs === undefined)
        return undefined;
    let totalChars = 0;
    let parsed = rawArgs;
    if (typeof rawArgs === 'string') {
        const trimmed = rawArgs.trim();
        if (!trimmed)
            return undefined;
        totalChars = trimmed.length;
        if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
            try {
                const candidate = JSON.parse(trimmed);
                if (candidate !== null && typeof candidate === 'object')
                    parsed = candidate;
                else
                    parsed = trimmed;
            }
            catch {
                parsed = trimmed;
            }
        }
        else {
            parsed = trimmed;
        }
    }
    else {
        try {
            const serialized = JSON.stringify(rawArgs);
            if (!serialized)
                return undefined;
            totalChars = serialized.length;
        }
        catch {
            return undefined;
        }
    }
    if (!isPlainRecord(parsed)) {
        const rawText = stringifyFieldValue(parsed);
        if (!rawText)
            return undefined;
        const clipped = formatSingleLineBounded(rawText, APPROVAL_ARGS_MAX_CHARS, APPROVAL_TRUNCATION_TOLERANCE);
        if (!clipped.text)
            return undefined;
        return { text: clipped.text, truncated: clipped.clipped, totalChars };
    }
    const orderedKeys = [];
    const seen = new Set();
    for (const key of PRIORITY_ARG_KEYS) {
        if (Object.prototype.hasOwnProperty.call(parsed, key)) {
            seen.add(key);
            orderedKeys.push(key);
        }
    }
    for (const key of Object.keys(parsed)) {
        if (!seen.has(key))
            orderedKeys.push(key);
    }
    // 先定位前两个非空有效字段以区分单字段满预算与多字段预算，避免提前格式化全部字段。
    const nonEmptyEntries = [];
    let probeIndex = 0;
    while (probeIndex < orderedKeys.length && nonEmptyEntries.length < 2) {
        const key = orderedKeys[probeIndex++];
        const rawText = stringifyFieldValue(parsed[key]);
        if (rawText === undefined || firstNonWhitespaceIndex(rawText) === -1)
            continue;
        nonEmptyEntries.push({ key, rawText });
    }
    if (nonEmptyEntries.length === 0) {
        return { text: '{}', truncated: false, totalChars: Math.max(2, totalChars) };
    }
    if (nonEmptyEntries.length === 1) {
        const only = nonEmptyEntries[0];
        const prefix = `${only.key}: `;
        const valueBudget = Math.max(1, APPROVAL_ARGS_MAX_CHARS - prefix.length);
        const formatted = formatFieldText(only.key, only.rawText, valueBudget, APPROVAL_TRUNCATION_TOLERANCE);
        return { text: `${prefix}${formatted.text}`, truncated: formatted.clipped, totalChars };
    }
    const lines = [];
    let used = 0;
    let truncated = false;
    const nextCandidate = (index) => {
        if (index < nonEmptyEntries.length)
            return nonEmptyEntries[index];
        while (probeIndex < orderedKeys.length) {
            const key = orderedKeys[probeIndex++];
            const rawText = stringifyFieldValue(parsed[key]);
            if (rawText === undefined || firstNonWhitespaceIndex(rawText) === -1)
                continue;
            return { key, rawText };
        }
        return undefined;
    };
    for (let i = 0;; i++) {
        const entry = nextCandidate(i);
        if (!entry)
            break;
        const sep = lines.length > 0 ? 1 : 0;
        const remaining = APPROVAL_ARGS_MAX_CHARS - used - sep;
        if (remaining <= 0) {
            truncated = true;
            break;
        }
        const fieldClipped = formatFieldText(entry.key, entry.rawText, APPROVAL_SINGLE_FIELD_MAX_CHARS);
        if (fieldClipped.clipped)
            truncated = true;
        const line = `${entry.key}: ${fieldClipped.text}`;
        const lineCharCount = [...line].length;
        if (lineCharCount <= remaining) {
            lines.push(line);
            used += sep + lineCharCount;
        }
        else {
            if (remaining >= entry.key.length + 12 || lines.length === 0) {
                const prefix = `${entry.key}: `;
                const valueBudget = Math.max(1, remaining - prefix.length);
                const partial = COMMAND_ARG_KEYS.has(entry.key)
                    ? formatCommandBounded(entry.rawText, valueBudget)
                    : clipHeadCodePoints(line, remaining);
                lines.push(COMMAND_ARG_KEYS.has(entry.key) ? `${prefix}${partial.text}` : partial.text);
            }
            truncated = true;
            break;
        }
    }
    return { text: lines.join('\n'), truncated, totalChars };
}
/** 构造审批消息正文：本地化原因前置，工具居中，参数做安全紧凑摘要。 */
export function buildApprovalPrompt(input) {
    const toolName = input.toolName?.trim() || '工具操作';
    const lines = [
        replyText('DeepSeek Harness 需要你的审批：'),
        '',
    ];
    const rawReason = resolveLocalizedText(input.displayReason) ?? input.reason?.trim();
    if (rawReason) {
        const formattedReason = formatSingleLineBounded(rawReason, APPROVAL_REASON_MAX_CHARS);
        if (formattedReason.text) {
            lines.push(replyText('原因：{0}', formattedReason.text));
        }
    }
    lines.push(replyText('工具：{0}', toolName));
    const summary = input.argumentsAvailable ? summarizeApprovalArguments(input.arguments) : undefined;
    if (summary) {
        lines.push(replyText('操作参数：'), summary.text);
        if (summary.truncated) {
            lines.push(replyText('…（已截断，完整参数共 {0} 字）', summary.totalChars));
        }
    }
    else {
        lines.push(replyText('参数暂时无法读取。仍请在此批准或拒绝，不要到网页处理。'));
    }
    lines.push('', replyText('请精准回复「批准」或「拒绝」（也支持：同意 / 不同意 / yes / allow / no / reject）。'));
    lines.push(replyText('{0} 分钟内未回复将取消，这次不会执行。', input.waitMinutes));
    return lines.join('\n');
}
export class ApprovalBroker {
    pending = new Map();
    get size() {
        return this.pending.size;
    }
    wait(key, timeoutMs, signal) {
        if (this.pending.has(key))
            return undefined;
        if (signal?.aborted)
            return Promise.resolve(undefined);
        return new Promise((resolve) => {
            const settle = (value) => {
                const entry = this.pending.get(key);
                if (!entry)
                    return;
                if (entry.timer)
                    clearTimeout(entry.timer);
                if (entry.signal && entry.onAbort)
                    entry.signal.removeEventListener('abort', entry.onAbort);
                this.pending.delete(key);
                resolve(value);
            };
            const entry = { resolve: settle, accepting: false };
            if (timeoutMs !== undefined && timeoutMs > 0) {
                entry.timer = setTimeout(() => settle('timeout'), timeoutMs);
                entry.timer.unref?.();
            }
            if (signal) {
                entry.signal = signal;
                entry.onAbort = () => settle(undefined);
                signal.addEventListener('abort', entry.onAbort, { once: true });
            }
            this.pending.set(key, entry);
        });
    }
    token(key) { return this.pending.get(key); }
    has(key) {
        return this.pending.has(key);
    }
    activate(key) {
        const entry = this.pending.get(key);
        if (!entry)
            return false;
        entry.accepting = true;
        return true;
    }
    isReady(key) {
        return this.pending.get(key)?.accepting === true;
    }
    answer(key, allow) {
        const entry = this.pending.get(key);
        if (!entry || !entry.accepting)
            return false;
        entry.resolve(allow ? 'allow' : 'reject');
        return true;
    }
    cancel(key) {
        const entry = this.pending.get(key);
        if (!entry)
            return false;
        entry.resolve(undefined);
        return true;
    }
    dispose() {
        for (const key of [...this.pending.keys()])
            this.cancel(key);
    }
}
//# sourceMappingURL=approval.js.map
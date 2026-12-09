import { replyText, resolveLocalizedText } from './command-locale.js';
/** IM 审批等待上限。到期按取消结束，不按用户拒绝。 */
export const APPROVAL_WAIT_MS = 5 * 60 * 1000;
const APPROVAL_REASON_MAX_CHARS = 600;
const APPROVAL_ARGS_MAX_CHARS = 500;
const APPROVAL_SINGLE_FIELD_MAX_CHARS = 280;
const PRIORITY_ARG_KEYS = [
    'command', 'cmd', 'script', 'file_path', 'path', 'target_path',
    'url', 'query', 'pattern', 'workdir', 'cwd',
    'description', 'reason', 'content', 'text', 'code',
];
function clipApprovalText(value, max) {
    const chars = [...value];
    if (chars.length <= max)
        return { text: value, clipped: false };
    return { text: `${chars.slice(0, Math.max(1, max - 1)).join('')}…`, clipped: true };
}
function formatApprovalFieldValue(value) {
    if (typeof value === 'string')
        return value.replace(/\s+/g, ' ').trim();
    try {
        return JSON.stringify(value) ?? '';
    }
    catch {
        return '';
    }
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
        const flat = formatApprovalFieldValue(parsed);
        if (!flat)
            return undefined;
        const clipped = clipApprovalText(flat, APPROVAL_ARGS_MAX_CHARS);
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
    const entries = [];
    for (const key of orderedKeys) {
        const rawValue = parsed[key];
        if (rawValue === undefined || rawValue === null)
            continue;
        const formatted = formatApprovalFieldValue(rawValue);
        if (!formatted)
            continue;
        entries.push({ key, value: formatted });
    }
    if (entries.length === 0) {
        return { text: '{}', truncated: false, totalChars: Math.max(2, totalChars) };
    }
    if (entries.length === 1) {
        const line = `${entries[0].key}: ${entries[0].value}`;
        const clipped = clipApprovalText(line, APPROVAL_ARGS_MAX_CHARS);
        return { text: clipped.text, truncated: clipped.clipped, totalChars };
    }
    const lines = [];
    let used = 0;
    let truncated = false;
    for (const entry of entries) {
        const fieldClipped = clipApprovalText(entry.value, APPROVAL_SINGLE_FIELD_MAX_CHARS);
        if (fieldClipped.clipped)
            truncated = true;
        const line = `${entry.key}: ${fieldClipped.text}`;
        const sep = lines.length > 0 ? 1 : 0;
        const remaining = APPROVAL_ARGS_MAX_CHARS - used - sep;
        if (remaining <= 0) {
            truncated = true;
            break;
        }
        if ([...line].length <= remaining) {
            lines.push(line);
            used += sep + [...line].length;
        }
        else {
            if (remaining >= entry.key.length + 12 || lines.length === 0) {
                const partial = clipApprovalText(line, remaining);
                lines.push(partial.text);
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
        const flatReason = rawReason.replace(/\s+/g, ' ').trim();
        if (flatReason) {
            lines.push(replyText('原因：{0}', clipApprovalText(flatReason, APPROVAL_REASON_MAX_CHARS).text));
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
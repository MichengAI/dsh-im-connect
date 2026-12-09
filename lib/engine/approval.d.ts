import { type LocalizedTextValue } from './command-locale.js';
export type ApprovalVerdict = 'allow' | 'reject' | 'timeout' | undefined;
/** IM 审批等待上限。到期按取消结束，不按用户拒绝。 */
export declare const APPROVAL_WAIT_MS: number;
/** 把工具原始参数压成紧凑可读摘要，避免转义 JSON 占满移动端首屏并稳住各渠道按钮卡上限。 */
export declare function summarizeApprovalArguments(rawArgs: unknown): {
    text: string;
    truncated: boolean;
    totalChars: number;
} | undefined;
/** 构造审批消息正文：本地化原因前置，工具居中，参数做安全紧凑摘要。 */
export declare function buildApprovalPrompt(input: {
    toolName?: string;
    reason?: string;
    displayReason?: LocalizedTextValue;
    arguments?: unknown;
    argumentsAvailable: boolean;
    waitMinutes: number;
}): string;
export declare class ApprovalBroker {
    private readonly pending;
    get size(): number;
    wait(key: string, timeoutMs?: number, signal?: AbortSignal): Promise<ApprovalVerdict> | undefined;
    token(key: string): unknown;
    has(key: string): boolean;
    activate(key: string): boolean;
    isReady(key: string): boolean;
    answer(key: string, allow: boolean): boolean;
    cancel(key: string): boolean;
    dispose(): void;
}
//# sourceMappingURL=approval.d.ts.map
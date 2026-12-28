import { commandEnglish } from './command-messages.js';
export declare function withReplyLocale<T>(host: {
    get(name: string): unknown;
}, run: () => T): T;
export type LocalizedTextValue = string | {
    readonly en?: string;
    readonly [locale: string]: unknown;
};
/** 从宿主多语言文案对象按当前回复语言取值；缺失时回退英文。 */
export declare function resolveLocalizedText(value: LocalizedTextValue | undefined): string | undefined;
export declare function isEnglishReplyLocale(): boolean;
export declare function replyText(key: keyof typeof commandEnglish, ...values: unknown[]): string;
/** 按宿主已保存的全局语言取一条用户可见提示。 */
export declare function notice(host: {
    get(name: string): unknown;
}, key: keyof typeof commandEnglish, ...values: unknown[]): string;
/** 渠道没有宿主时保持中文，避免测试夹具改变既有文案。 */
export declare function channelNotice(host: {
    get(name: string): unknown;
} | undefined, key: keyof typeof commandEnglish, ...values: unknown[]): string;
/** 渠道失败分类是用户可见文案；动态 HTTP 状态单独套模板，未知分类保持原样以免丢信息。 */
export declare function localizeReason(host: {
    get(name: string): unknown;
} | undefined, reason: string): string;
/** 渠道 status() 仍返回中文，供设置页映射；机器人回复时再按已保存语言翻译。未知状态保持原文。 */
export declare function localizeStatus(host: {
    get(name: string): unknown;
} | undefined, status: string): string;
//# sourceMappingURL=command-locale.d.ts.map
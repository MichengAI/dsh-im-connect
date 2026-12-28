import type { ChannelAdapter, ImMessage } from './types.js';
export declare const DEFAULT_CHOICE_TTL_MINUTES = 15;
export declare const MIN_CHOICE_TTL_MINUTES = 1;
export declare const MAX_CHOICE_TTL_MINUTES = 1440;
export declare const DEFAULT_CHOICE_TTL_MS: number;
/** 归一化菜单卡片、列表序号及钉钉卡片按钮的有效期（分钟）；缺失、非整数或越界时回落默认值 15。 */
export declare function normalizeChoiceTtlMinutes(value: unknown): number;
export declare function choiceTtlMs(minutes?: unknown): number;
/** 按当前回复语言格式化时长：整小时显示为「X 小时 / X hour(s)」，其余显示分钟。 */
export declare function choiceTtlText(minutes?: unknown): string;
/** displayValue 仅用于文字提示；执行始终读取服务端保存的 value。 */
export interface Choice {
    label: string;
    value: string;
    displayValue?: string;
    /** 编号和说明已由调用方写入正文；仍保留按钮及服务端动作。 */
    textIncluded?: boolean;
}
/** 所有按钮只携带随机索引；服务端保留动作，并绑定账号、聊天、操作者和会话。 */
export declare class ChoiceStore {
    private readonly log;
    private entries;
    private scopes;
    private readonly defaultTtlMs;
    constructor(log?: (line: string) => void, defaultTtlMinutes?: number);
    private close;
    private retire;
    private key;
    private matchesKey;
    clear(channel?: string): void;
    show(channel: ChannelAdapter, msg: ImMessage, text: string, choices: Choice[], session?: string, valid?: () => boolean, hint?: string, allowNumber?: boolean, ttlMs?: number): Promise<string>;
    resolve(channel: string, msg: ImMessage, session?: string, allowNumber?: boolean): string | undefined;
}
//# sourceMappingURL=choices.d.ts.map
import type { ChannelAdapter } from '../engine/types.js';
import type { ChannelId } from '../engine/session-id.js';
export declare function createChannelAdapter(id: ChannelId, config: Record<string, string>, log: (line: string) => void, stateDir: string, options?: {
    accountId?: string;
    accountLabel?: string;
    choiceTtlMinutes?: number;
    host?: {
        get(name: string): unknown;
    };
    onWeixinBotToken?: (token: string | undefined) => void | Promise<void>;
    loadFeishuSdk?: () => Promise<typeof import('@larksuiteoapi/node-sdk')>;
}): ChannelAdapter | undefined;
//# sourceMappingURL=factory.d.ts.map
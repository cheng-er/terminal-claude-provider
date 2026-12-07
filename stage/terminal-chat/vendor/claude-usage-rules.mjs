/*
 * Apache-2.0 modification notice
 * Derived from Paseo 0.17.4 (claude/agent.js).
 * Copyright Mohamed Boudra. Licensed under Apache-2.0, see LICENSE.
 * Modified for Terminal Claude using vendor-sync.mjs to extract rules
 * and rewrite exports for use as a standalone rule module.
 */
function isObjectRecord(value) {
    return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}
function toObjectRecord(value) {
    return isObjectRecord(value) ? value : undefined;
}
function readUsageTokenTotal(usage) {
    const usageWithCacheCreation = usage;
    const inputTokens = typeof usage.input_tokens === "number" && Number.isFinite(usage.input_tokens)
        ? usage.input_tokens
        : 0;
    const cacheCreationInputTokens = typeof usageWithCacheCreation.cache_creation_input_tokens === "number" &&
        Number.isFinite(usageWithCacheCreation.cache_creation_input_tokens)
        ? usageWithCacheCreation.cache_creation_input_tokens
        : 0;
    const cacheReadInputTokens = typeof usage.cache_read_input_tokens === "number" &&
        Number.isFinite(usage.cache_read_input_tokens)
        ? usage.cache_read_input_tokens
        : 0;
    const outputTokens = typeof usage.output_tokens === "number" && Number.isFinite(usage.output_tokens)
        ? usage.output_tokens
        : 0;
    const total = inputTokens + cacheCreationInputTokens + cacheReadInputTokens + outputTokens;
    return total > 0 ? total : undefined;
}
function readCompactionMetadata(source) {
    const sourceRecord = toObjectRecord(source);
    if (!sourceRecord) {
        return null;
    }
    const candidates = [
        sourceRecord.compact_metadata,
        sourceRecord.compactMetadata,
        sourceRecord.compactionMetadata,
    ];
    for (const candidate of candidates) {
        const metadata = toObjectRecord(candidate);
        if (!metadata) {
            continue;
        }
        const trigger = typeof metadata.trigger === "string" ? metadata.trigger : undefined;
        const preTokensRaw = metadata.preTokens ?? metadata.pre_tokens;
        const preTokens = typeof preTokensRaw === "number" ? preTokensRaw : undefined;
        const postTokensRaw = metadata.postTokens ?? metadata.post_tokens;
        const postTokens = typeof postTokensRaw === "number" ? postTokensRaw : undefined;
        return { trigger, preTokens, postTokens };
    }
    return null;
}
export class ClaudeContextUsageState {
    constructor(initialContextWindowMaxTokens) {
        this.completedResultTurns = 0;
        this.contextWindowMaxTokens = initialContextWindowMaxTokens;
    }
    streamUsedTokens() {
        const inputUsage = this.streamRequestInputUsage;
        if (!inputUsage || typeof this.streamRequestOutputTokens !== "number") {
            return undefined;
        }
        const usedTokens = inputUsage.inputTokens +
            inputUsage.cacheCreationInputTokens +
            inputUsage.cacheReadInputTokens +
            this.streamRequestOutputTokens;
        return usedTokens > 0 ? usedTokens : undefined;
    }
    createUsageUpdatedEvent(contextWindowUsedTokens) {
        const usage = {
            contextWindowUsedTokens,
        };
        if (this.contextWindowMaxTokens !== undefined) {
            usage.contextWindowMaxTokens = this.contextWindowMaxTokens;
        }
        return {
            type: "usage_updated",
            provider: "claude",
            usage,
        };
    }
    buildCompactionUsageEvent(postTokens) {
        this.streamRequestInputUsage = undefined;
        this.streamRequestOutputTokens = undefined;
        this.compactedContextWindowUsedTokens = postTokens;
        const usage = {};
        if (this.contextWindowMaxTokens !== undefined) {
            usage.contextWindowMaxTokens = this.contextWindowMaxTokens;
        }
        if (postTokens !== undefined) {
            usage.contextWindowUsedTokens = postTokens;
        }
        return {
            type: "usage_updated",
            provider: "claude",
            usage,
        };
    }
}
export {readUsageTokenTotal,readCompactionMetadata};

import {buildPromptText} from './attachments.mjs';
import {localCommand} from './local-command.mjs';
import {isTranscriptSummary, userContentText} from './pasted-content.mjs';
import {normalizeForReceipt, TEXT_VERSION} from './prompt-text.mjs';

export const EXACT_RECEIPT = 3;
export const NORMALIZED_RECEIPT = 1;
const WRAPPED_RECEIPT = 2;
const WRAP_OPEN = '<pasted_content id="';
const INTERNAL_TEXT = new RegExp(
  '^\\s*<(?:local-command(?:-[\\w-]+)?|command-name|command-message|command-args|system-reminder|' +
  'artifact-content|paseo-system|teammate-message|task-notification|notification|bash-[\\w-]+|' +
  'user-prompt-submit-hook)[\\s>]|^\\s*\\[Request interrupted',
  'i',
);

function unwrapReceipt(text) {
  const candidate = text.startsWith('\n\n' + WRAP_OPEN) && text.endsWith('\n') ? text.slice(2, -1) : text;
  if (!candidate.startsWith(WRAP_OPEN)) return null;
  const match = /^<pasted_content id="([^"\n]+)">\n([\s\S]*)\n<\/pasted_content id="\1">(?![\s\S])/.exec(candidate);
  return !match || /<\/?pasted_content(?=[\s/>])/.test(match[2]) ? null : match[2];
}

export const isEnqueueReceipt = record => record.type === 'queue-operation' && record.operation === 'enqueue';
const validContent = content => typeof content === 'string' || (Array.isArray(content) && content.every(
  b => b && typeof b.type === 'string' && (b.type !== 'text' || typeof b.text === 'string'),
));

export function transcriptReceipt(record) {
  if (isTranscriptSummary(record)) return null;
  const content = record.message?.content ?? record.content;
  if (record.type === 'system' && record.subtype === 'local_command') {
    if (!validContent(content)) return null;
    const command = localCommand(record);
    return command && {raw: command.text};
  }
  const human = !record.isMeta &&
    (!Object.hasOwn(record, 'origin') || record.origin?.kind === 'human');
  let raw, hasUserText;
  if (isEnqueueReceipt(record)) {
    raw = record.content; hasUserText = human;
  } else if (record.type === 'attachment' && record.attachment?.type === 'queued_command' && record.attachment.origin?.kind === 'human') {
    raw = record.attachment.prompt; hasUserText = human;
  } else if (record.type === 'user') {
    if (!validContent(content) || (record.message?.role != null && record.message.role !== 'user')) return null;
    raw = userContentText(content, false);
    hasUserText = human && (!Array.isArray(content) || (content.some(b => b.type === 'text') && !content.some(b => b.type === 'tool_result')));
  }
  if (typeof raw !== 'string') return null;
  const decoded = unwrapReceipt(raw);
  return {raw, decoded, hasUserText: hasUserText && !INTERNAL_TEXT.test(raw) && (decoded === null || !INTERNAL_TEXT.test(decoded))};
}

function stripAttachments(entry, receipt) {
  let expected = entry.body;
  let observed = [receipt.raw, receipt.decoded].filter(text => typeof text === 'string');
  if (entry.image || entry.attachmentPaths?.length) {
    if (!Array.isArray(entry.attachmentPaths) || !entry.attachmentPaths.length) return null;
    const suffix = '\n' + buildPromptText('', entry.attachmentPaths);
    if (!expected.endsWith(suffix)) return null;
    expected = expected.slice(0, -suffix.length);
    observed = observed.filter(text => text.endsWith(suffix)).map(text => text.slice(0, -suffix.length));
  }
  return {expected, observed};
}

function losesZeroWidthSpace(expected, observed) {
  if (observed == null || !expected.includes('\u200B') || observed.includes('\u200B')) return false;
  const key = expected.replace(/\u200B/g, '');
  return /\S/u.test(key) && !/^\s*\//.test(key) && key === observed.replace(/\u200B/g, '');
}

export function deliveryReceiptRank(entry, receipt) {
  if (receipt.raw === entry.body) return EXACT_RECEIPT;
  if (!receipt.hasUserText) return 0;
  if (receipt.decoded === entry.body) return WRAPPED_RECEIPT;
  const isV2 = entry.textVersion === TEXT_VERSION;
  if (/^\s*\//.test(entry.body) || (!isV2 && (entry.human !== true || !entry.body.includes('\u200B')))) return 0;
  const stripped = stripAttachments(entry, receipt);
  if (!stripped) return 0;
  if (isV2) {
    const target = normalizeForReceipt(stripped.expected);
    if (!/\S/u.test(target) || /^\s*\//.test(target)) return 0;
    return stripped.observed.some(text => normalizeForReceipt(text) === target) ? NORMALIZED_RECEIPT : 0;
  }
  return stripped.observed.some(text => losesZeroWidthSpace(stripped.expected, text)) ? NORMALIZED_RECEIPT : 0;
}

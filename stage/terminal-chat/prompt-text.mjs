import {stripVTControlCharacters} from 'node:util';

export const TEXT_VERSION = 2;

const CANDIDATE_RE = new RegExp(
  '[\\u{0}-\\u{8}\\u{b}-\\u{1f}\\u{7f}-\\u{9f}\\u{ad}\\u{34f}\\u{61c}\\u{115f}-\\u{1160}' +
  '\\u{17b4}-\\u{17b5}\\u{180b}-\\u{180f}\\u{200b}-\\u{200f}\\u{2028}-\\u{202e}\\u{2060}-\\u{206f}' +
  '\\u{3164}\\u{fe00}-\\u{fe0f}\\u{feff}\\u{ffa0}\\u{fff0}-\\u{fffb}\\u{1107f}' +
  '\\u{13430}-\\u{1343f}\\u{16fe4}\\u{1bca0}-\\u{1bca3}\\u{1d173}-\\u{1d17a}\\u{e0000}-\\u{e0fff}]',
  'gu',
);
const BODY_DROP_RE = new RegExp(
  '[\\u{0}-\\u{8}\\u{b}-\\u{1f}\\u{7f}-\\u{9f}\\u{ad}\\u{115f}-\\u{1160}\\u{2028}-\\u{202e}' +
  '\\u{2060}-\\u{206f}\\u{3164}\\u{fe03}-\\u{fe0d}\\u{feff}\\u{ffa0}\\u{fff0}-\\u{fffb}' +
  '\\u{16fe4}\\u{1d173}-\\u{1d17a}\\u{e0080}-\\u{e0fff}]',
  'gu',
);
const PLACEHOLDER_PREFIX = /\[Pasted text #\d+/;
const LETTER_OR_NUMBER = /[\p{L}\p{N}]/gu;
const ECHO_NEEDLE_LENGTH = 12;

export function cleanPromptBody(text) {
  return String(text)
    .replace(/\r\n?/g, '\n')
    .replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, '')
    .replace(BODY_DROP_RE, '');
}

export function normalizeForReceipt(text) {
  return stripVTControlCharacters(String(text))
    .replace(/\r\n|\r/g, '\n')
    .replaceAll('\t', '    ')
    .replace(CANDIDATE_RE, '')
    .normalize('NFC')
    .trimEnd();
}

export function echoNeedle(body) {
  const chars = cleanPromptBody(body).match(LETTER_OR_NUMBER);
  return chars?.length ? chars.slice(-ECHO_NEEDLE_LENGTH).join('') : null;
}

export function pasteEchoSeen(lines, needle) {
  if (!Array.isArray(lines) || lines.length === 0) return null;
  const cleanedLines = lines.map(line => stripVTControlCharacters(String(line)));
  const lastPromptIndex = cleanedLines.findLastIndex(line => line.includes('❯'));
  if (lastPromptIndex === -1) return null;
  const promptLine = cleanedLines[lastPromptIndex];
  const visibleSegment = [
    promptLine.slice(promptLine.indexOf('❯') + 1),
    ...cleanedLines.slice(lastPromptIndex + 1),
  ];
  if (visibleSegment.some(line => PLACEHOLDER_PREFIX.test(line))) return 'placeholder';
  if (typeof needle !== 'string' || needle.length === 0) return null;
  const alnum = (visibleSegment.join('').match(LETTER_OR_NUMBER) ?? []).join('');
  return alnum.includes(needle) ? 'needle' : null;
}

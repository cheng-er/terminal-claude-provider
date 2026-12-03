import {StringDecoder} from 'node:string_decoder';

const str = value => typeof value === 'string' ? value : undefined;
const num = value => Number.isFinite(value) ? value : undefined;

function shellStreams(stdout, stderr) {
  const out = str(stdout), err = str(stderr);
  if (!err) return out ?? err;
  if (!out) return err;
  return out + (out.endsWith('\n') || err.startsWith('\n') ? '' : '\n') + err;
}

function boundedText(value, limit = 16000) {
  const bytes = Buffer.byteLength(value);
  if (bytes <= limit) return value;
  const prefix = new StringDecoder('utf8').write(Buffer.from(value.slice(0, limit)).subarray(0, limit));
  return prefix + `\n… (truncated, ${(bytes / 1024).toFixed(1)} KB total; see terminal for full output)`;
}

function patchText(hunks) {
  if (!Array.isArray(hunks) || !hunks.length) return undefined;
  const sections = [];
  for (const hunk of hunks) {
    if (![hunk?.oldStart,hunk?.oldLines,hunk?.newStart,hunk?.newLines].every(n => Number.isSafeInteger(n) && n >= 0) ||
        !Array.isArray(hunk.lines) || !hunk.lines.every(line => typeof line === 'string' &&
          (/^[ +-]/.test(line) || line === '\\ No newline at end of file') && !/[\r\n]/.test(line))) return undefined;
    const oldCount = hunk.lines.filter(line => line.startsWith(' ') || line.startsWith('-')).length;
    const newCount = hunk.lines.filter(line => line.startsWith(' ') || line.startsWith('+')).length;
    if (oldCount !== hunk.oldLines || newCount !== hunk.newLines) return undefined;
    sections.push(`@@ -${hunk.oldStart},${oldCount} +${hunk.newStart},${newCount} @@\n` + hunk.lines.join('\n'));
  }
  return sections.join('\n');
}

export function projectToolResult(block, record, resultCount) {
  const body = Array.isArray(block.content) ? block.content.flatMap(item =>
    item?.type === 'image' ? ['[Image]'] : item?.type === 'text' && typeof item.text === 'string' ? [item.text] : []).join('\n') : str(block.content);
  const id = block.tool_use_id;
  const sources = [];
  if (typeof id === 'string' && id) {
    for (const owner of [block, record]) {
      const candidates = [owner, owner.toolUseResult, owner.tool_use_result];
      const ids = candidates.flatMap(value => [value?.tool_use_id, value?.toolUseId, value?.toolUseID]).filter(key => key !== undefined);
      if (ids.some(key => key !== id)) continue;
      if (owner === record && resultCount !== 1 && !ids.length) continue;
      if (owner === block) sources.push(block);
      sources.push(...candidates.slice(1).filter(value => value && typeof value === 'object' && !Array.isArray(value)));
    }
  }
  const fields = key => sources.find(value => Object.hasOwn(value,key))?.[key];
  const streams = body ? undefined : shellStreams(fields('stdout'), fields('stderr'));
  const text = boundedText(body || streams || '');
  const output = {};
  for (const [key, alias] of [['exitCode','exit_code'], ['numFiles'], ['numMatches'], ['code'], ['bytes'], ['durationMs']]) {
    const value = num(fields(key) ?? (alias && fields(alias)));
    if (value !== undefined) output[key] = value;
  }
  let remaining = 16000;
  for (const [key, alias] of [['unifiedDiff','diff'], ['result'], ['stdout'], ['codeText']]) {
    const value = (key === 'stdout' && !body ? streams : str(fields(key) ?? (alias && fields(alias)))) ??
      (key === 'unifiedDiff' ? patchText(fields('structuredPatch')) : undefined);
    if (value === undefined) continue;
    if (remaining === 0) {
      output.truncated = true;
      continue;
    }
    if (key === 'stdout' && body) continue;
    output[key] = boundedText(value, remaining);
    remaining = Math.max(0, remaining - Buffer.byteLength(value));
  }
  for (const [key, list] of [['filePaths',fields('filePaths') ?? fields('filenames')], ['results',fields('results')]]) {
    if (!Array.isArray(list)) continue;
    output[key] = [];
    for (const item of list) {
      const entry = key === 'filePaths' ? str(item) :
        typeof item?.title === 'string' && typeof item.url === 'string' ? {title:item.title, url:item.url} : undefined;
      if (entry === undefined) continue;
      const size = Buffer.byteLength(JSON.stringify(entry)) + 1;
      if (size > remaining) { output.truncated = true; break; }
      output[key].push(entry);
      remaining -= size;
    }
  }
  if (block.is_error) output.message = text || output.stdout || 'Tool execution failed.';
  return {text, output:Object.keys(output).length ? output : undefined};
}

function contentText(content) {
  if (!Array.isArray(content)) return str(content);
  const texts = content.map(block => str(block?.content?.text ?? block?.text)).filter(v => v !== undefined);
  return texts.length ? texts.join('\n') : undefined;
}

export function buildToolDetail(toolName, input, output, content) {
  const name = str(toolName)?.match(/^\w+/)?.[0];
  const filePath = str(input?.file_path);
  const locations = filePath ? [filePath] : [];
  const rendered = contentText(content);
  const text = str(output) ?? str(output?.content) ?? str(output?.stdout) ?? rendered;
  let detail;
  if (name === 'Read' && filePath) {
    detail = {type: 'read', filePath, content: text, offset: num(input.offset), limit: num(input.limit)};
  } else if (['Edit', 'MultiEdit', 'Write'].includes(name) && filePath) {
    const diffs = Array.isArray(content) ? content.filter(block => block?.type === 'diff') : [];
    const unifiedDiff = str(output?.unifiedDiff) ?? str(output?.diff);
    if (name === 'Write') {
      detail = {type: 'write', filePath, content: str(input.content) ?? text};
    } else if (unifiedDiff) {
      detail = {type: 'edit', filePath, unifiedDiff};
    } else if (name === 'MultiEdit' && Array.isArray(input.edits)) {
      const edits = input.edits.filter(e => typeof e?.old_string === 'string' && typeof e?.new_string === 'string');
      detail = edits.length === 1
        ? {type:'edit', filePath, oldString:edits[0].old_string, newString:edits[0].new_string}
        : {type:'plain_text', label:filePath, text:text || boundedText(edits.map((e,i) =>
          `Edit ${i + 1}\nBefore:\n${e.old_string}\nAfter:\n${e.new_string}`).join('\n\n'))};
    } else {
      detail = {
        type: 'edit', filePath, unifiedDiff,
        oldString: str(input.old_string ?? diffs[0]?.oldText), newString: str(input.new_string ?? diffs[0]?.newText),
      };
    }
  } else if (['Bash', 'PowerShell'].includes(name) && typeof input?.command === 'string') {
    const shellOutput = str(output) ?? str(output?.content) ?? (rendered || shellStreams(output?.stdout, output?.stderr));
    detail = {type: 'shell', command: input.command, cwd: str(input.cwd), output: shellOutput ?? text, exitCode: num(output?.exitCode ?? output?.exit_code)};
  } else if (['Grep', 'Glob', 'WebSearch'].includes(name)) {
    const query = str(name === 'WebSearch' ? input?.query : input?.pattern);
    if (query !== undefined) {
      const filePaths = Array.isArray(output?.filePaths) ? output.filePaths.filter(v => typeof v === 'string') : undefined;
      const webResults = Array.isArray(output?.results)
        ? output.results.filter(r => typeof r?.title === 'string' && typeof r?.url === 'string').map(({title, url}) => ({title, url}))
        : undefined;
      detail = {
        type: 'search', query, toolName: name === 'WebSearch' ? 'web_search' : name.toLowerCase(),
        content: text, filePaths, webResults, numFiles: num(output?.numFiles), numMatches: num(output?.numMatches),
        truncated: output?.truncated === true ? true : undefined,
        mode: ['content', 'files_with_matches', 'count'].includes(input.output_mode) ? input.output_mode : undefined,
      };
      if (typeof input.path === 'string') locations.push(input.path);
    }
  } else if (name === 'WebFetch' && typeof input?.url === 'string') {
    detail = {
      type: 'fetch', url: input.url, prompt: str(input.prompt), result: str(output?.result) ?? text,
      code: num(output?.code), codeText: str(output?.codeText), bytes: num(output?.bytes), durationMs: num(output?.durationMs),
    };
  } else if (name === 'ExitPlanMode') {
    const plan = str(input?.plan) ?? text;
    if (plan !== undefined) detail = {type: 'plan', text: plan};
  }
  if (!detail) return undefined;
  return {detail: Object.fromEntries(Object.entries(detail).filter(([, value]) => value !== undefined)), locations};
}

export function toolDetailTransformer() {
  return {
    toolCall(call) {
      const built = buildToolDetail(call.name ?? call.input?._terminalChatTool ?? call.title, call.input, call.output, call.content);
      return built ? {...call, detail: built.detail, locations: [...new Set([...call.locations, ...built.locations])]} : call;
    },
  };
}

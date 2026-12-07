import nativeFs from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import { createHash, randomUUID } from 'node:crypto';

export const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
export const MAX_IMAGES = 8;
export async function prepareAttachmentRoot(root){root=rootPath(root);await directories(nativeFs,root,true);return root;}
const extensions = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp' };
const IMAGE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}\.(png|jpg|gif|webp)$/;
const locks = new Map();
const createdImages = new WeakMap();
const nofollow = constants.O_NOFOLLOW ?? 0;
const hash = value => createHash('sha256').update(value).digest('hex');

function safeId(id, label = 'agentId') {
  if (typeof id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(id) ||
      /^(con|prn|aux|nul|com[0-9]|lpt[0-9])$/i.test(id)) {
    throw new Error(`${label} 格式无效：只允许 1–128 位字母、数字、下划线和短横线，不能使用设备名`);
  }
  return id;
}
export function isAttachmentAgentId(id){try{safeId(id);return true;}catch{return false;}}
function assertAbsPath(value, message) {
  if (typeof value !== 'string' || !path.isAbsolute(value) || /[\x00-\x1f\x7f]/.test(value)) throw new Error(message);
}
function rootPath(root) { assertAbsPath(root, 'root 必须是有效的绝对路径'); return path.resolve(root); }
const comparable = value => process.platform === 'win32' ? value.toLowerCase() : value;
function inside(root, file) {
  const relative = path.relative(comparable(root), comparable(file));
  if (relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) {
    throw new Error('附件路径超出 root');
  }
}
async function statOrNull(fs, file) {
  try { return await fs.lstat(file); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}
function regular(stat) {
  if (stat.isSymbolicLink()) throw new Error('附件路径不允许符号链接或目录联接');
  if (!stat.isFile() || stat.nlink !== 1) throw new Error('附件必须是普通文件，不能是目录或硬链接');
}
async function directories(fs, directory, create = false) {
  const anchor = path.parse(directory).root;
  let current = anchor;
  for (const part of path.relative(anchor, directory).split(path.sep).filter(Boolean)) {
    current = path.join(current, part);
    let stat = await statOrNull(fs, current);
    if (!stat && create) {
      try { await fs.mkdir(current, { mode: 0o700 }); }
      catch (error) { if (error.code !== 'EEXIST') throw error; }
      stat = await fs.lstat(current);
    }
    if (!stat) return false;
    if (stat.isSymbolicLink()) throw new Error('附件目录不允许符号链接或目录联接');
    if (!stat.isDirectory()) throw new Error('附件路径不是目录');
  }
  const real = await fs.realpath(directory);
  if (comparable(path.resolve(real)) !== comparable(directory)) throw new Error('附件目录的真实路径不一致');
  return true;
}
async function checkedFile(fs, root, file) {
  inside(root, file);
  await directories(fs, path.dirname(file));
  const stat = await fs.lstat(file);
  regular(stat);
  const real = await fs.realpath(file);
  inside(root, real);
  if (comparable(path.resolve(real)) !== comparable(file)) throw new Error('附件文件的真实路径不一致');
  return stat;
}
async function readRegular(fs, root, file, expected) {
  const before = await checkedFile(fs, root, file);
  if (expected && (before.ino !== expected.ino || before.dev !== expected.dev || before.birthtimeMs !== expected.birthtimeMs)) return null;
  const handle = await fs.open(file, constants.O_RDONLY | nofollow);
  try {
    const opened = await handle.stat(); regular(opened);
    if (opened.ino !== before.ino || opened.dev !== before.dev) throw new Error('附件文件在打开时发生变化');
    return await handle.readFile({ encoding: 'utf8' });
  } finally { await handle.close(); }
}
async function serial(key, work) {
  const previous = locks.get(key) ?? Promise.resolve();
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const tail = previous.then(() => gate);
  locks.set(key, tail);
  await previous;
  try { return await work(); }
  finally { release(); if (locks.get(key) === tail) locks.delete(key); }
}
const lockKey = (root, id) => comparable(path.join(root, id));

function magic(bytes) {
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) return 'image/png';
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (bytes.length >= 6 && ['GIF87a', 'GIF89a'].includes(bytes.toString('ascii', 0, 6))) return 'image/gif';
  if (bytes.length >= 16 && bytes.toString('ascii', 0, 4) === 'RIFF' &&
      bytes.toString('ascii', 8, 12) === 'WEBP' && ['VP8 ', 'VP8L', 'VP8X'].includes(bytes.toString('ascii', 12, 16))) return 'image/webp';
  return null;
}
function decode(block) {
  if (!Object.hasOwn(extensions, block.mimeType)) return { reason: `不支持图片格式 ${String(block.mimeType ?? '未知').slice(0,80)}；只支持 png、jpeg、gif、webp，请先转换格式` };
  const data = block.data;
  if (typeof data !== 'string' || !data.length) return { reason: '图片缺少有效的 base64 数据，不能只提供 uri' };
  if (data.length > Math.ceil(MAX_IMAGE_BYTES / 3) * 4) return { reason: '单张图片不能超过 10 MB（10 × 1024 × 1024 字节）' };
  // Avoid repeated capture groups: V8 can overflow its regexp stack on 10 MiB inputs.
  if (data.length % 4 || !/^[A-Za-z0-9+/]*={0,2}$/.test(data)) {
    return { reason: '图片数据不是有效的 base64 编码' };
  }
  const bytes = Buffer.from(data, 'base64');
  if (bytes.length > MAX_IMAGE_BYTES) return { reason: '单张图片不能超过 10 MB（10 × 1024 × 1024 字节）' };
  if (bytes.toString('base64') !== data) return { reason: '图片数据不是规范的 base64 编码' };
  if (magic(bytes) !== block.mimeType) return { reason: '图片文件头与声明的 mimeType 不一致或文件头无效' };
  return { bytes, extension: extensions[block.mimeType] };
}

class UncommittedRename extends Error {}
const sameFile = (left, right) => left && right && left.ino !== 0 && left.ino === right.ino && left.dev === right.dev && left.birthtimeMs === right.birthtimeMs;

async function atomicWrite(fs, root, destination, bytes, randomId, created) {
  const directory = path.dirname(destination);
  await directories(fs, directory);
  if (await statOrNull(fs, destination)) throw new Error('附件目标文件已存在，拒绝覆盖');
  const temporary = path.join(directory, safeId(randomId(), 'randomId') + '.tmp');
  inside(root, temporary);
  const handle = await fs.open(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | nofollow, 0o600);
  created.add(temporary);
  try { await handle.writeFile(bytes); await handle.sync(); }
  finally { await handle.close(); }
  const source = await checkedFile(fs, root, temporary);
  await directories(fs, directory);
  if (await statOrNull(fs, destination)) throw new Error('附件目标文件已存在，拒绝覆盖');
  try { await fs.rename(temporary, destination); }
  catch (error) {
    if (!['EBUSY', 'EPERM', 'EAGAIN'].includes(error.code)) throw error;
    await directories(fs, directory);
    const staged = await statOrNull(fs, temporary), result = await statOrNull(fs, destination);
    if (staged && !sameFile(staged, source)) created.delete(temporary);
    if (!result && sameFile(staged, source)) {
      regular(staged);
      throw new UncommittedRename(error.message, {cause: error});
    }
    if (staged || !sameFile(result, source)) throw error;
    regular(result);
    if (typeof bytes === 'string' && await readRegular(fs, root, destination, source) !== bytes) {
      throw new Error('已写入的附件清单与原消息不符，请保留记录并检查后再发');
    }
  }
  created.delete(temporary); created.add(destination);
  return checkedFile(fs, root, destination);
}

const validRejected = list => Array.isArray(list) &&
  !list.some(r => !r || !Number.isInteger(r.index) || r.index < 0 || typeof r.reason !== 'string' || !r.reason);
async function readManifest(fs, root, file, syntaxMsg, code) {
  try { return JSON.parse(await readRegular(fs, root, file)); }
  catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    const err = new Error(syntaxMsg, { cause: error });
    if (code) err.code = code;
    throw err;
  }
}
async function unlinkAll(fs, root, files) {
  const failures = [];
  for (const file of files) {
    try { await unlinkChecked(fs, root, file); }
    catch (error) { failures.push(error); }
  }
  return failures;
}

export async function saveImages({ agentId, messageKey, blocks }, { root, fs = nativeFs, randomId = randomUUID, now = Date.now, signal }) {
  signal?.throwIfAborted();
  safeId(agentId); root = rootPath(root);
  if (typeof messageKey !== 'string' || !messageKey.length || messageKey.length > 4096) throw new Error('messageKey 必须是 1–4096 字符的稳定消息标识');
  if (!Array.isArray(blocks)) throw new Error('blocks 必须是 ACP 内容块数组');
  const imageBlocks = blocks.flatMap((block, index) => block?.type === 'image' ? [{ block, index }] : []);
  const images = imageBlocks.map(({block},ordinal)=>ordinal>=MAX_IMAGES?{reason:'单条消息最多 8 张图片'}:decode(block));
  const digest=createHash('sha256');
  for(const [ordinal,{block,index}] of imageBlocks.entries()){
    const data=block.data,within=ordinal<MAX_IMAGES&&typeof data==='string'&&data.length<=Math.ceil(MAX_IMAGE_BYTES/3)*4;
    digest.update(JSON.stringify([index,block.mimeType??null,typeof data,typeof data==='string'?data.length:0,images[ordinal].reason??null]));
    if(within)digest.update(hash(data));
  }
  const fingerprint=digest.digest('hex');
  const failuresByImage = images.flatMap((image, ordinal) => image.reason ? [{
    index: ordinal + 1, reason: image.reason.startsWith('不支持图片格式') ? '格式不支持，请转换为 PNG、JPEG、GIF 或 WebP' : image.reason
  }] : []);
  async function attempt() {
    signal?.throwIfAborted();
    const directory = path.join(root, agentId);
    inside(root, directory);
    await directories(fs, directory, true);
    const manifest = path.join(directory, '.message-' + hash(messageKey) + '.json');
    if (await statOrNull(fs, manifest)) {
      const record = await readManifest(fs, root, manifest, '附件清单损坏，请保留现场并由维护者移走该消息清单后重试；不要删除其他消息的图片');
      if (record.version !== 1 || record.fingerprint !== fingerprint || record.agentId?.toLowerCase() !== agentId.toLowerCase() || record.messageKey !== messageKey) {
        throw new Error('messageKey 已用于不同的图片内容，或附件记录身份无效');
      }
      if (!Array.isArray(record.files) || !validRejected(record.rejected) || record.files.length > MAX_IMAGES) {
        throw new Error('附件重放记录格式无效，请由维护者检查该消息清单');
      }
      const paths = [];
      for (const name of record.files) {
        if (typeof name !== 'string' || !IMAGE_NAME_RE.test(name)) throw new Error('附件重放记录包含无效文件名');
        const file = path.join(directory, name);
        await checkedFile(fs, root, file); paths.push(file);
      }
      return { paths, rejected: failuresByImage };
    }
    const paths = [], rejected = [], created = new Set();
    try {
      for (const [ordinal, { index }] of imageBlocks.entries()) {
        signal?.throwIfAborted();
        const image = images[ordinal];
        if (image.reason) { rejected.push({ index, reason: image.reason }); continue; }
        const file = path.join(directory, safeId(randomId(), 'randomId') + '.' + image.extension);
        await atomicWrite(fs, root, file, image.bytes, randomId, created);
        paths.push(file);
      }
      const createdAt = now();
      if (!Number.isFinite(createdAt)) throw new Error('now 必须返回有效的毫秒时间戳');
      const contents = JSON.stringify({ version: 1, agentId, messageKey, fingerprint,
        createdAt, files: paths.map(file => path.basename(file)), rejected });
      signal?.throwIfAborted();
      const identity = await atomicWrite(fs, root, manifest, contents, randomId, created);
      signal?.throwIfAborted();
      const result = { paths, rejected: failuresByImage };
      createdImages.set(result, {root, fs, agentId, manifest, identity, contents, paths: [...paths]});
      return result;
    } catch (error) {
      if (created.delete(manifest)) {
        try { await unlinkChecked(fs, root, manifest); }
        catch (cleanupError) { throw new AggregateError([error, cleanupError], '附件保存失败，且清单无法移除', {cause: error}); }
      }
      const failures = await unlinkAll(fs, root, created);
      if (failures.length) throw new AggregateError([error, ...failures], '附件保存失败，且部分临时文件清理失败', { cause: error });
      signal?.throwIfAborted();
      throw error;
    }
  }
  return serial(lockKey(root, agentId), async () => {
    const delays = [50, 150];
    for (;;) {
      try { return await attempt(); }
      catch (error) {
        if (!(error instanceof UncommittedRename)) throw error;
        if (failuresByImage.length === images.length || !delays.length) throw error.cause;
        await delay(delays.shift(), undefined, {signal});
      }
    }
  });
}

async function unlinkChecked(fs, root, file) {
  try { await checkedFile(fs, root, file); await fs.unlink(file); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
}

export async function rollbackImages(images) {
  const saved = createdImages.get(images);
  if (!saved) return;
  const {root, fs, agentId, manifest, identity, contents, paths} = saved;
  await serial(lockKey(root, agentId), async () => {
    let current;
    try { current = await readRegular(fs, root, manifest, identity); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    if (current !== contents) return;
    const present = [];
    for (const file of paths) {
      try { await checkedFile(fs, root, file); present.push(file); }
      catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
    await unlinkChecked(fs, root, manifest);
    createdImages.delete(images);
    const failures = await unlinkAll(fs, root, present);
    if (failures.length) throw new AggregateError(failures, '附件清单已移除，部分图片无法清理');
  });
}

export function buildPromptText(text, paths) {
  if (typeof text !== 'string' || !Array.isArray(paths)) throw new Error('正文必须是字符串，paths 必须是数组');
  for (const file of paths) assertAbsPath(file, '附图路径必须是有效的绝对路径');
  return paths.length ? (text ? text + (text.endsWith('\n') ? '' : '\n') : '') + paths.map(file => `（附图：${file}）`).join('\n') : text;
}

async function removeAgent(fs, root, agentId) {
  const directory = path.join(root, agentId);
  inside(root, directory);
  if (!await directories(fs, directory)) return false;
  const names = await fs.readdir(directory);
  for (const name of names) await checkedFile(fs, root, path.join(directory, name));
  for (const name of names) { const file = path.join(directory, name); await checkedFile(fs, root, file); await fs.unlink(file); }
  await directories(fs, directory);
  await fs.rmdir(directory);
  return true;
}

export async function cleanupAgent(agentId, { root, fs = nativeFs }) {
  safeId(agentId); root = rootPath(root);
  return serial(lockKey(root, agentId), () => removeAgent(fs, root, agentId));
}

export async function readRetentionInputs(root,indexFile) {
  if (!await directories(nativeFs,root)) return null;
  const dirs=await nativeFs.readdir(root,{withFileTypes:true});
  if(dirs.some(entry=>entry.isSymbolicLink()))throw new Error('附件目录不允许符号链接或目录联接');
  const index=await statOrNull(nativeFs,indexFile)
    ? JSON.parse(await readRegular(nativeFs,path.dirname(root),indexFile)) : {v:1,agents:{}};
  return {dirs,index};
}

export async function sweep({ root, eligibleAgentIds, keepAgentIds, olderThanMs, orphanAgeMs=86400000, fs = nativeFs, now = Date.now, log=()=>{} }) {
  root = rootPath(root);
  if (!Array.isArray(keepAgentIds) && !(keepAgentIds instanceof Set)) throw new Error('keepAgentIds 必须显式提供未归档及保留中的 agentId');
  const keep = new Set([...keepAgentIds].map(id => safeId(id).toLowerCase()));
  if (!Number.isFinite(olderThanMs) || olderThanMs < 0) throw new Error('olderThanMs 必须是非负的保留时长（毫秒）');
  if(!Number.isFinite(orphanAgeMs)||orphanAgeMs<60000)throw new Error('孤立附件清理年龄至少为 60000 毫秒');
  const current = now();
  if (!Number.isFinite(current)) throw new Error('now 必须返回有效的毫秒时间戳');
  if (!await directories(fs, root)) return { removed: [] };
  const removed = [], skipped = [], errors = [];
  for (const agentId of (await fs.readdir(root)).sort()) {
    try{safeId(agentId);}catch{continue;}
    if(eligibleAgentIds && !eligibleAgentIds.has(agentId.toLowerCase()))continue;
    const candidate=await statOrNull(fs,path.join(root,agentId));
    if(candidate?.isSymbolicLink())throw new Error('附件目录不允许符号链接或目录联接');
    if(!candidate?.isDirectory())continue;
    try{await serial(lockKey(root, agentId), async () => {
      const directory = path.join(root, agentId);
      if (!await directories(fs, directory)) return;
      const stat = await fs.lstat(directory);
      const names=await fs.readdir(directory),referenced=new Set();
      for(const name of names.filter(n=>/^\.message-[a-f0-9]{64}\.json$/.test(n))){
        const record=await readManifest(fs,root,path.join(directory,name),'附件清单损坏，暂不能清理该对话的孤立文件：'+name,'ATTACHMENT_MANIFEST_INVALID');
        if(record?.version!==1||typeof record.agentId!=='string'||record.agentId.toLowerCase()!==agentId.toLowerCase()||
           typeof record.messageKey!=='string'||name!=='.message-'+hash(record.messageKey)+'.json'||
           !/^[a-f0-9]{64}$/.test(record.fingerprint??'')||!validRejected(record.rejected)||
           !Array.isArray(record.files)||record.files.length>MAX_IMAGES||
           record.files.some(f=>typeof f!=='string'||!IMAGE_NAME_RE.test(f)))throw Object.assign(new Error('附件清单 files 格式无效，暂不能清理该对话的孤立文件：'+name),{code:'ATTACHMENT_MANIFEST_INVALID'});
        for(const file of record.files){
          try{await checkedFile(fs,root,path.join(directory,file));}
          catch(error){if(error.code==='ENOENT'&&!keep.has(agentId.toLowerCase()))continue;
            throw Object.assign(new Error('附件清单引用的文件无效',{cause:error}),{code:'ATTACHMENT_MANIFEST_INVALID'});}
          referenced.add(file);
        }
      }
      if (!keep.has(agentId.toLowerCase())&&current-stat.mtimeMs>=olderThanMs){if(await removeAgent(fs,root,agentId))removed.push(agentId);return;}
      for(const name of names){
        if(!/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}\.(tmp|png|jpg|gif|webp)$/.test(name)||referenced.has(name))continue;
        const file=path.join(directory,name),s=await checkedFile(fs,root,file);
        if(current-s.mtimeMs>=orphanAgeMs)await fs.unlink(file);
      }
    });}catch(error){if(error.code!=='ATTACHMENT_MANIFEST_INVALID')throw error;skipped.push(agentId);const detail={agentId,code:error.code,message:error.message};errors.push(detail);log('attachment-cleanup-skipped',detail);}
  }
  return { removed, ...(skipped.length?{skipped,errors}:{}) };
}

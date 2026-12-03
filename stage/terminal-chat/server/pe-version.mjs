import fs from 'node:fs';

export const align4 = value => (value + 3) & ~3;

export function readAt(fd, position, length) {
  if (position < 0 || length <= 0 || !Number.isSafeInteger(position) || !Number.isSafeInteger(length)) return null;
  const buffer = Buffer.allocUnsafe(length);
  let offset = 0;
  while (offset < length) {
    const count = fs.readSync(fd, buffer, offset, length - offset, position + offset);
    if (count <= 0) return null;
    offset += count;
  }
  return buffer;
}

export function readVersionNode(data, position, limit, budget) {
  if (budget && ++budget.nodes > budget.max) return null;
  if (position < 0 || position + 6 > limit) return null;
  const length = data.readUInt16LE(position), end = position + length;
  if (length < 6 || end > limit) return null;
  const type = data.readUInt16LE(position + 4);
  if (budget && type !== 0 && type !== 1) return null;
  let cursor = position + 6, key = '';
  while (true) {
    if (cursor + 2 > end || key.length > 64) return null;
    const unit = data.readUInt16LE(cursor);
    cursor += 2;
    if (!unit) break;
    key += String.fromCharCode(unit);
  }
  const valueStart = align4(cursor);
  if (valueStart > end) return null;
  return {key, end, type, valueLength: data.readUInt16LE(position + 2), valueStart};
}

export function readResDirEntries(readSlice, dirOff, base, limit, {maxCount = 4096, budget} = {}) {
  if (dirOff < base || dirOff + 16 > limit) return null;
  const hdr = readSlice(dirOff, 16);
  if (!hdr) return null;
  const count = hdr.readUInt16LE(12) + hdr.readUInt16LE(14);
  if (budget) {
    budget.nodes += 1 + count;
    if (budget.nodes > budget.max) return null;
  }
  if (count > maxCount || dirOff + 16 + count * 8 > limit) return null;
  if (!count) return [];
  const raw = readSlice(dirOff + 16, count * 8);
  if (!raw) return null;
  const entries = [];
  for (let i = 0; i < count; i++) {
    const at = i * 8, name = raw.readUInt32LE(at), target = raw.readUInt32LE(at + 4);
    entries.push({id: name & 0x80000000 ? null : name, dir: Boolean(target & 0x80000000), offset: target & 0x7fffffff});
  }
  return entries;
}

export function locatePeResourceSection(fd, size, {minOptional = 2, maxRvaDirs = Infinity, maxResourceSize = Infinity, headerLimit = Infinity} = {}) {
  if (size < 64) return {status: 'none'};
  const dos = readAt(fd, 0, 64);
  if (!dos || dos[0] !== 0x4d || dos[1] !== 0x5a) return {status: 'none'};
  const pe = dos.readUInt32LE(0x3c);
  if (pe < 0x40 || pe + 24 > Math.min(size, headerLimit)) return {status: 'none'};
  const coff = readAt(fd, pe, 24);
  if (!coff || coff[0] !== 0x50 || coff[1] !== 0x45 || coff[2] !== 0 || coff[3] !== 0) return {status: 'none'};
  const sections = coff.readUInt16LE(6), optionalSize = coff.readUInt16LE(20);
  const tableEnd = pe + 24 + optionalSize + sections * 40;
  if (!sections || sections > 96 || optionalSize < minOptional || tableEnd > Math.min(size, headerLimit)) {
    return {status: 'invalid'};
  }
  const optAndSec = readAt(fd, pe + 24, optionalSize + sections * 40);
  if (!optAndSec) return {status: 'invalid'};
  const magic = optAndSec.readUInt16LE(0), countsOff = magic === 0x10b ? 92 : magic === 0x20b ? 108 : -1;
  if (countsOff < 0 || countsOff + 4 > optionalSize) return {status: 'invalid'};
  const numRva = optAndSec.readUInt32LE(countsOff);
  if (numRva <= 2) return {status: 'none'};
  if (numRva > maxRvaDirs) return {status: 'invalid'};
  const resOff = countsOff + 4 + 16;
  if (resOff + 8 > optionalSize) return {status: 'invalid'};
  const rsrcRva = optAndSec.readUInt32LE(resOff), rsrcSize = optAndSec.readUInt32LE(resOff + 4);
  if (!rsrcRva || !rsrcSize) return {status: 'none'};
  if (rsrcSize > maxResourceSize) return {status: 'invalid'};
  let sec = null;
  for (let i = 0; i < sections; i++) {
    const o = optionalSize + i * 40;
    const cand = {
      vsize: optAndSec.readUInt32LE(o + 8), va: optAndSec.readUInt32LE(o + 12),
      rawSize: optAndSec.readUInt32LE(o + 16), ptr: optAndSec.readUInt32LE(o + 20),
    };
    if (rsrcRva >= cand.va && rsrcRva < cand.va + Math.max(cand.vsize, cand.rawSize)) { sec = cand; break; }
  }
  if (!sec || !sec.rawSize || sec.ptr > size) return {status: 'invalid'};
  const rsrcRel = rsrcRva - sec.va;
  if (rsrcRel < 0 || rsrcRel >= sec.rawSize) return {status: 'invalid'};
  const rsrcBase = sec.ptr + rsrcRel;
  const rsrcEnd = Math.min(size, rsrcBase + rsrcSize, sec.ptr + sec.rawSize);
  if (rsrcBase < 0 || rsrcBase + 16 > rsrcEnd) return {status: 'invalid'};
  return {status: 'ok', sec, rsrcRva, rsrcSize, rsrcRel, rsrcBase, rsrcEnd};
}

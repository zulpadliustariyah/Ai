'use strict';

// Patcher YAML minimal berbasis baris untuk /etc/pterodactyl/config.yml (dibuat Panel, indentasi 2 spasi).
// Sengaja tanpa dependency; semua operasi diverifikasi ulang oleh pemanggil lewat getScalar/getList.

const splitLines = (t) => String(t).replace(/\r\n/g, '\n').split('\n');
const indentOf = (l) => l.match(/^ */)[0].length;
const isBlank = (l) => /^\s*(#.*)?$/.test(l);
const escRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function fmt(value) {
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'number') return String(value);
  const s = String(value);
  if (/^[A-Za-z0-9_./:@-]+$/.test(s) && !/^(true|false|null|yes|no|on|off|~)$/i.test(s) && !/^\d+$/.test(s)) return s;
  return `'${s.replace(/'/g, "''")}'`;
}

function locate(lines, path) {
  let from = 0;
  let to = lines.length;
  let parentIndent = -2;
  let parentIdx = -1;
  for (let i = 0; i < path.length; i++) {
    const key = path[i];
    let childIndent = null;
    for (let j = from; j < to; j++) {
      if (isBlank(lines[j])) continue;
      childIndent = indentOf(lines[j]);
      break;
    }
    if (childIndent === null || childIndent <= parentIndent) childIndent = parentIndent + 2;
    const re = new RegExp(`^ {${childIndent}}${escRe(key)}:(\\s|$)`);
    let hit = -1;
    for (let j = from; j < to; j++) {
      if (!isBlank(lines[j]) && indentOf(lines[j]) === childIndent && re.test(lines[j])) { hit = j; break; }
    }
    if (hit < 0) return { found: false, level: i, from, to, childIndent, parentIdx };
    let end = hit + 1;
    for (; end < to; end++) {
      const l = lines[end];
      if (isBlank(l)) continue;
      const ind = indentOf(l);
      if (ind > childIndent) continue;
      if (ind === childIndent && l.trimStart().startsWith('- ')) continue;
      break;
    }
    if (i === path.length - 1) return { found: true, idx: hit, indent: childIndent, blockEnd: end };
    parentIdx = hit; parentIndent = childIndent; from = hit + 1; to = end;
  }
  return { found: false, level: 0, from: 0, to: lines.length, childIndent: 0, parentIdx: -1 };
}

function lastContentIdx(lines, from, to) {
  for (let j = to - 1; j >= from; j--) if (!isBlank(lines[j])) return j;
  return from - 1;
}

function buildChain(path, level, baseIndent, leafLines) {
  const out = [];
  for (let k = level; k < path.length - 1; k++) out.push(`${' '.repeat(baseIndent + 2 * (k - level))}${path[k]}:`);
  const leafIndent = baseIndent + 2 * (path.length - 1 - level);
  return out.concat(leafLines(leafIndent));
}

function insertMissing(lines, loc, path, leafLines) {
  if (loc.parentIdx >= 0 && /^\s*[^#\s][^:]*:\s*\S/.test(lines[loc.parentIdx]) && !/^\s*[^:]+:\s*#/.test(lines[loc.parentIdx])) {
    throw new Error(`Induk "${path.slice(0, loc.level).join('.')}" bukan blok map; patch YAML dibatalkan`);
  }
  const insertAt = loc.level === 0 ? lastContentIdx(lines, 0, lines.length) + 1 : lastContentIdx(lines, loc.from, loc.to) + 1;
  const base = loc.level === 0 ? 0 : loc.childIndent;
  lines.splice(insertAt, 0, ...buildChain(path, loc.level, base, leafLines));
}

function setScalar(text, path, value) {
  const lines = splitLines(text);
  const loc = locate(lines, path);
  const key = path[path.length - 1];
  if (loc.found) {
    if (lastContentIdx(lines, loc.idx + 1, loc.blockEnd) >= loc.idx + 1) throw new Error(`"${path.join('.')}" adalah blok, bukan nilai tunggal`);
    lines[loc.idx] = `${' '.repeat(loc.indent)}${key}: ${fmt(value)}`;
  } else {
    insertMissing(lines, loc, path, (ind) => [`${' '.repeat(ind)}${key}: ${fmt(value)}`]);
  }
  return lines.join('\n');
}

function setList(text, path, items) {
  const lines = splitLines(text);
  const loc = locate(lines, path);
  const key = path[path.length - 1];
  const leaf = (ind) => (items.length
    ? [`${' '.repeat(ind)}${key}:`, ...items.map(i => `${' '.repeat(ind + 2)}- ${fmt(i)}`)]
    : [`${' '.repeat(ind)}${key}: []`]);
  if (loc.found) {
    const last = Math.max(lastContentIdx(lines, loc.idx, loc.blockEnd), loc.idx);
    lines.splice(loc.idx, last - loc.idx + 1, ...leaf(loc.indent));
  } else {
    insertMissing(lines, loc, path, leaf);
  }
  return lines.join('\n');
}

function unquote(raw) {
  let s = raw.trim();
  if (s.startsWith("'") && s.lastIndexOf("'") > 0) return s.slice(1, s.lastIndexOf("'")).replace(/''/g, "'");
  if (s.startsWith('"') && s.lastIndexOf('"') > 0) return s.slice(1, s.lastIndexOf('"'));
  s = s.replace(/\s+#.*$/, '');
  return s.trim();
}

function getScalar(text, path) {
  const lines = splitLines(text);
  const loc = locate(lines, path);
  if (!loc.found) return undefined;
  const m = lines[loc.idx].match(/^\s*[^:]+:\s*(.*)$/);
  return m ? unquote(m[1]) : undefined;
}

function getList(text, path) {
  const lines = splitLines(text);
  const loc = locate(lines, path);
  if (!loc.found) return undefined;
  const inline = lines[loc.idx].match(/^\s*[^:]+:\s*(.*)$/);
  if (inline && /^\[\s*\]/.test(inline[1].trim())) return [];
  const out = [];
  for (let j = loc.idx + 1; j < loc.blockEnd; j++) {
    const m = lines[j].match(/^\s*-\s+(.*)$/);
    if (m) out.push(unquote(m[1]));
  }
  return out;
}

module.exports = { setScalar, setList, getScalar, getList, fmt };

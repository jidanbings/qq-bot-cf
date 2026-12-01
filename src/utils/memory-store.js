export const MEMORY_TOPIC_HARD = 12;
export const MEMORY_TOPIC_MAX = 6000;
const SINGLE_ITEM_MAX = 400;
const FM_DELIM = '---';

const MARKERS = ['[TOOL]', '[REMEMBER]', '[RECALL]', '[FORGET]'];

function normalizeWhitespace(s) {
  let out = '';
  let lastSpace = false;
  for (const ch of String(s ?? '')) {
    const isSpace = ch === ' ' || ch === '\t';
    if (isSpace) {
      if (!lastSpace) out += ' ';
      lastSpace = true;
    } else {
      out += ch;
      lastSpace = false;
    }
  }
  return out;
}

function stripChars(s, chars) {
  let a = 0;
  let b = s.length;
  while (a < b && chars.includes(s[a])) a++;
  while (b > a && chars.includes(s[b - 1])) b--;
  return s.slice(a, b);
}

function squash(s) {
  let out = '';
  for (const ch of String(s ?? '')) {
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') continue;
    if (ch === '，' || ch === ',' || ch === '。' || ch === '.' || ch === '；' || ch === ';') continue;
    if (ch === '：' || ch === ':' || ch === '、' || ch === '!' || ch === '！' || ch === '?' || ch === '？') continue;
    out += ch;
  }
  return out;
}

export function sanitizeTopic(name) {
  const raw = String(name || '').trim().toLowerCase();
  let out = '';
  for (const ch of raw) {
    if (ch === ' ' || ch === '\t' || ch === '\n') {
      if (out && !out.endsWith('-')) out += '-';
      continue;
    }
    const code = ch.codePointAt(0);
    const isDigit = code >= 48 && code <= 57;
    const isLower = code >= 97 && code <= 122;
    const isCjk = code >= 0x4e00 && code <= 0x9fff;
    if (isDigit || isLower || isCjk || ch === '_' || ch === '-') out += ch;
  }
  out = stripChars(out, '-');
  while (out.includes('--')) out = out.split('--').join('-');
  return out.slice(0, 32);
}

export function splitFrontmatter(raw) {
  const s = String(raw ?? '');
  if (!s.startsWith(FM_DELIM)) return { meta: {}, body: s.trim() };
  const lines = s.split('\n');
  if (lines[0].trim() !== FM_DELIM) return { meta: {}, body: s.trim() };

  let end = -1;
  for (let i = 1; i < lines.length; i++) {
    if (lines[i].trim() === FM_DELIM) {
      end = i;
      break;
    }
  }
  if (end < 0) return { meta: {}, body: s.trim() };

  const meta = {};
  for (let i = 1; i < end; i++) {
    const line = lines[i];
    const idx = line.indexOf(':');
    if (idx <= 0) continue;
    meta[line.slice(0, idx).trim()] = line.slice(idx + 1).trim();
  }
  return { meta, body: lines.slice(end + 1).join('\n').trim() };
}

export function withFrontmatter(meta, body) {
  const lines = [];
  for (const [k, v] of Object.entries(meta || {})) {
    if (v === undefined || v === null || v === '') continue;
    lines.push(`${k}: ${v}`);
  }
  return `${FM_DELIM}\n${lines.join('\n')}\n${FM_DELIM}\n\n${String(body ?? '').trim()}\n`;
}

function parseItems(body) {
  const out = [];
  for (const line of String(body || '').split('\n')) {
    let t = line.trim();
    if (!t) continue;
    if (t.startsWith('-')) t = stripChars(t.slice(1), ' ');
    else if (t.startsWith('*')) t = stripChars(t.slice(1), ' ');
    else if (t.startsWith('•')) t = stripChars(t.slice(1), ' ');
    if (t) out.push(t);
  }
  return out;
}

export function similarText(a, b) {
  const x = squash(a);
  const y = squash(b);
  if (!x || !y) return false;
  if (x === y) return true;
  const short = x.length <= y.length ? x : y;
  const long = x.length <= y.length ? y : x;
  if (short.length >= 4 && long.includes(short)) return true;
  if (short.length < 5) return false;

  const grams = new Set();
  for (let i = 0; i + 1 < short.length; i++) grams.add(short.slice(i, i + 2));
  let hit = 0;
  let total = 0;
  for (let i = 0; i + 1 < long.length; i++) {
    total++;
    if (grams.has(long.slice(i, i + 2))) hit++;
  }
  return total > 0 && hit / total >= 0.75;
}

const CONFLICT_WORDS = [
  ['city', ['住', '地址', '城市', '住在', '搬到']],
  ['name', ['叫', '名字', '姓名', '称呼']],
  ['age', ['岁', '年龄', '生日']],
  ['job', ['职业', '工作', '上班', '就职']],
  ['contact', ['电话', '手机', '邮箱', '微信']],
  ['diet', ['忌口', '吃素', '素食', '过敏', '不吃']],
];

export function conflictKey(text) {
  const s = String(text || '');
  for (const [key, words] of CONFLICT_WORDS) {
    for (const w of words) {
      if (s.includes(w)) return key;
    }
  }
  return '';
}

function memPrefix(ns) {
  return `mem:${ns}:`;
}

export async function listTopics(storage, ns) {
  const prefix = memPrefix(ns);
  let map = null;
  try {
    map = await storage.list({ prefix, limit: 200 });
  } catch {
    return [];
  }
  const out = [];
  for (const [k, v] of map) {
    const name = String(k).slice(prefix.length);
    if (!name || name.includes(':')) continue;
    const { meta, body } = splitFrontmatter(v);
    const items = parseItems(body);
    if (!items.length) continue;
    out.push({
      name,
      body,
      items,
      modified: Number(meta.modified) || 0,
      hits: Number(meta.hits) || 0,
    });
  }
  out.sort((a, b) => b.modified - a.modified);
  return out;
}

export async function readTopic(storage, ns, topic) {
  const name = sanitizeTopic(topic);
  if (!name) return null;
  try {
    const raw = await storage.get(memPrefix(ns) + name);
    if (!raw) return null;
    const { meta, body } = splitFrontmatter(raw);
    return { name, body, items: parseItems(body), meta };
  } catch {
    return null;
  }
}

export async function rememberFact(storage, ns, topic, text) {
  const name = sanitizeTopic(topic) || 'notes';
  let item = String(text || '').trim();
  if (item.startsWith('-') || item.startsWith('*') || item.startsWith('•')) {
    item = stripChars(item.slice(1), ' ');
  }
  item = item.slice(0, SINGLE_ITEM_MAX);
  if (!item) return { ok: false, reason: 'empty', topic: name };

  const existing = await readTopic(storage, ns, name);
  let items = existing ? existing.items.slice() : [];

  if (items.some((l) => similarText(l, item))) {
    const meta = { ...existing.meta, modified: Date.now() };
    await storage.put(memPrefix(ns) + name, withFrontmatter(meta, existing.body));
    return { ok: true, changed: false, topic: name };
  }

  const key = conflictKey(item);
  let replaced = 0;
  if (key) {
    items = items.filter((l) => {
      if (conflictKey(l) === key) {
        replaced++;
        return false;
      }
      return true;
    });
  }

  items.push(item);

  if (!existing) {
    const all = await listTopics(storage, ns);
    if (all.length >= MEMORY_TOPIC_HARD) {
      const victim = all.slice().sort((a, b) => a.hits - b.hits || a.modified - b.modified)[0];
      if (victim) {
        try {
          await storage.delete(memPrefix(ns) + victim.name);
        } catch {}
      }
    }
  }

  let body = items.map((l) => `- ${l}`).join('\n');
  if (body.length > MEMORY_TOPIC_MAX) {
    const keep = [];
    let used = 0;
    for (let i = items.length - 1; i >= 0; i--) {
      const add = items[i].length + 3;
      if (used + add > MEMORY_TOPIC_MAX) break;
      keep.unshift(items[i]);
      used += add;
    }
    body = keep.map((l) => `- ${l}`).join('\n');
  }

  const meta = {
    modified: Date.now(),
    hits: existing ? Number(existing.meta.hits) || 0 : 0,
  };
  await storage.put(memPrefix(ns) + name, withFrontmatter(meta, body));
  return { ok: true, changed: true, topic: name, replaced };
}

export async function forgetFacts(storage, ns, query) {
  if (!squash(query)) return { ok: false, removed: 0 };
  const all = await listTopics(storage, ns);
  let removed = 0;

  for (const t of all) {
    const keep = t.items.filter((l) => !similarText(l, query));
    const gone = t.items.length - keep.length;
    if (!gone) continue;
    removed += gone;
    if (!keep.length) {
      try {
        await storage.delete(memPrefix(ns) + t.name);
      } catch {}
      continue;
    }
    const meta = { ...t.meta, modified: Date.now() };
    try {
      await storage.put(
        memPrefix(ns) + t.name,
        withFrontmatter(meta, keep.map((l) => `- ${l}`).join('\n'))
      );
    } catch {}
  }
  return { ok: removed > 0, removed };
}

export async function bumpHits(storage, ns, names) {
  if (!Array.isArray(names) || !names.length) return;
  for (const name of names) {
    const t = await readTopic(storage, ns, name);
    if (!t) continue;
    const meta = { ...t.meta, hits: (Number(t.meta.hits) || 0) + 1 };
    try {
      await storage.put(memPrefix(ns) + name, withFrontmatter(meta, t.body));
    } catch {}
  }
}

export function stripTrailingMarkerNoise(text) {
  const s = String(text ?? '');
  if (!s.trim()) return '';

  let out = '';
  let i = 0;
  while (i < s.length) {
    let found = -1;
    let marker = '';
    for (const m of MARKERS) {
      const at = s.indexOf(m, i);
      if (at >= 0 && (found < 0 || at < found)) {
        found = at;
        marker = m;
      }
    }
    if (found < 0) {
      out += s.slice(i);
      break;
    }
    out += s.slice(i, found);

    let p = found + marker.length;
    while (p < s.length && (s[p] === ' ' || s[p] === '\t')) p++;

    if (s[p] === '{') {
      let depth = 0;
      let inStr = false;
      let esc = false;
      let end = -1;
      for (let k = p; k < s.length; k++) {
        const ch = s[k];
        if (inStr) {
          if (esc) esc = false;
          else if (ch === '\\') esc = true;
          else if (ch === '"') inStr = false;
          continue;
        }
        if (ch === '"') inStr = true;
        else if (ch === '{') depth++;
        else if (ch === '}') {
          depth--;
          if (depth === 0) {
            end = k;
            break;
          }
        }
      }
      if (end >= 0) {
        i = end + 1;
        if (s[i] === '\n') i++;
        continue;
      }
    }

    const nl = s.indexOf('\n', found);
    i = nl < 0 ? s.length : nl + 1;
  }

  const lines = out.split('\n').map((l) => normalizeWhitespace(l).trim());
  const kept = [];
  for (const l of lines) {
    if (l) kept.push(l);
    else if (kept.length && kept.length < lines.length) {
      if (kept[kept.length - 1] !== '') kept.push('');
    }
  }
  return stripChars(kept.join('\n'), '\n').trim();
}

export function hasDanglingIntent(text) {
  const s = String(text ?? '').trim();
  if (!s) return false;
  const clues = ['翻一下记忆', '查一下记忆', '看一下记忆', '找一下记忆', '让我查', '让我翻', '让我看', '让我找', '[RECALL]'];
  for (const c of clues) {
    if (s.includes(c)) return true;
  }
  return false;
}

export function needsFollowup(text) {
  const s = String(text ?? '').trim();
  if (!s) return true;
  if (hasDanglingIntent(s)) return true;
  const last = s[s.length - 1];
  if (last === '：' || last === ':' || last === '，' || last === ',') return true;
  if (s.length < 30) {
    for (const w of ['以下', '如下', '这些', '下面']) {
      if (s.includes(w)) return true;
    }
  }
  return false;
}

export async function buildMemoryContext(storage, ns, _currentText, { budget = 3200 } = {}) {
  const all = await listTopics(storage, ns);

  if (!all.length) {
    return {
      block: '【长期记忆】目前还没有关于用户的记忆。遇到值得长期记住的事，用 remember 工具记下来。',
      loaded: [],
      hasMemory: false,
      total: 0,
    };
  }

  const parts = [];
  const loaded = [];
  let used = 0;

  for (const t of all) {
    const seg = `## ${t.name}\n` + t.items.map((x) => `- ${x}`).join('\n');
    if (used + seg.length > budget) break;
    parts.push(seg);
    used += seg.length + 2;
    loaded.push(t.name);
  }

  const missing = all.length - loaded.length;
  const hint = missing > 0 ? `\n（还有 ${missing} 个主题没放进来，需要时用 recall 查）` : '';

  return {
    block:
      '【长期记忆】以下是关于用户的已知信息，直接使用，不要重复询问：\n' + parts.join('\n\n') + '\n' + hint,
    loaded,
    hasMemory: true,
    total: all.length,
  };
}

export async function recall(storage, ns, name, { budget = 3500 } = {}) {
  const all = await listTopics(storage, ns);
  if (!all.length) return { block: '', loaded: [], found: false };

  const want = sanitizeTopic(name);
  let picked = want ? all.filter((t) => t.name === want) : [];
  if (!picked.length && want) {
    picked = all.filter((t) => t.name.startsWith(want) || want.startsWith(t.name));
  }
  if (!picked.length) {
    picked = all.filter((t) => t.body.includes(String(name || '')));
  }
  if (!picked.length) return { block: '', loaded: [], found: false };

  const parts = [];
  const loaded = [];
  let used = 0;
  for (const t of picked) {
    if (used >= budget) break;
    const remain = budget - used;
    let body = t.items.map((l) => `- ${l}`).join('\n');
    if (body.length > remain) {
      const keep = [];
      let n = 0;
      for (let i = t.items.length - 1; i >= 0 && n < remain; i--) {
        keep.unshift(t.items[i]);
        n += t.items[i].length + 3;
      }
      body = keep.map((l) => `- ${l}`).join('\n');
    }
    parts.push(`## ${t.name}\n${body}`);
    used += body.length + t.name.length + 4;
    loaded.push(t.name);
  }

  await bumpHits(storage, ns, loaded);
  return { block: `【记忆卡片：${loaded.join('、')}】\n${parts.join('\n\n')}`, loaded, found: true };
}

export function memoryToolSpec() {
  return (
    '\n- remember：{"topic":"主题","text":"一句话"} —— 记下值得长期保留的信息。' +
    '遇到用户偏好、身份、长期项目、重要日期，或用户明确要你记住时调用。' +
    '同一主题自动追加；重复的会被去重；新信息覆盖旧信息时（搬家、改名、换工作）系统会自动替换旧的。' +
    '\n- forget：{"query":"要忘掉的内容"} —— 用户要求忘记某事时调用。' +
    '\n- recall：{"topic":"主题名"} —— 想不起细节时调用，系统会把那张卡片给你。' +
    '\n记忆相关的信息已经全部放在上面的【长期记忆】里了，不需要主动去查。' +
    '这些工具和别的工具用法一样，可以边说边调，不要向用户解释工具本身。'
  );
}

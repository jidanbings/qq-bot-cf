export const MEMORY_TOPIC_HARD = 12;
export const MEMORY_TOPIC_MAX = 6000;
export const MEMORY_ALWAYS = ['profile'];
export const MEMORY_SUGGESTED = ['profile', 'preferences', 'projects', 'people', 'events', 'notes'];

const FM_RE = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/;

export function splitFrontmatter(raw) {
  const s = String(raw ?? '');
  const m = FM_RE.exec(s);
  if (!m) return { meta: {}, body: s.trim() };
  const meta = {};
  for (const line of m[1].split(/\r?\n/)) {
    const i = line.indexOf(':');
    if (i <= 0) continue;
    meta[line.slice(0, i).trim()] = line.slice(i + 1).trim();
  }
  return { meta, body: s.slice(m[0].length).trim() };
}

export function withFrontmatter(meta, body) {
  const lines = [];
  for (const [k, v] of Object.entries(meta || {})) {
    if (v === undefined || v === null || v === '') continue;
    lines.push(`${k}: ${v}`);
  }
  return `---\n${lines.join('\n')}\n---\n\n${String(body ?? '').trim()}\n`;
}

export function tokenize(text) {
  const s = String(text ?? '').toLowerCase();
  const out = new Set();
  for (const w of s.match(/[a-z0-9_]{2,}/g) || []) out.add(w);
  const cjk = s.replace(/[^\u4e00-\u9fff]/g, '');
  for (let i = 0; i + 1 < cjk.length; i++) out.add(cjk.slice(i, i + 2));
  return out;
}

export function relevance(queryTokens, body) {
  if (!queryTokens || !queryTokens.size) return 0;
  const bt = tokenize(body);
  if (!bt.size) return 0;
  let hit = 0;
  for (const t of queryTokens) if (bt.has(t)) hit++;
  return hit / Math.sqrt(bt.size + 1);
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
    if (!body) continue;
    out.push({
      name,
      body,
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
    return { name, body, meta };
  } catch {
    return null;
  }
}

export function sanitizeTopic(name) {
  return String(name || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32);
}

export async function writeTopic(storage, ns, topic, { line, body } = {}) {
  const name = sanitizeTopic(topic) || 'notes';
  const existing = await readTopic(storage, ns, name);
  let text = existing ? existing.body : '';

  if (typeof body === 'string' && body.trim()) {
    text = body.trim();
  } else if (line && String(line).trim()) {
    const item = String(line).trim().replace(/^[-*•]\s*/, '').slice(0, 400);
    const items = text
      ? text
          .split(/\r?\n/)
          .map((l) => l.replace(/^[-*•]\s*/, '').trim())
          .filter(Boolean)
      : [];
    const norm = (s) => s.replace(/\s+/g, '');
    if (items.some((l) => norm(l) === norm(item))) {
      return { ok: true, changed: false, topic: name };
    }
    items.push(item);
    text = items.map((l) => `- ${l}`).join('\n');
  }

  if (!text) return { ok: false, reason: 'empty', topic: name };

  if (!existing) {
    const all = await listTopics(storage, ns);
    if (all.length >= MEMORY_TOPIC_HARD) {
      const droppable = all
        .filter((t) => !MEMORY_ALWAYS.includes(t.name))
        .sort((a, b) => a.modified - b.modified);
      if (droppable.length) {
        try {
          await storage.delete(memPrefix(ns) + droppable[0].name);
        } catch {}
      }
    }
  }

  if (text.length > MEMORY_TOPIC_MAX) {
    const lines = text.split(/\r?\n/);
    while (lines.length > 1 && lines.join('\n').length > MEMORY_TOPIC_MAX) lines.shift();
    text = lines.join('\n');
  }

  const meta = {
    modified: Date.now(),
    hits: existing ? Number(existing.meta.hits) || 0 : 0,
  };
  await storage.put(memPrefix(ns) + name, withFrontmatter(meta, text));
  return { ok: true, changed: true, topic: name, chars: text.length };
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

export function parseMemoryMarkers(text) {
  const out = [];
  const re = /\[REMEMBER\]\s*([^\n|｜]+)\s*[|｜]\s*([^\n\]]+)/gi;
  let m;
  while ((m = re.exec(String(text ?? '')))) {
    const topic = sanitizeTopic(m[1]);
    const line = String(m[2]).trim();
    if (topic && line) out.push({ topic, line });
  }
  return out;
}

export function stripMemoryMarkers(text) {
  return String(text ?? '')
    .replace(/\[REMEMBER\][^\n\]]*/gi, '')
    .replace(/\[RECALL\][^\n\]]*/gi, '')
    .replace(/[ \t]+\n/g, '\n')
    .trim();
}

export async function memoryContext(storage, ns, currentText, { maxTopics = 3, budget = 3000 } = {}) {
  const all = await listTopics(storage, ns);
  if (!all.length) return { block: '', loaded: [], available: [] };

  const q = tokenize(currentText);
  const picked = [];
  const rest = [];
  for (const t of all) {
    if (MEMORY_ALWAYS.includes(t.name)) {
      picked.push({ ...t, score: Infinity });
    } else {
      rest.push({ ...t, score: relevance(q, t.body) });
    }
  }
  rest.sort((a, b) => b.score - a.score || b.modified - a.modified);

  const room = maxTopics;
  for (const t of rest) {
    if (picked.length >= MEMORY_ALWAYS.length + room) break;
    if (t.score <= 0 && picked.length >= MEMORY_ALWAYS.length + 1) break;
    picked.push(t);
  }

  const sections = [];
  const loaded = [];
  let used = 0;
  for (const t of picked) {
    if (used >= budget) break;
    const remain = budget - used;
    const body = t.body.length > remain ? t.body.slice(0, Math.max(0, remain - 10)) + '\n…' : t.body;
    sections.push(`## ${t.name}\n${body}`);
    used += body.length + t.name.length + 4;
    loaded.push(t.name);
  }

  const available = all.map((t) => t.name).filter((n) => !loaded.includes(n));
  const hint = available.length
    ? `\n（还有这些主题未展开，需要时回「[RECALL] 主题名」查看：${available.join('、')}）`
    : '';

  const block =
    '【长期记忆】以下是你之前记下的稳定信息，长期有效，不要反复询问已知内容：\n' +
    sections.join('\n\n') +
    hint;

  return { block, loaded, available };
}

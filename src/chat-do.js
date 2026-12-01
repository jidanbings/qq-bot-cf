import { withRetry } from './utils/retry.js';
import { providerSupportsVision } from './utils/vision.js';
import { providerChat } from './utils/workers-ai.js';
import {
  recall,
  listTopics,
  buildMemoryContext,
  rememberFact,
  forgetFacts,
  stripTrailingMarkerNoise,
  needsFollowup,
  memoryToolSpec,
} from './utils/memory-store.js';
import { contextWindowOf, DEFAULT_CONTEXT_WINDOW } from './utils/context-window.js';

const PREFIX = 'chat:';
const MAX_KEYS = 500;

const COMPACT_AT = 0.5;
const CHARS_PER_TOKEN = 1.6;
const KEEP_RECENT = 12;
const MIN_COMPACT_CHARS = 8000;
const COMPACT_COOLDOWN_MS = 5 * 60 * 1000;
const MAX_TOOL_ROUNDS = 3;

const SUMMARY_SECTIONS = [
  ['goal', '当前目标'],
  ['done', '已完成'],
  ['doing', '进行中'],
  ['todo', '待办'],
  ['decided', '已定的决定'],
  ['open', '未解决的问题'],
];

const MEMORY_NUDGE = '\n\n【记忆】你可以用工具管理长期记忆，不需要向用户解释这些工具。' + memoryToolSpec();

const MEMORY_TOOLS = new Set(['remember', 'recall', 'forget']);

function findToolCall(raw) {
  const s = String(raw ?? '');
  const idx = s.indexOf('[TOOL]');
  if (idx < 0) return '';
  const tail = s.slice(idx);
  const start = tail.indexOf('{');
  if (start < 0) return '';

  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let i = start; i < tail.length; i++) {
    const ch = tail[i];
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
      if (depth === 0) return '[TOOL]' + tail.slice(start, i + 1);
    }
  }
  return '';
}

function tryParseJson(raw) {
  try {
    const v = JSON.parse(raw);
    return v && typeof v === 'object' ? v : null;
  } catch {}
  try {
    const fixed = String(raw)
      .replace(/,\s*([}\]])/g, '$1')
      .replace(/'/g, '"')
      .replace(/\n/g, '\\n');
    const v = JSON.parse(fixed);
    return v && typeof v === 'object' ? v : null;
  } catch {}
  return null;
}

export function parseMemoryCall(text) {
  const s = String(text ?? '');

  const validate = (name, args) => {
    const a = args && typeof args === 'object' ? args : {};
    if (name === 'recall') {
      const t = String(a.topic || a.name || '').trim();
      return t ? { name, args: { topic: t } } : null;
    }
    if (name === 'remember') {
      const t = String(a.text || '').trim();
      if (!t) return null;
      const w = Number(a.weight);
      const args = { topic: String(a.topic || 'notes').trim(), text: t };
      if (Number.isFinite(w) && w >= 1 && w <= 5) args.weight = Math.round(w);
      return { name, args };
    }
    if (name === 'forget') {
      const q = String(a.query || a.text || '').trim();
      return q ? { name, args: { query: q } } : null;
    }
    return null;
  };

  const tagged = /\[TOOL\]\s*(\{[\s\S]*?\})\s*$/m.exec(s) || /\[TOOL\]\s*(\{[\s\S]*?\})/m.exec(s);
  if (tagged) {
    const obj = tryParseJson(tagged[1]);
    if (obj && typeof obj.name === 'string' && MEMORY_TOOLS.has(obj.name)) {
      return validate(obj.name, obj.args);
    }
  }

  const loose = /\[\s*(remember|recall|forget)\s*\]\s*(\{[\s\S]*?\})?/i.exec(s);
  if (loose) {
    const name = loose[1].toLowerCase();
    const obj = loose[2] ? tryParseJson(loose[2]) : null;
    return validate(name, obj);
  }

  return null;
}

function emptySections() {
  const s = {};
  for (const [k] of SUMMARY_SECTIONS) s[k] = '';
  return s;
}

function parseSections(text) {
  const out = emptySections();
  const src = String(text || '');
  if (!src.trim()) return out;
  let cur = '';
  for (const raw of src.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const m = /^##\s*([a-z]+)\s*$/i.exec(line);
    if (m) {
      const k = m[1].toLowerCase();
      cur = out[k] !== undefined ? k : '';
      continue;
    }
    if (!cur) {
      out.goal = out.goal ? `${out.goal} ${line}` : line;
      continue;
    }
    out[cur] = out[cur] ? `${out[cur]}\n${line}` : line;
  }
  return out;
}

function renderSections(sec) {
  const parts = [];
  for (const [k] of SUMMARY_SECTIONS) {
    const v = String((sec && sec[k]) || '').trim();
    if (!v) continue;
    parts.push(`## ${k}\n${v}`);
  }
  return parts.join('\n');
}

function mergeSections(oldSec, newSec) {
  const out = emptySections();
  for (const [k] of SUMMARY_SECTIONS) {
    const a = String((oldSec && oldSec[k]) || '').trim();
    const b = String((newSec && newSec[k]) || '').trim();
    if (k === 'done') {
      const seen = new Set();
      const lines = [];
      for (const src of [a, b]) {
        for (const ln of src.split(/\r?\n/)) {
          const t = ln.trim();
          if (!t) continue;
          const key = t.replace(/^[-*•]\s*/, '').replace(/\s+/g, '');
          if (seen.has(key)) continue;
          seen.add(key);
          lines.push(t);
        }
      }
      out.done = lines.slice(-40).join('\n');
      continue;
    }
    out[k] = b || a;
  }
  return out;
}

function approxTokens(messages) {
  let chars = 0;
  for (const m of Array.isArray(messages) ? messages : []) {
    const c = m && m.content;
    chars += typeof c === 'string' ? c.length : 200;
  }
  return Math.round(chars / CHARS_PER_TOKEN);
}

export class ChatDO {
  constructor(state, env) {
    this.state = state;
    this.env = env;
    this.cache = new Map();
    this.logger = {
      info: (...args) => console.log('[ChatDO]', ...args),
      warn: (...args) => console.warn('[ChatDO]', ...args),
      error: (...args) => console.error('[ChatDO]', ...args),
    };
  }

  async load(key) {
    if (this.cache.has(key)) return this.cache.get(key);
    const stored = await this.state.storage.get(PREFIX + key);
    const session =
      stored && typeof stored === 'object'
        ? {
            messages: Array.isArray(stored.messages) ? stored.messages : [],
            sections: stored.sections && typeof stored.sections === 'object' ? stored.sections : null,
            lastCompactAt: Number(stored.lastCompactAt) || 0,
            lastUsed: stored.lastUsed || Date.now(),
          }
        : {
            messages: [],
            sections: null,
            lastCompactAt: 0,
            lastUsed: Date.now(),
          };
    if (!session.sections) session.sections = emptySections();
    this.cache.set(key, session);
    return session;
  }

  async save(key, session) {
    session.lastUsed = Date.now();
    const limit = 150000;
    while (session.messages.length > 2 && JSON.stringify(session).length > limit) {
      session.messages.shift();
    }
    this.cache.set(key, session);
    await this.state.storage.put(PREFIX + key, session);
  }

  contextChars(session, systemPrompt) {
    let n = String(systemPrompt || '').length;
    for (const m of session.messages) {
      const c = m && m.content;
      n += typeof c === 'string' ? c.length : 200;
    }
    return n;
  }

  shouldCompact(session, systemPrompt, now = Date.now(), contextWindow = DEFAULT_CONTEXT_WINDOW) {
    const chars = this.contextChars(session, systemPrompt);
    if (chars < MIN_COMPACT_CHARS) return false;
    const tokens = Math.round(chars / CHARS_PER_TOKEN);
    if (tokens < contextWindow * COMPACT_AT) return false;
    if (session.messages.length <= KEEP_RECENT + 2) return false;
    const last = Number(session.lastCompactAt) || 0;
    if (last && now - last < COMPACT_COOLDOWN_MS) return false;
    return true;
  }

  async compact(key, session, provider, { force = false } = {}) {
    const keep = Math.max(2, KEEP_RECENT);
    const over = session.messages.length - keep;
    if (over <= 0 && !force) return { compacted: 0 };

    const old = over > 0 ? session.messages.slice(0, over) : session.messages.slice(0, -keep);
    if (!old.length) return { compacted: 0 };
    if (!provider) return { compacted: 0, reason: 'no-provider' };

    const text = old
      .map((m) => {
        const role = m.role === 'user' ? '用户' : '助手';
        const body = typeof m.content === 'string' ? m.content : '[图片]';
        return `${role}：${body}`;
      })
      .join('\n')
      .slice(0, 40000);

    try {
      const combined = await this.chatOnce(provider, [
        {
          role: 'system',
          content:
            '你在整理一段对话的结构化进度，供之后接着聊。只输出下面这些小标题，没有内容的小节整节省略：\n' +
            '## goal\n（用户当前想达成什么，一到两句）\n' +
            '## done\n（已完成的，每行一条，- 开头）\n' +
            '## doing\n（正在做但没做完的）\n' +
            '## todo\n（明确还没做的，每行一条）\n' +
            '## decided\n（已商定、不再改的决定）\n' +
            '## open\n（悬而未决、需回头确认的）\n\n' +
            '规则：写具体的事，不要客套话；不要编造没发生的进展；' +
            '已完成的要从 doing/todo 里去掉；没有内容的小节直接不写。',
        },
        { role: 'user', content: text },
      ]);

      const newSec = parseSections(combined);
      const merged = mergeSections(session.sections, newSec);
      if (!renderSections(merged).trim()) throw new Error('摘要为空');

      session.sections = merged;
      session.messages.splice(0, old.length);
      session.lastCompactAt = Date.now();
      await this.save(key, session);
      this.logger.info(`compacted ${old.length} msgs → ${renderSections(merged).length}字`);
      return { compacted: old.length };
    } catch (e) {
      this.logger.warn(`compact failed (kept ${old.length} msgs): ${e.message}`);
      return { compacted: 0, error: e.message };
    }
  }

  async chatOnce(provider, messages, { timeout = 60000 } = {}) {
    return providerChat(this.env, provider, messages, { temperature: 0.3, timeout });
  }

  async chatTurn(provider, messages, { hasImage = false } = {}) {
    return withRetry(
      async () =>
        providerChat(this.env, provider, messages, {
          temperature:
            provider.temperature === '' || provider.temperature == null
              ? 0.8
              : Number(provider.temperature),
          timeout: hasImage ? 180000 : 90000,
        }),
      {
        maxAttempts: 2,
        delay: 800,
        shouldRetry: (e) =>
          !(e?.name === 'TimeoutError' || e?.name === 'AbortError') &&
          (e.status === undefined || e.status === 429 || e.status >= 500),
        onRetry: (err, attempt) => this.logger.warn(`retry ${attempt}: ${err.message}`),
      }
    );
  }

  async chat(body) {
    const key = String(body.key || '').slice(0, 200);
    if (!key) return { error: 'missing key' };
    const providers = Array.isArray(body.providers) ? body.providers : [];
    if (!providers.length) return { error: '没有可用的 AI' };

    const session = await this.load(key);
    const hasImage = typeof body.image === 'string' && body.image.startsWith('data:');
    const content = String(body.content || '');
    const systemPrompt = String(body.systemPrompt || '');
    const contextWindow = contextWindowOf(body);

    const userMessage = hasImage
      ? {
          role: 'user',
          content: [
            { type: 'text', text: content || '看看这张图' },
            { type: 'image_url', image_url: { url: body.image } },
          ],
        }
      : { role: 'user', content };

    const storedUser = hasImage
      ? { role: 'user', content: content ? `${content}\n[图片]` : '[图片]' }
      : userMessage;
    session.messages.push(storedUser);
    await this.save(key, session);

    let usable = providers;
    if (hasImage) {
      usable = providers.filter((p) => providerSupportsVision(p));
      if (!usable.length) {
        session.messages.pop();
        await this.save(key, session);
        return { error: 'no_vision' };
      }
    }

    let mem = { block: '', loaded: [], hasMemory: false };
    try {
      mem = await buildMemoryContext(this.state.storage, key, content, { budget: 3200 });
    } catch (e) {
      this.logger.warn(`记忆加载跳过: ${e.message}`);
    }
    const msgs = this.buildMessages(session, systemPrompt, hasImage ? userMessage : null, mem);

    let lastErr = null;
    for (const provider of usable) {
      try {
        let convo = msgs;
        let raw = '';
        let usedMemory = false;

        for (let round = 0; round < MAX_TOOL_ROUNDS; round++) {
          raw = await this.chatTurn(provider, convo, { hasImage: hasImage && round === 0 });
          if (!raw) throw new Error('AI 返回空内容');

          const call = parseMemoryCall(raw);
          if (!call) break;

          usedMemory = true;
          const outcome = await this.runMemoryTool(key, call);
          convo = convo.concat([
            { role: 'assistant', content: stripTrailingMarkerNoise(raw) || '（处理一下）' },
            { role: 'system', content: outcome.result },
            { role: 'user', content: outcome.next },
          ]);
        }

        let text = stripTrailingMarkerNoise(raw);
        if (needsFollowup(text)) {
          const fixConvo = convo.concat([
            { role: 'assistant', content: text || '（我刚才想说点什么）' },
            {
              role: 'system',
              content:
                '你上一句没说完就断了。现在直接给用户一句完整、自然的话，不要再提「翻记忆」「查一下」这类过程。',
            },
            { role: 'user', content: '接着说。' },
          ]);
          const fixed = await this.chatTurn(provider, fixConvo, { hasImage: false });
          if (fixed) text = stripTrailingMarkerNoise(fixed) || text;
        }

        const toolReply = findToolCall(raw);
        const result = { text };
        if (toolReply) result.toolText = toolReply;
        if (usedMemory) result.usedMemory = true;
        if (this.shouldCompact(session, systemPrompt, Date.now(), contextWindow)) {
          await this.compact(key, session, provider);
          result.compacted = true;
        }
        await this.save(key, session);
        return {
          ...result,
          provider: { id: provider.id || '', name: provider.name || '', model: provider.model || '' },
        };
      } catch (e) {
        lastErr = e;
        this.logger.warn(`${provider.name || provider.model} 失败: ${e.message}`);
      }
    }
    session.messages.pop();
    await this.save(key, session);
    return { error: `全部 AI 调用失败：${lastErr ? lastErr.message : '未知原因'}` };
  }

  async runMemoryTool(key, call) {
    try {
      if (call.name === 'recall') {
        const got = await recall(this.state.storage, key, call.args.topic, { budget: 3500 });
        if (got.found) {
          return {
            result: got.block,
            next: '这是你查到的记忆。基于它回答用户，不要再提查记忆的过程。',
          };
        }
        return {
          result: '（没有找到对应的记忆卡片）',
          next: '你没查到相关内容。直接根据已知信息回答，或如实说想不起来了，不要再查一次。',
        };
      }

      if (call.name === 'remember') {
        const r = await rememberFact(this.state.storage, key, call.args.topic, call.args.text);
        this.logger.info(`remember ${r.topic}: changed=${r.changed} replaced=${r.replaced || 0}`);
        const note = r.replaced ? `已记住，并替换了旧的同类信息（${r.topic}）` : r.changed ? `已记住（${r.topic}）` : `这条已经记过了（${r.topic}）`;
        return {
          result: note,
          next: '记忆已保存。接着正常回复用户，不要提「已记住」这个动作。',
        };
      }

      if (call.name === 'forget') {
        const r = await forgetFacts(this.state.storage, key, call.args.query);
        return {
          result: r.removed ? `已删除 ${r.removed} 条相关记忆` : '没有找到匹配的记忆',
          next: '接着正常回复用户。',
        };
      }

      return { result: `不支持的操作 ${call.name}`, next: '接着正常回复用户。' };
    } catch (e) {
      this.logger.warn(`memory tool failed: ${e.message}`);
      return { result: `记忆操作失败：${e.message}`, next: '别纠结工具，直接回复用户。' };
    }
  }

  buildMessages(session, systemPrompt, imageMessage, mem) {
    const out = [{ role: 'system', content: String(systemPrompt || '') }];

    if (mem && mem.block) out.push({ role: 'system', content: mem.block });

    const summary = renderSections(session.sections);
    if (summary) {
      out.push({
        role: 'system',
        content: `【对话进度】这是你们此前聊到的地方，接着往下进行：\n${summary}`,
      });
    }

    let history = imageMessage ? session.messages.slice(0, -1) : session.messages;
    out.push(...history);
    if (imageMessage) out.push(imageMessage);
    out.push({ role: 'system', content: MEMORY_NUDGE.trim() });
    return out;
  }

  async record(body) {
    const key = String(body.key || '').slice(0, 200);
    if (!key) return { error: 'missing key' };
    const session = await this.load(key);
    if (body.assistant) {
      session.messages.push({ role: 'assistant', content: String(body.assistant).slice(0, 4000) });
    }
    await this.save(key, session);
    return { ok: true, turns: session.messages.length };
  }

  async addFact(body) {
    const key = String(body.key || '').slice(0, 200);
    if (!key) return { error: 'missing key' };
    const text = String(body.text || '').trim().slice(0, 400);
    if (!text) return { error: 'empty fact' };
    const r = await rememberFact(this.state.storage, key, body.topic || 'notes', text);
    return { ok: true, added: !!r.changed, topic: r.topic };
  }

  async inspect(body) {
    const key = String(body.key || '').slice(0, 200);
    if (!key) return { error: 'missing key' };
    const s = await this.load(key);
    const topics = await listTopics(this.state.storage, key);
    const recent = (s.messages || []).slice(-8).map((m) => ({
      role: m.role,
      content: typeof m.content === 'string' ? m.content.slice(0, 200) : '[图片]',
    }));
    const chars = this.contextChars(s, '');
    const summary = renderSections(s.sections);
    const win = contextWindowOf(body);
    return {
      messages: s.messages.length,
      messagesChars: chars,
      approxTokens: Math.round(chars / CHARS_PER_TOKEN),
      contextWindow: win,
      contextWindowSource: win === DEFAULT_CONTEXT_WINDOW ? 'default' : 'resolved',
      compactAt: COMPACT_AT,
      usageRatio: Math.round((chars / CHARS_PER_TOKEN / win) * 1000) / 1000,
      summary,
      summaryLen: summary.length,
      sections: s.sections,
      topics: topics.map((t) => ({ name: t.name, chars: t.body.length, modified: t.modified })),
      facts: topics.map((t) => ({ slot: t.name, text: t.body.slice(0, 200) })),
      factsSlotted: topics.length,
      recent,
    };
  }

  async reset(body) {
    const key = String(body.key || '').slice(0, 200);
    if (!key) return { error: 'missing key' };
    this.cache.delete(key);
    await this.state.storage.delete(PREFIX + key);
    return { ok: true };
  }

  async fetch(request) {
    const url = new URL(request.url);
    if (request.method !== 'POST') return new Response('method not allowed', { status: 405 });
    try {
      const body = await request.json().catch(() => ({}));
      if (url.pathname === '/chat') return Response.json(await this.chat(body));
      if (url.pathname === '/record') return Response.json(await this.record(body));
      if (url.pathname === '/fact') return Response.json(await this.addFact(body));
      if (url.pathname === '/state') return Response.json(await this.inspect(body));
      if (url.pathname === '/compact') {
        const key = String(body.key || '').slice(0, 200);
        const session = await this.load(key);
        const provider = (Array.isArray(body.providers) ? body.providers : [])[0];
        return Response.json(await this.compact(key, session, provider, { force: true }));
      }
      if (url.pathname === '/reset') return Response.json(await this.reset(body));
      return new Response('not found', { status: 404 });
    } catch (e) {
      this.logger.error(`fetch error: ${e && e.message}`);
      return Response.json({ error: String((e && e.message) || e) }, { status: 500 });
    }
  }
}

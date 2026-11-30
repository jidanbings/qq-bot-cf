import { withRetry } from './utils/retry.js';
import { providerSupportsVision } from './utils/vision.js';
import { providerChat } from './utils/workers-ai.js';
import {
  listTopics,
  writeTopic,
  memoryContext,
  parseMemoryMarkers,
  stripMemoryMarkers,
  sanitizeTopic,
  MEMORY_ALWAYS,
} from './utils/memory-store.js';
import { contextWindowOf, DEFAULT_CONTEXT_WINDOW } from './utils/context-window.js';

const PREFIX = 'chat:';
const MAX_KEYS = 500;

const COMPACT_AT = 0.5;
const CHARS_PER_TOKEN = 1.6;
const KEEP_RECENT = 12;
const MIN_COMPACT_CHARS = 8000;
const COMPACT_COOLDOWN_MS = 5 * 60 * 1000;

const SUMMARY_SECTIONS = [
  ['goal', '当前目标'],
  ['done', '已完成'],
  ['doing', '进行中'],
  ['todo', '待办'],
  ['decided', '已定的决定'],
  ['open', '未解决的问题'],
];

const MEMORY_NUDGE =
  '\n\n【记忆】你有一份长期记忆，按主题存成小卡片（profile / preferences / projects / people / events / notes 等）。' +
  '\n- 需要回想细节时，可以输出 [RECALL] 主题名 让系统把那张卡片展开给你。' +
  '\n- 遇到值得长期记住的事（用户偏好、身份、长期项目、重要日期、明确要求你记住的内容），' +
  '在回复末尾单独一行写 [REMEMBER] 主题 | 一句话内容，系统会存进记忆。' +
  '\n- 只记稳定的、以后还用得上的信息；一次性的闲聊、临时情绪不要记。' +
  '\n- 这两个标记都只给系统看，不要向用户解释它们。';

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

    const recallTopic = this.pickRecallTopic(content);
    if (recallTopic) {
      await writeTopic(this.state.storage, key, recallTopic, {});
    }

    const mem = await memoryContext(this.state.storage, key, content, { maxTopics: 3, budget: 3000 });
    const msgs = this.buildMessages(session, systemPrompt, hasImage ? userMessage : null, mem);

    let lastErr = null;
    for (const provider of usable) {
      try {
        const raw = await this.chatTurn(provider, msgs, { hasImage });
        if (!raw) throw new Error('AI 返回空内容');

        await this.absorbMemory(key, raw);

        const result = { text: stripMemoryMarkers(raw) };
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

  pickRecallTopic(text) {
    const m = /\[RECALL\]\s*([^\n\]]+)/i.exec(String(text || ''));
    if (!m) return '';
    return sanitizeTopic(m[1]);
  }

  async absorbMemory(key, rawText) {
    const items = parseMemoryMarkers(rawText);
    if (!items.length) return;
    for (const it of items) {
      try {
        await writeTopic(this.state.storage, key, it.topic, { line: it.line });
      } catch (e) {
        this.logger.warn(`remember failed ${it.topic}: ${e.message}`);
      }
    }
    this.logger.info(`saved ${items.length} memories: ${items.map((i) => i.topic).join(',')}`);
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
    const topic = sanitizeTopic(body.topic) || 'notes';
    const r = await writeTopic(this.state.storage, key, topic, { line: text });
    return { ok: true, added: !!r.changed, topic };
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

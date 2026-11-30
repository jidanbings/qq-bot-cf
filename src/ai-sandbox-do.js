import { withRetry } from './utils/retry.js';
import { providerChat } from './utils/workers-ai.js';

const META = 'meta';
const FILE_PREFIX = 'file:';
const MAX_FILES = 5000;
const MAX_FILE_BYTES = 1.9 * 1024 * 1024;
const MAX_TOTAL_BYTES = 1024 * 1024 * 1024;
const MAX_STEPS = 40;
const MAX_OPS_PER_STEP = 20;
const MAX_STEP_CHARS = 20000;
const MAX_ROUND_CHARS = 40000;

export const AIDO_ENV_RULES = `

【沙箱】
隔离的 Durable Object，只有当前用户的虚拟文件（users/<编号>/）。单文件 ≤1.9MB，总量 ≤1GB。
只能动文件：不能发消息、不能联网、不能调其他 DO、不能执行命令。路径用相对路径，不要 ..。

操作语法（写在回复末尾，不会展示给用户）：
[ENV]{"op":"file.write","path":"a.md","content":"..."}
[ENV]{"op":"file.read","path":"a.md"}
[ENV]{"op":"file.list"}
[ENV]{"op":"file.delete","path":"a.md"}
[ENV]{"op":"file.send","path":"a.md"}
[ENV:WRITE path="a.md"]
……正文原样写这里，多行不用转义……
[/ENV]
[ENV:APPEND path="a.md"]
……续写……
[/ENV]

超过 300 字必须用 [ENV:WRITE] 块，别塞进 JSON 字符串。
每轮最多 ${MAX_OPS_PER_STEP} 个操作，最多 ${MAX_STEPS} 轮。系统会回执行结果，你根据结果继续，做完了只给最终答复。
**一次能写多少就一次写多少**：别挤牙膏式地一次写一小段，能在同一轮里把多个文件或多个操作一起做完就一起做。
文件大了就分几次：先 file.write 建头，再 file.append 续写后面几段，单文件上限约 2MB。
不要在正文里说「已写入」，除非系统回执确认成功。

【发送文件】
用户明确要文件（发我/给我/发送/下载/附件/打包）时才用 file.send；列目录、聊天、改文件都不发。
要文件时必须在同一轮或下一轮输出 file.send，别只回「已保存」。
沙箱不支持 zip，遇到打包要求就逐个 file.send。
文件不存在就直说，绝不要新建空文件冒充。

【排版】
可以用 Markdown 表格，但每个格子填真实值。路径、大小、修改时间照抄 file.list 给你的原文。
不要用 # 标题、不要用 ** 加粗（QQ 会原样显示星号）。`;

function safePath(p) {
  const s = String(p || '')
    .replace(/\\/g, '/')
    .trim()
    .replace(/^\.\//, '');
  if (!s || s.startsWith('/') || s.includes('..') || s.length > 120) return null;
  return s;
}

function userBase(sb) {
  return sb && sb.owner ? `users/${sb.owner}/` : '';
}

function resolveIn(sb, p) {
  const s = safePath(p);
  if (!s) return null;
  if (s.startsWith('users/')) return s;
  return userBase(sb) + s;
}

function fmtTime(ms) {
  const n = Number(ms);
  if (!n) return '';
  const d = new Date(n);
  const p = (x) => String(x).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function byteLen(s) {
  return new TextEncoder().encode(String(s ?? '')).length;
}

function renderFiles(sb) {
  const paths = Object.keys(sb.files || {});
  if (!paths.length) return '\n\n【当前沙箱】\n文件：（空）';
  const lines = paths.map((p) => {
    const t = fmtTime((sb.fileMeta || {})[p]);
    return `- ${p} ｜ ${byteLen(sb.files[p])}B${t ? ` ｜ 修改于 ${t}` : ''}`;
  });
  return `\n\n【当前沙箱】\n文件（共 ${paths.length} 个）：\n${lines.join('\n')}`;
}

function tryJsonOp(raw) {
  const s = String(raw || '').trim();
  if (!s) return null;
  try {
    const op = JSON.parse(s);
    if (op && typeof op === 'object' && typeof op.op === 'string') {
      op.op = normalizeOpName(op.op);
      return op;
    }
  } catch {}
  const m = /^\{[\s\S]*\}$/.exec(s);
  if (m) {
    try {
      const fixed = s
        .replace(/,\s*([}\]])/g, '$1')
        .replace(/'/g, '"')
        .replace(/\n/g, '\\n');
      const op = JSON.parse(fixed);
      if (op && typeof op === 'object' && typeof op.op === 'string') {
        op.op = normalizeOpName(op.op);
        return op;
      }
    } catch {}
  }
  return null;
}

function normalizeOpName(name) {
  const n = String(name || '')
    .trim()
    .toLowerCase()
    .replace(/^sandbox[./]/, '')
    .replace(/^file[._]/, 'file.');
  const map = {
    write: 'file.write',
    read: 'file.read',
    list: 'file.list',
    delete: 'file.delete',
    remove: 'file.delete',
    send: 'file.send',
    append: 'file.append',
    'file.write': 'file.write',
    'file.read': 'file.read',
    'file.list': 'file.list',
    'file.delete': 'file.delete',
    'file.send': 'file.send',
    'file.append': 'file.append',
    create: 'file.write',
    save: 'file.write',
    cat: 'file.read',
    ls: 'file.list',
  };
  return map[n] || n;
}

export function parseEnvOps(text) {
  const ops = [];
  const kept = [];
  const problems = [];
  const lines = String(text || '').split('\n');

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();

    const block = /^\[ENV:(WRITE|APPEND)\s+path="([^"]*)"\s*\]$/i.exec(trimmed);
    if (block) {
      const path = block[2];
      const content = [];
      let j = i + 1;
      let closed = false;
      for (; j < lines.length; j++) {
        if (lines[j].trim() === '[/ENV]') {
          closed = true;
          break;
        }
        content.push(lines[j]);
      }
      if (!closed) {
        problems.push(`[ENV:${block[1]}] path="${path}" 缺少 [/ENV] 结束标记，这一段没有执行`);
        i = j;
        continue;
      }
      ops.push({
        op: block[1].toUpperCase() === 'WRITE' ? 'file.write' : 'file.append',
        path,
        content: content.join('\n'),
      });
      i = j;
      continue;
    }

    if (trimmed.startsWith('[ENV]')) {
      const op = tryJsonOp(trimmed.slice(5));
      if (op) {
        ops.push(op);
      } else {
        problems.push(`这行操作无法解析，没有执行：${trimmed.slice(0, 120)}`);
      }
      continue;
    }

    kept.push(line);
  }

  return { reply: kept.join('\n').trim(), ops: ops.slice(0, MAX_OPS_PER_STEP), problems };
}

function totalBytes(files) {
  return Object.values(files || {}).reduce((n, s) => n + byteLen(s), 0);
}

function clampContentForWrite(content) {
  const s = String(content == null ? '' : content);
  if (byteLen(s) <= MAX_FILE_BYTES) return { ok: true, s };
  let cut = s.length;
  while (cut > 0 && byteLen(s.slice(0, cut)) > MAX_FILE_BYTES) {
    cut = Math.floor(cut * 0.9);
  }
  return { ok: false, s: s.slice(0, cut) };
}

export function applyEnvOps(sb, ops) {
  const results = [];
  if (!sb.files) sb.files = {};
  for (const op of ops) {
    try {
      if (op.op === 'file.list') {
        const res = renderFiles(sb).replace(/^\n\n【当前沙箱】\n/, '');
        results.push(res);
        continue;
      }

      if (op.op === 'file.write' || op.op === 'file.append') {
        const p = resolveIn(sb, op.path);
        if (!p) {
          results.push(`写入失败：非法路径 ${JSON.stringify(op.path)}（不要以 / 开头，不要含 ..）`);
          continue;
        }
        const isAppend = op.op === 'file.append' && p in sb.files;
        const raw = String(op.content == null ? '' : op.content);
        const merged = isAppend ? `${sb.files[p]}\n${raw}` : raw;
        const fit = clampContentForWrite(merged);
        if (!fit.ok) {
          results.push(
            `写入失败：${p} 内容超过单文件上限 ${Math.round(MAX_FILE_BYTES / 1024)}KB。` +
              `请拆成多次：先用 file.write 写第一段，再用 file.append 续写后面几段。`
          );
          continue;
        }
        if (!(p in sb.files) && Object.keys(sb.files).length >= MAX_FILES) {
          results.push(`写入失败：文件数已达上限 ${MAX_FILES}`);
          continue;
        }
        const next = { ...sb.files, [p]: fit.s };
        if (totalBytes(next) > MAX_TOTAL_BYTES) {
          results.push(`写入失败：沙箱总量超过上限`);
          continue;
        }
        sb.files = next;
        results.push(
          isAppend
            ? `已追加 ${p}（现在 ${byteLen(fit.s)}B）`
            : `已写入 ${p}（${byteLen(fit.s)}B）`
        );
        continue;
      }

      if (op.op === 'file.read') {
        const p = resolveIn(sb, op.path);
        if (!p || !(p in sb.files)) {
          results.push(`读取失败：${op.path} 不存在。可以先 file.list 看看有哪些文件。`);
          continue;
        }
        const body = sb.files[p];
        results.push(
          body.length > MAX_STEP_CHARS
            ? `${p} 的内容（前 ${MAX_STEP_CHARS} 字，共 ${body.length} 字）：\n${body.slice(0, MAX_STEP_CHARS)}`
            : `${p} 的内容：\n${body}`
        );
        continue;
      }

      if (op.op === 'file.delete') {
        const p = resolveIn(sb, op.path);
        if (!p || !(p in sb.files)) {
          results.push(`删除失败：${op.path} 不存在`);
          continue;
        }
        delete sb.files[p];
        results.push(`已删除 ${p}`);
        continue;
      }

      if (op.op === 'file.send') {
        results.push(`__SEND__:${op.path || ''}`);
        continue;
      }

      results.push(`不支持的操作：${op.op}（可用：file.write / file.append / file.read / file.list / file.delete / file.send）`);
    } catch (e) {
      results.push(`操作失败：${e && e.message}`);
    }
  }
  return results;
}

export class AiDO {
  constructor(state, env) {
    this.state = state;
    this.env = env;
  }

  async load() {
    const meta = (await this.state.storage.get(META)) || {};
    const files = {};
    try {
      const list = await this.state.storage.list({ prefix: FILE_PREFIX, limit: MAX_FILES });
      for (const [k, v] of list) files[k.slice(FILE_PREFIX.length)] = String(v);
    } catch {}
    const fileMeta = meta.fileMeta && typeof meta.fileMeta === 'object' ? meta.fileMeta : {};
    return {
      files,
      fileMeta,
      owner: typeof meta.owner === 'string' ? meta.owner : '',
      scope: typeof meta.scope === 'string' ? meta.scope : '',
      kind: typeof meta.kind === 'string' ? meta.kind : '',
      runs: Number(meta.runs) || 0,
      updatedAt: Number(meta.updatedAt) || 0,
      log: Array.isArray(meta.log) ? meta.log : [],
    };
  }

  async save(sb, before) {
    sb.updatedAt = Date.now();
    const prev = before || {};
    const puts = {};
    const fileMeta = { ...(sb.fileMeta || {}) };
    for (const [p, v] of Object.entries(sb.files)) {
      if (prev[p] !== v) {
        puts[FILE_PREFIX + p] = v;
        fileMeta[p] = sb.updatedAt;
      } else if (!fileMeta[p]) {
        fileMeta[p] = sb.updatedAt;
      }
    }
    const dels = Object.keys(prev)
      .filter((p) => !(p in sb.files))
      .map((p) => FILE_PREFIX + p);
    for (const k of Object.keys(fileMeta)) {
      if (!(k in sb.files)) delete fileMeta[k];
    }
    sb.fileMeta = fileMeta;
    if (Object.keys(puts).length) await this.state.storage.put(puts);
    if (dels.length) await this.state.storage.delete(dels);
    await this.state.storage.put(META, {
      owner: sb.owner || '',
      scope: sb.scope || '',
      kind: sb.kind || '',
      runs: sb.runs,
      updatedAt: sb.updatedAt,
      fileMeta,
      log: sb.log,
    });
  }

  async callProvider(provider, messages) {
    return withRetry(
      () =>
        providerChat(this.env, provider, messages, {
          temperature:
            provider.temperature === '' || provider.temperature == null ? 0.6 : Number(provider.temperature),
          timeout: 180000,
        }),
      {
        maxAttempts: 2,
        delay: 800,
        shouldRetry: (e) => e.status === undefined || e.status === 429 || e.status >= 500,
      }
    );
  }

  envUsageReport(sb, ops, results) {
    const list = [];
    if (ops.length) {
      list.push(`本轮执行了 ${ops.length} 个操作：`);
      for (let i = 0; i < ops.length; i++) {
        const r = String(results[i] || '').replace(/^__SEND__:/, '已加入发送队列：');
        list.push(`- ${ops[i].op} ${ops[i].path ? ops[i].path + ' → ' : ''}${r.split('\n')[0]}`);
      }
    }
    list.push(renderFiles(sb).trim());
    return list.join('\n');
  }

  async run({ task, systemPrompt, providers, scope, kind, owner }) {
    const sb = await this.load();
    if (owner) sb.owner = String(owner).slice(0, 32);
    if (scope) sb.scope = String(scope).slice(0, 120);
    if (kind) sb.kind = String(kind).slice(0, 16);

    const basePrompt = String(systemPrompt || '') + AIDO_ENV_RULES + renderFiles(sb);
    const messages = [
      { role: 'system', content: basePrompt },
      { role: 'user', content: String(task || '').slice(0, 16000) },
    ];

    let reply = '';
    let steps = 0;
    let lastErr = null;
    let usedProvider = null;
    const sendQueue = [];

    for (; steps < MAX_STEPS; steps++) {
      let raw = null;
      for (const provider of providers || []) {
        try {
          raw = await this.callProvider(provider, messages);
          usedProvider = provider;
          break;
        } catch (e) {
          lastErr = e;
        }
      }
      if (!raw) return { error: `全部 AI 调用失败：${lastErr ? lastErr.message : '未配置 AI'}` };

      const { reply: text, ops, problems } = parseEnvOps(raw);
      if (text) reply = text;

      if (!ops.length) {
        if (problems.length && steps + 1 < MAX_STEPS) {
          messages.push({ role: 'assistant', content: raw.slice(0, MAX_ROUND_CHARS) });
          messages.push({
            role: 'user',
            content: `你上一轮的操作有问题，没有执行：\n${problems.join('\n')}\n请重新输出正确的 [ENV] 操作。`,
          });
          continue;
        }
        break;
      }

      const sendOps = ops.filter((o) => o.op === 'file.send');
      const otherOps = ops.filter((o) => o.op !== 'file.send');
      const before = { ...sb.files };
      const results = applyEnvOps(sb, [...otherOps, ...sendOps].filter((o) => o.op !== 'file.send'));

      for (const op of sendOps) {
        const p = resolveIn(sb, op.path);
        if (!p || !(p in sb.files)) {
          results.push(`发送失败：${op.path} 不存在`);
        } else if (sendQueue.length >= 50) {
          results.push('发送失败：一次最多 50 个文件');
        } else if (!sendQueue.includes(p)) {
          sendQueue.push(p);
          results.push(`已加入发送队列：${p}`);
        } else {
          results.push(`${p} 已经在发送队列里了`);
        }
      }

      await this.save(sb, before);

      if (problems.length) results.push(...problems);

      messages.push({ role: 'assistant', content: raw.slice(0, MAX_ROUND_CHARS) });
      messages.push({
        role: 'user',
        content:
          this.envUsageReport(sb, ops, results) +
          '\n\n任务完成就直接给最终答复（不要再输出 [ENV]）；没完成就继续输出需要的 [ENV] 操作。',
      });
    }

    sb.runs += 1;
    sb.log.push({
      task: String(task).slice(0, 120),
      reply: String(reply).slice(0, 160),
      at: Date.now(),
      steps: steps + 1,
    });
    if (sb.log.length > 20) sb.log.shift();
    await this.save(sb, {});
    await this.syncIndex(scope, kind, sb, task);

    return {
      reply: reply || '（任务处理完了，但没有给出正文）',
      steps: steps + 1,
      files: Object.keys(sb.files).length,
      runs: sb.runs,
      send: sendQueue,
      model: usedProvider ? `${usedProvider.name} · ${usedProvider.model}` : '',
    };
  }

  async touch({ scope, kind, owner, lastTask }) {
    const sb = await this.load();
    if (owner && !sb.owner) sb.owner = String(owner).slice(0, 32);
    const task = String(lastTask || '').slice(0, 120);
    await this.syncIndex(scope || sb.scope || '', kind || sb.kind || 'group', sb, task, {
      keepUpdatedAt: true,
    });
    return { ok: true };
  }

  async syncIndex(scope, kind, sb, lastTask, { keepUpdatedAt = false } = {}) {
    try {
      if (!scope || !this.env || !this.env.DB) return;
      const { getSandbox, upsertSandbox } = await import('./db.js');
      const prev = keepUpdatedAt ? await getSandbox(this.env, scope).catch(() => null) : null;
      await upsertSandbox(this.env, {
        scope,
        kind,
        runs: sb.runs,
        files: Object.keys(sb.files).length,
        lastTask,
        updatedAt: keepUpdatedAt && prev ? prev.updated_at : sb.updatedAt,
      });
    } catch (e) {
      console.warn('[AIDO] index sync failed:', e && e.message);
    }
  }

  async getState() {
    const sb = await this.load();
    return {
      files: Object.keys(sb.files).map((p) => ({
        path: p,
        bytes: byteLen(sb.files[p]),
        updatedAt: Number((sb.fileMeta || {})[p]) || sb.updatedAt || 0,
        content: sb.files[p].slice(0, 4000),
      })),
      runs: sb.runs,
      updatedAt: sb.updatedAt,
      log: sb.log.slice(-10),
    };
  }

  async putFile({ name, content, path, owner, scope, kind }) {
    const sb = await this.load();
    if (owner) sb.owner = String(owner).slice(0, 32);
    const rawName = String(name || '').trim() || 'upload.txt';
    const base = rawName.replace(/\\/g, '/').split('/').pop().slice(0, 80) || 'upload.txt';
    const target = resolveIn(sb, String(path || base));
    if (!target) return { error: '非法文件名' };
    const text = String(content == null ? '' : content);
    const fit = clampContentForWrite(text);
    if (!fit.ok) return { error: `文件超过单文件上限 ${Math.round(MAX_FILE_BYTES / 1024)}KB` };
    if (!(target in sb.files) && Object.keys(sb.files).length >= MAX_FILES) {
      return { error: `文件数已达上限 ${MAX_FILES}` };
    }
    const next = { ...sb.files, [target]: fit.s };
    if (totalBytes(next) > MAX_TOTAL_BYTES) return { error: '沙箱总量已满' };
    const before = { ...sb.files };
    sb.files = next;
    sb.runs = (sb.runs || 0) + 1;
    if (scope) sb.scope = String(scope).slice(0, 120);
    if (kind) sb.kind = String(kind).slice(0, 16);
    await this.save(sb, before);
    await this.syncIndex(sb.scope || '', sb.kind || '', sb, sb.lastTask || '');
    return { ok: true, path: target, bytes: byteLen(fit.s) };
  }

  async readFile(path) {
    const meta = (await this.state.storage.get(META)) || {};
    const resolved = resolveIn({ owner: meta.owner || '' }, path);
    const raw = safePath(path);
    for (const p of [resolved, raw]) {
      if (!p) continue;
      try {
        const v = await this.state.storage.get(FILE_PREFIX + p);
        if (typeof v === 'string') return { path: p, content: v, bytes: byteLen(v) };
      } catch {}
    }
    return { error: '文件不存在' };
  }

  async reset() {
    try {
      const list = await this.state.storage.list({ prefix: FILE_PREFIX });
      const keys = [...list.keys()];
      if (keys.length) await this.state.storage.delete(keys);
    } catch {}
    await this.state.storage.delete(META);
    return { ok: true };
  }

  async fetch(request) {
    const url = new URL(request.url);
    if (request.method !== 'POST') return new Response('method not allowed', { status: 405 });
    try {
      const body = await request.json().catch(() => ({}));
      if (url.pathname === '/run') return Response.json(await this.run(body));
      if (url.pathname === '/state') return Response.json(await this.getState());
      if (url.pathname === '/touch') return Response.json(await this.touch(body));
      if (url.pathname === '/file') return Response.json(await this.readFile(body.path));
      if (url.pathname === '/put') return Response.json(await this.putFile(body));
      if (url.pathname === '/reset') return Response.json(await this.reset());
      return new Response('not found', { status: 404 });
    } catch (e) {
      console.warn('[AIDO] fetch error:', e && e.message);
      return Response.json({ error: String((e && e.message) || e) }, { status: 500 });
    }
  }
}

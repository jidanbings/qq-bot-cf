const DEFAULT_CONTEXT_WINDOW = 262144;

const WINDOW_BY_MODEL = [
  [/deepseek-v4/i, 1048576],
  [/deepseek-(v3\.2|v3\.1|r1|chat|reasoner)/i, 163840],
  [/gpt-6/i, 1050000],
  [/gpt-5/i, 400000],
  [/gpt-4\.1/i, 1047576],
  [/gpt-4o|gpt-4-turbo/i, 128000],
  [/gpt-4-32k/i, 32768],
  [/gpt-3\.5/i, 16385],
  [/o3|o4-mini/i, 200000],
  [/claude-(opus|sonnet|haiku|fable)-?5/i, 1000000],
  [/claude-(opus|sonnet|haiku)-?4/i, 200000],
  [/claude-3/i, 200000],
  [/gemini-4|gemini-3|gemini-2\.5/i, 1048576],
  [/gemini-2\.0|gemini-1\.5/i, 1048576],
  [/gemma/i, 131072],
  [/qwen4/i, 1000000],
  [/qwen3\.8-27b/i, 1024000],
  [/qwen3/i, 262144],
  [/qwen-(max|plus|turbo)/i, 1000000],
  [/kimi-k3/i, 1048576],
  [/kimi-k2|kimi|moonshot/i, 262144],
  [/llama-4-scout/i, 1310720],
  [/llama-4-maverick/i, 524288],
  [/llama-3/i, 131072],
  [/mistral-large-4/i, 1048576],
  [/mistral-large-2|mistral-large/i, 131072],
  [/mistral-medium-3|mistral-small-2/i, 262144],
  [/codestral/i, 256000],
  [/mistral|ministral/i, 131072],
  [/grok-4/i, 500000],
  [/grok/i, 131072],
  [/glm-5/i, 1048576],
  [/glm-4/i, 131072],
  [/minimax-m3/i, 1048576],
  [/minimax/i, 196608],
  [/ernie|hunyuan|spark|yi-|step-|baichuan|doubao|seed/i, 32768],
];

const KNOWN_FIELDS = [
  'context_window',
  'contextWindow',
  'context_length',
  'contextLength',
  'max_context_length',
  'maxContextLength',
  'max_input_tokens',
  'maxInputTokens',
  'inputTokenLimit',
  'tokenLimit',
  'max_model_len',
];

export const MIN_WINDOW = 2048;

function toWindow(v) {
  const n = Number(v);
  if (!Number.isFinite(n) || n < MIN_WINDOW) return 0;
  return Math.floor(n);
}

export function windowFromModelMeta(meta) {
  if (!meta || typeof meta !== 'object') return 0;
  for (const f of KNOWN_FIELDS) {
    const w = toWindow(meta[f]);
    if (w) return w;
  }
  if (meta.limits && typeof meta.limits === 'object') {
    for (const f of KNOWN_FIELDS) {
      const w = toWindow(meta.limits[f]);
      if (w) return w;
    }
    const ctx = toWindow(meta.limits.context);
    if (ctx) return ctx;
  }
  if (meta.top_provider && typeof meta.top_provider === 'object') {
    const w = toWindow(meta.top_provider.context_length);
    if (w) return w;
  }
  return 0;
}

export function windowByModelName(model) {
  const s = String(model || '');
  if (!s) return 0;
  for (const [re, w] of WINDOW_BY_MODEL) {
    if (re.test(s)) return w;
  }
  return 0;
}

export function resolveContextWindow(...sources) {
  for (const src of sources) {
    if (!src) continue;
    if (typeof src === 'number') {
      const w = toWindow(src);
      if (w) return w;
      continue;
    }
    if (typeof src === 'string') {
      const w = windowByModelName(src);
      if (w) return w;
      continue;
    }
    if (typeof src === 'object') {
      const w = windowFromModelMeta(src) || windowByModelName(src.model || src.id || src.name);
      if (w) return w;
    }
  }
  return DEFAULT_CONTEXT_WINDOW;
}

export function contextWindowOf(body) {
  if (!body || typeof body !== 'object') return DEFAULT_CONTEXT_WINDOW;
  const providers = Array.isArray(body.providers) ? body.providers : [];
  const provider = providers.find((p) => p && p.enabled !== 0) || providers[0] || {};
  return resolveContextWindow(
    body.contextWindow,
    body.modelMeta,
    provider.modelMeta,
    provider.contextWindow,
    provider.model,
    body.model
  );
}

export { DEFAULT_CONTEXT_WINDOW };

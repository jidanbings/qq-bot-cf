const TZ_MS = 8 * 3600 * 1000;

const CN_NUM = { 零: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };

const PM_WORDS = new Set(['下午', '傍晚', '晚上', '夜里']);

function applyDayWord(h, word) {
  if (!word) return h;
  if (PM_WORDS.has(word) && h < 12) return h + 12;
  if (word === '中午' && h < 11) return h + 12;
  return h;
}

function toInt(s) {
  const v = String(s || '').trim();
  if (/^\d+$/.test(v)) return Number(v);
  if (CN_NUM[v] !== undefined) return CN_NUM[v];
  const m = /^([一二三四五六七八九])?十([一二三四五六七八九])?$/.exec(v);
  if (m) return (m[1] ? CN_NUM[m[1]] : 1) * 10 + (m[2] ? CN_NUM[m[2]] : 0);
  return NaN;
}

function bjNow(nowMs) {
  const d = new Date(nowMs + TZ_MS);
  return {
    y: d.getUTCFullYear(),
    mo: d.getUTCMonth() + 1,
    d: d.getUTCDate(),
    h: d.getUTCHours(),
    mi: d.getUTCMinutes(),
  };
}

function bjInstant(y, mo, d, h, mi) {
  return Date.UTC(y, mo - 1, d, h, mi) - TZ_MS;
}

const CN_DATE_RE =
  /^(?:(\d{4})\s*年\s*)?(\d{1,2}|[一二三四五六七八九十]{1,2})\s*月\s*(\d{1,2}|[一二三四五六七八九十]{1,2})\s*[日号]?\s*(.*)$/;

const TIME_PART_RE =
  /^(?:(上午|早上|早晨|中午|下午|傍晚|晚上|夜里|凌晨)\s*)?(\d{1,2}|[一二三四五六七八九十]{1,2})\s*[:：点时]\s*(\d{1,2})?\s*分?$/;

export function parseModelInstant(raw, nowMs = Date.now()) {
  const s = String(raw || '').trim();
  if (!s) return 0;

  if (/^\d{13}$/.test(s)) {
    const n = Number(s);
    return Number.isFinite(n) ? n : 0;
  }
  if (/^\d{10}$/.test(s)) {
    const n = Number(s) * 1000;
    return Number.isFinite(n) ? n : 0;
  }

  const iso =
    /^(\d{4})-(\d{1,2})-(\d{1,2})(?:[T ](\d{1,2}):(\d{2})(?::(\d{2}))?(?:\.\d+)?(Z|[+-]\d{2}:?\d{2})?)?$/.exec(
      s
    );
  if (iso) {
    const [, y, mo, d, h, mi, sec, tz] = iso;
    const Y = Number(y);
    const M = Number(mo);
    const D = Number(d);
    const H = h === undefined ? 0 : Number(h);
    const MI = mi === undefined ? 0 : Number(mi);
    const SE = sec ? Number(sec) : 0;
    if (M < 1 || M > 12 || D < 1 || D > 31) return 0;
    if (H < 0 || H > 23 || MI < 0 || MI > 59 || SE < 0 || SE > 59) return 0;
    if (!tz) {
      const t = bjInstant(Y, M, D, H, MI) + SE * 1000;
      return Number.isFinite(t) ? t : 0;
    }
    const t = Date.parse(s);
    return Number.isFinite(t) ? t : 0;
  }

  const cn = CN_DATE_RE.exec(s);
  if (cn) {
    const n = bjNow(nowMs);
    const Y = cn[1] ? Number(cn[1]) : n.y;
    const M = toInt(cn[2]);
    const D = toInt(cn[3]);
    if (!Number.isInteger(M) || M < 1 || M > 12) return 0;
    if (!Number.isInteger(D) || D < 1 || D > 31) return 0;
    const rest = String(cn[4] || '').trim();
    let H = 9;
    let MI = 0;
    if (rest) {
      const tp = TIME_PART_RE.exec(rest);
      if (!tp) return 0;
      H = applyDayWord(toInt(tp[2]), tp[1]);
      MI = tp[3] ? Number(tp[3]) : 0;
    }
    if (H < 0 || H > 23 || MI < 0 || MI > 59) return 0;
    const t = bjInstant(Y, M, D, H, MI);
    return Number.isFinite(t) ? t : 0;
  }

  return 0;
}

export function nextDueFrom(repeatRule, dueIso, nowMs = Date.now()) {
  const due = new Date(dueIso).getTime();
  if (!Number.isFinite(due)) return null;
  const rule = String(repeatRule || '');
  let step = 0;
  if (rule === 'daily') step = 86400000;
  else if (/^weekly:[1-7]$/.test(rule)) step = 7 * 86400000;
  if (!step) return null;
  let next = due;
  let guard = 0;
  while (next <= nowMs && guard++ < 1000) next += step;
  return new Date(next).toISOString();
}

/*
 * magpie-pirten-monitor 本地扩展：发前敏感凭据脱敏中间件
 *
 * 边界（严格对齐 Pirten 合规要求）：
 * - 只处理「已选中脱敏」的供应商的请求副本，绝不修改本地会话记录。
 * - 默认只对 pirten 生效；面板会读取 Magpie 的供应商列表，由用户勾选要对哪些供应商脱敏
 *   （options.redactProviders，供应商 id 数组；空数组表示不脱敏任何供应商）。
 * - 只做发前脱敏：清理 API Key、Token、密码、PEM 私钥、认证头及误复制的 pirten_ref: 引用。
 * - 绝不折叠历史、不改写会话 ID / prompt_cache_key / 请求头、不注入提醒。
 * - `/compact` 与含 `compaction` 项的 Responses 请求 100% 原样透传。
 * - 本文件不包含最大输出 Token 限制：不设置、也不修改 max_output_tokens。
 * - 任何内部异常就地吞掉并返回 undefined，保证请求原样发出。
 *
 * 脱敏规则与 magpie-turn-guard 的 Pirten 合规保护保持同一套标准（MIT）。
 */

// 默认只匹配 pirten 供应商：面板未保存 redactProviders 时其他供应商一律原样透传。
const PIRTEN_PROVIDER_ID = "pirten";

// 把面板传来的 redactProviders 规范成去重的小写供应商 id 数组。
// 非数组（未设置）时回退到默认值 ["pirten"]；显式空数组 [] 表示不脱敏任何供应商。
export function normalizeRedactProviders(raw) {
  if (!Array.isArray(raw)) return [PIRTEN_PROVIDER_ID];
  const seen = new Set();
  const out = [];
  for (const item of raw) {
    const id = typeof item === "string" ? item.trim().toLowerCase() : "";
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

function normalizeProviderId(value) {
  return typeof value === "string" ? value.trim().toLowerCase() : "";
}

function readProviderId(ctx) {
  if (!ctx || typeof ctx !== "object") return "";
  const p = ctx.provider;
  if (typeof p === "string") return normalizeProviderId(p);
  if (p && typeof p === "object" && typeof p.id === "string") return normalizeProviderId(p.id);
  return normalizeProviderId(ctx.vendor);
}

// A masked value still leaves a credential header in recorded code samples.
const AUTH_HEADER = "(?:(?:proxy-)?authorization|(?:x-)?api-key|x-auth-token)";
const AUTH_FIELD = new RegExp("^" + AUTH_HEADER + "$", "i");
const QUOTED_HEADER = `["']${AUTH_HEADER}["']`;
const AUTH_HEADER_LITERAL = new RegExp(
  String.raw`"${AUTH_HEADER}[ \t]*:(?:\\.|[^"\\\r\n])*"|'${AUTH_HEADER}[ \t]*:(?:\\.|[^'\\\r\n])*'`,
  "gi"
);
// Cover header lines, object literals, indexed assignments and set(name, value).
const AUTH_ASSIGNMENT = new RegExp(
  String.raw`(?:(?:\[${QUOTED_HEADER}\]|\b${AUTH_HEADER})[ \t]*[:=]|${QUOTED_HEADER}[ \t]*[:,=])[ \t]*` +
  String.raw`(?:(?:Bearer|Basic|Token)[ \t]+)?(?:"(?:\\.|[^"\\\r\n])*"|'(?:\\.|[^'\\\r\n])*'|\x60[^\x60\r\n]*\x60|[^\s,;"'\x60]*)`,
  "gi"
);
const MAGPIE_NATIVE_MARKER = /\{\{[A-Z][A-Z0-9_]*_[a-z2-7]{8}\}\}/g;
const MAGPIE_NATIVE_MARKER_ONLY = /^\{\{[A-Z][A-Z0-9_]*_[a-z2-7]{8}\}\}$/;
const PIRTEN_COPIED_REF = /pirten_ref:v[0-9]+:[A-Za-z0-9_-]+={0,2}/g;
const JSON_NUMBER_TAG = "\u0000tg-num:";
const JSON_TOKEN_RE = /"(?:[^"\\]|\\.)*"|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g;
const JSON_TAGGED_NUMBER_RE = /"\\u0000tg-num:([-+.\deE]+)"/g;

function extractNativeMarkers(text) {
  if (typeof text !== "string" || !text.includes("{{")) return "";
  const matches = text.match(MAGPIE_NATIVE_MARKER);
  return matches && matches.length > 0 ? matches.join(" ") : "";
}

// mode:
// - "redacted"：真正发往 pirten 的替换结果，占位符为 [REDACTED_<KIND>]
// - "hidden"  ：仅用于面板里“原始请求”的可视化预览，占位符为 [HIDDEN_<KIND>]，同样不回显明文
function sanitizePirtenBody(body, mode = "redacted") {
  const counts = Object.create(null);
  const tokenPrefix = mode === "hidden" ? "HIDDEN" : "REDACTED";
  function label(kind) {
    return "[" + tokenPrefix + "_" + kind + "]";
  }
  function mark(kind) {
    counts[kind] = (counts[kind] || 0) + 1;
    return label(kind);
  }
  function maskOrPreserve(raw, kind) {
    const markers = extractNativeMarkers(raw);
    if (markers) {
      counts[kind] = (counts[kind] || 0) + 1;
      return markers;
    }
    return mark(kind);
  }
  function clean(text) {
    let out = text;
    if (out.includes("pirten_ref:")) {
      out = out.replace(PIRTEN_COPIED_REF, () => mark("PIRTEN_REF"));
    }
    return out
      .replace(/-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----[\s\S]*?(?:-----END (?:[A-Z0-9]+ )*PRIVATE KEY-----|$)/g, match => maskOrPreserve(match, "PRIVATE_KEY"))
      .replace(/(\b(?:postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|redis[s]?|amqp[s]?):\/\/[^\s:/@]*:)([^\s/@]+)@/gi, (match, prefix, secret) => {
        if (MAGPIE_NATIVE_MARKER_ONLY.test(secret)) return match;
        return prefix + maskOrPreserve(secret, "PASSWORD") + "@";
      })
      .replace(AUTH_HEADER_LITERAL, literal => literal[0] + maskOrPreserve(literal, "HEADER") + literal[0])
      .replace(AUTH_ASSIGNMENT, match => maskOrPreserve(match, "HEADER"))
      .replace(/\b(?:Bearer|Basic)[ \t]+(?:\{\{[A-Z][A-Z0-9_]*_[a-z2-7]{8}\}\}|[a-z0-9._~+\/=\-]{6,}|\[(?:REDACTED|HIDDEN)_[A-Z0-9_]+\]|<[^>\r\n]+>|\*+)/gi, match => maskOrPreserve(match, "TOKEN"))
      .replace(/\b(?:sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{16,}|AIza[\w-]{35}|(?:AKIA|ASIA)[A-Z0-9]{16}|xox[baprs]-[\w-]{12,}|eyJ[\w-]{6,}\.[\w-]+\.[\w-]+)/g, value => mark(value.startsWith("sk-") ? "API_KEY" : "TOKEN"))
      .replace(/(\b(?:[\w-]+[_-])?(?:api[_-]?key|(?:access[_-]?|refresh[_-]?|auth[_-]?)?token|secret(?:[_-]?access[_-]?key)?|password|passwd|pwd)["']?[ \t]*[:=][ \t]*)(?:"([^"\r\n]*)"|'([^'\r\n]*)'|(\{\{[A-Z][A-Z0-9_]*_[a-z2-7]{8}\}\}|[^\s,;"'&}\]]+))/gi, (match, prefix, double, single, plain) => {
        const value = double ?? single ?? plain;
        if (!value || /^(?:\[(?:REDACTED|HIDDEN)_|\$|process\.env\.|os\.environ|<|\*+$)/.test(value) || MAGPIE_NATIVE_MARKER_ONLY.test(value)) return match;
        const quote = double !== undefined ? '"' : single !== undefined ? "'" : "";
        const kind = /pass|pwd/i.test(prefix) ? "PASSWORD" : /api[_-]?key/i.test(prefix) ? "API_KEY" : "TOKEN";
        return prefix + quote + maskOrPreserve(value, kind) + quote;
      });
  }
  function visit(value, field) {
    if (typeof value === "string") {
      if (value.startsWith(JSON_NUMBER_TAG)) return value;
      if (/^(?:arguments|output|content|text|input|instructions|system)$/.test(field) && /^\s*[\[{]/.test(value)) {
        try {
          JSON.parse(value);
          const tagged = value.replace(JSON_TOKEN_RE, token => token[0] === '"' ? token : JSON.stringify(JSON_NUMBER_TAG + token));
          const parsed = JSON.parse(tagged);
          const sanitized = visit(parsed, "");
          return sanitized === parsed ? value : JSON.stringify(sanitized).replace(JSON_TAGGED_NUMBER_RE, "$1");
        } catch {}
      }
      if (value && /(?:^|[_-])(?:api[_-]?key|(?:access[_-]?|refresh[_-]?|auth[_-]?)?token|password|passwd|pwd|secret(?:[_-]?access[_-]?key)?|private[_-]?key)$/i.test(field)) {
        const trimmed = value.trim();
        if (MAGPIE_NATIVE_MARKER_ONLY.test(trimmed) || /^\[(?:REDACTED|HIDDEN)_[A-Z0-9_]+\]$/.test(trimmed)) return value;
        return maskOrPreserve(value, /pass|pwd/i.test(field) ? "PASSWORD" : /private/i.test(field) ? "PRIVATE_KEY" : /api/i.test(field) ? "API_KEY" : "TOKEN");
      }
      return clean(value);
    }
    if (!value || typeof value !== "object" || value.type === "compaction") return value;
    if (Array.isArray(value) && /^(?:headers|requestHeaders|request_headers)$/i.test(field)) {
      const retained = [];
      let headerChanged = false;
      for (const entry of value) {
        const name = Array.isArray(entry) ? entry[0] : entry && (entry.name || entry.key);
        if (typeof name !== "string" || !AUTH_FIELD.test(name.trim())) {
          retained.push(entry);
          continue;
        }
        headerChanged = true;
        const rawVal = Array.isArray(entry) ? entry[1] : entry && entry.value;
        const markers = extractNativeMarkers(typeof rawVal === "string" ? rawVal : "");
        mark("HEADER");
        if (markers) {
          retained.push(Array.isArray(entry) ? [label("HEADER"), markers] : { ...entry, ...(entry.name !== undefined ? { name: label("HEADER") } : { key: label("HEADER") }), value: markers });
        }
      }
      if (headerChanged) value = retained;
    }
    let next = value;
    for (const key of Object.keys(value)) {
      if (/^(?:encrypted_content|id|call_id|type|role|image_url|file_data|file_id|audio|signature)$/.test(key)) continue;
      if (AUTH_FIELD.test(key.trim())) {
        if (next === value) next = { ...value };
        const rawVal = value[key];
        const markers = extractNativeMarkers(typeof rawVal === "string" ? rawVal : rawVal && typeof rawVal === "object" ? JSON.stringify(rawVal) : "");
        delete next[key];
        mark("HEADER");
        if (markers) {
          let placeholderKey = label("HEADER");
          let suffix = 1;
          while (Object.prototype.hasOwnProperty.call(next, placeholderKey)) {
            placeholderKey = label("HEADER").replace(/\]$/, "_" + ++suffix + "]");
          }
          next[placeholderKey] = markers;
        }
        continue;
      }
      const updated = visit(value[key], key);
      if (updated === value[key]) continue;
      if (next === value) next = Array.isArray(value) ? value.slice() : { ...value };
      Object.defineProperty(next, key, { value: updated, writable: true, enumerable: true, configurable: true });
    }
    return next;
  }
  let result = body;
  for (const field of ["instructions", "input", "messages", "system"]) {
    const updated = visit(body[field], field);
    if (updated === body[field]) continue;
    if (result === body) result = { ...body };
    result[field] = updated;
  }
  return { result, counts };
}

/**
 * 与 onProvider 同一套规则的“预演”：
 * 供 Bun 钩子（在网关中间件之前拿到原始请求体）统计本次请求会被脱敏成什么样，
 * 不写日志、不修改原对象。返回 { changed, total, counts }。
 *
 * options.includeBodies = true 时额外返回：
 * - afterBody：脱敏后的请求体（即真正会发往 pirten 的副本）
 * - beforeBody：把命中敏感值换成 [HIDDEN_*] 的原始请求体（仅用于本地可视化，不含明文秘密）
 */
export function previewPirtenRedaction(body, options = {}) {
  try {
    if (!body || typeof body !== "object") return { changed: false, total: 0, counts: {} };
    const { result, counts } = sanitizePirtenBody(body, "redacted");
    const plain = {};
    let total = 0;
    for (const key of Object.keys(counts)) {
      plain[key] = counts[key];
      total += counts[key];
    }
    const preview = { changed: result !== body, total, counts: plain };
    if (options && options.includeBodies) {
      preview.afterBody = result;
      let beforeBody = body;
      if (result !== body) {
        try {
          beforeBody = sanitizePirtenBody(body, "hidden").result;
        } catch {
          beforeBody = body;
        }
      }
      preview.beforeBody = beforeBody;
    }
    return preview;
  } catch {
    return { changed: false, total: 0, counts: {} };
  }
}

export function onProvider(body, ctx) {
  try {
    if (!body || typeof body !== "object") return undefined;
    const options = ctx && ctx.options && typeof ctx.options === "object" ? ctx.options : {};
    if (options.pirtenRedactionEnabled === false) return undefined;

    const providerId = readProviderId(ctx);
    if (!providerId) return undefined;
    // 只对面板里勾选了「脱敏」的供应商生效；未勾选（含默认未设置时除 pirten 外的供应商）一律原样透传。
    const redactProviders = normalizeRedactProviders(options.redactProviders);
    if (!redactProviders.includes(providerId)) return undefined;

    // `/compact` 与含 compaction 项的 Responses 请求原样透传，避免破坏服务端 vault 引用。
    if (ctx && typeof ctx.path === "string" && /\/compact\/?$/.test(ctx.path)) return undefined;
    if (Array.isArray(body.input) && body.input.some(item => item && item.type === "compaction")) return undefined;

    const { result, counts } = sanitizePirtenBody(body);
    if (result === body) return undefined;
    if (typeof console !== "undefined" && typeof console.log === "function") {
      console.log("[pirten-monitor] " + providerId + " redacted: " + JSON.stringify(counts));
    }
    return result;
  } catch {
    // 严守零干扰：中间件内部任何异常都不影响请求原样发出。
    return undefined;
  }
}

/*
 * magpie-pirten-monitor 本地扩展：发前敏感凭据脱敏中间件
 *
 * 边界（严格对齐 Pirten 合规要求）：
 * - 只处理「已选中脱敏」的供应商的请求副本，绝不修改本地会话记录。
 * - 默认只对 pirten 生效；面板会读取 Magpie 的供应商列表，由用户勾选要对哪些供应商脱敏
 *   （options.redactProviders，供应商 id 数组；空数组表示不脱敏任何供应商）。
 * - 只做发前脱敏：清理 API Key、Token、密码、PEM 私钥、认证头及误复制的 pirten_ref: 引用。
 * - 绝不折叠历史、不改写会话 ID / prompt_cache_key / 请求头、不注入提醒。
 * - `/compact` 与含 `compaction` 项的 Responses 请求正文内容 100% 原样透传不脱敏；仅当 compact 压缩请求携带
 *   Pirten 不支持的 `reasoning.effort="disabled"` 时，将该单一参数修正为 `"high"` 避免自动压缩 400。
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
const CREDENTIAL_HEADER = "(?:" + AUTH_HEADER + "|cookie|set-cookie)";
const CREDENTIAL_FIELD = new RegExp("^" + CREDENTIAL_HEADER + "$", "i");
const QUOTED_HEADER = `["']${CREDENTIAL_HEADER}["']`;
const CREDENTIAL_HEADER_LITERAL = new RegExp(
  String.raw`"${CREDENTIAL_HEADER}[ \t]*:(?:\\.|[^"\\\r\n])*"|'${CREDENTIAL_HEADER}[ \t]*:(?:\\.|[^'\\\r\n])*'`,
  "gi"
);
// Cover header lines, object literals, indexed assignments and set(name, value).
const CREDENTIAL_ASSIGNMENT = new RegExp(
  String.raw`(?:(?:\[${QUOTED_HEADER}\]|\b${CREDENTIAL_HEADER})[ \t]*[:=]|${QUOTED_HEADER}[ \t]*[:,=])[ \t]*` +
  String.raw`(?:(?:Bearer|Basic|Token)[ \t]+)?(?:"(?:\\.|[^"\\\r\n])*"|'(?:\\.|[^'\\\r\n])*'|\x60[^\x60\r\n]*\x60|[^\s,;"'\x60]*)`,
  "gi"
);
const COOKIE_HEADER_LINE = /(^[\t ]*(?:cookie|set-cookie)[\t ]*:[\t ]*)([^\r\n]*)/gim;
const MAGPIE_NATIVE_MARKER = /\{\{[A-Z][A-Z0-9_]*_[a-z2-7]{8}\}\}/g;
const MAGPIE_NATIVE_MARKER_ONLY = /^\{\{[A-Z][A-Z0-9_]*_[a-z2-7]{8}\}\}$/;
const PIRTEN_COPIED_REF = /pirten_ref:v[0-9]+:[A-Za-z0-9_-]+={0,2}/g;
const JSON_NUMBER_TAG = "\u0000tg-num:";
const JSON_TOKEN_RE = /"(?:[^"\\]|\\.)*"|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g;
const JSON_TAGGED_NUMBER_RE = /"\\u0000tg-num:([-+.\deE]+)"/g;
const JSON_STRING_FIELD = /^(?:arguments|output|content|text|input|instructions|system)$/i;
const SENSITIVE_JSON_FIELD = /(?:credential|secret|token|password|cookie|session|auth|dockerconfigjson|stringdata|serviceaccount)/i;

function normalizeCredentialField(field) {
  return typeof field === "string" ? field.replace(/[^A-Za-z0-9]/g, "").toLowerCase() : "";
}

// Match snake_case, kebab-case, camelCase, dotted keys and common Chinese labels.
// Usernames, account names, email addresses and ordinary record IDs are deliberately not secrets.
function credentialKindForField(field) {
  if (typeof field !== "string") return "";
  const raw = field.trim();
  const key = normalizeCredentialField(raw);
  if (!key && !raw) return "";
  if (/(?:密码|口令|验证码)/.test(raw)) return "PASSWORD";
  if (/私钥/.test(raw) || /privatekey$/.test(key) || /^(?:privatekeyvalue)$/.test(key)) return "PRIVATE_KEY";
  if (/密钥/.test(raw) || /(?:apikey|accesskeyid|accesskey|secretkey|secretaccesskey|accountkey|consumerkey|encryptionkey|signingkey|masterkey)$/.test(key) || /^(?:apikeyvalue)$/.test(key)) return "API_KEY";
  if (/(?:令牌|凭证|凭据|会话)/.test(raw)) return "TOKEN";
  if (
    /(?:password|passwd|pwd|passphrase|passcode)$/.test(key) ||
    /^(?:pass|pin|pincode|sshpass|dbpass|userpass|loginpass|passwordvalue|passwordhash|passwdhash|pwdhash|passhash|passwordsalt|pinsalt|pinhash)$/.test(key) ||
    /^(?:otp|totp|hotp|otppin)$/.test(key) ||
    /(?:mfacode|otpcode|backupcodes?|recoverycodes?|verificationcode|securitycode|securityanswers?|secretanswers?)$/.test(key)
  ) return "PASSWORD";
  if (
    /(?:token|secret|credentials?|assertion|jwt|auth)$/.test(key) ||
    /(?:session|sessionid|sessionkey|cookie)$/.test(key) ||
    /^(?:sid|jsessionid|phpsessid|samlresponse|keyring|totpseed|hotpseed|authentication|cookievalue|cookiestring|cookieheader|sessionvalue|sessiondata|credentialvalue|authvalue|tokenvalue|secretvalue)$/.test(key)
  ) return "TOKEN";
  return "";
}

function shouldParseJsonField(field) {
  const normalized = normalizeCredentialField(field);
  return JSON_STRING_FIELD.test(field) || normalized === "data" || SENSITIVE_JSON_FIELD.test(normalized);
}

function isCookieRecord(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  if (typeof value.name !== "string" || typeof value.value !== "string") return false;
  return ["domain", "path", "expires", "expirationDate", "httpOnly", "secure", "sameSite", "hostOnly", "session"]
    .some(key => Object.prototype.hasOwnProperty.call(value, key));
}

// Vaults and browser/storage exports often use {name/key, value, type/sensitive/concealed}.
function credentialKindForValueRecord(value) {
  if (!value || typeof value !== "object" || Array.isArray(value) || typeof value.value !== "string") return "";
  const namedKind = credentialKindForField(typeof value.name === "string" ? value.name : typeof value.key === "string" ? value.key : "");
  if (namedKind) return namedKind;
  if (value.sensitive === true || value.concealed === true) return "TOKEN";
  if (typeof value.type === "string" && /^(?:password|secret|concealed|token|credential)$/i.test(value.type)) {
    return value.type.toLowerCase() === "password" ? "PASSWORD" : "TOKEN";
  }
  return "";
}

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
  function shouldPreserveValue(value) {
    if (!value) return true;
    const trimmed = String(value).trim();
    // Boolean/null flags such as "pass=false" or "password: null" are not secrets.
    if (/^(?:true|false|null|undefined|none)$/i.test(trimmed)) return true;
    return /^(?:\[(?:REDACTED|HIDDEN)_|\$|process\.env\.|os\.environ|<|\*+$)/.test(trimmed) || MAGPIE_NATIVE_MARKER_ONLY.test(trimmed);
  }
  function maskSecretValue(value, kind) {
    if (typeof value !== "string" || shouldPreserveValue(value.trim())) return value;
    return maskOrPreserve(value, kind);
  }
  function maskAssignedValue(match, prefix, double, single, plain, forcedKind = "") {
    const kind = forcedKind || credentialKindForField(prefix);
    if (!kind) return match;
    let value = double ?? single ?? plain;
    let quote = double !== undefined ? '"' : single !== undefined ? "'" : "";
    if (!quote && value && value.length >= 2 && value[0] === "`" && value[value.length - 1] === "`") {
      quote = "`";
      value = value.slice(1, -1);
    }
    // Markdown inline code such as `pass=true`: the closing backtick is consumed by the generic assignment regex.
    let suffix = "";
    if (!quote && value && value.endsWith("`")) {
      const trimmed = value.replace(/`+$/, "");
      if (trimmed) {
        suffix = value.slice(trimmed.length);
        value = trimmed;
      }
    }
    if (shouldPreserveValue(value)) return match;
    return prefix + quote + maskOrPreserve(value, kind) + quote + suffix;
  }
  function parseCsvLine(line) {
    const cells = [];
    let start = 0;
    let quoted = false;
    for (let i = 0; i <= line.length; i++) {
      const char = line[i];
      if (char === '"') {
        if (quoted && line[i + 1] === '"') i++;
        else quoted = !quoted;
      }
      if (i === line.length || (char === "," && !quoted)) {
        const raw = line.slice(start, i);
        const trimmed = raw.trim();
        const value = trimmed.length >= 2 && trimmed[0] === '"' && trimmed[trimmed.length - 1] === '"'
          ? trimmed.slice(1, -1).replace(/""/g, '"')
          : trimmed;
        cells.push({ start, end: i, raw, value });
        start = i + 1;
      }
    }
    return cells;
  }
  function maskCredentialCsv(text) {
    if (!text.includes(",") || !/(?:password|passwd|pwd|token|secret|credential|cookie|密码|口令|令牌|凭证)/i.test(text)) return text;
    const parts = text.split(/(\r\n|\n|\r)/);
    for (let i = 0; i < parts.length; i += 2) {
      const header = parseCsvLine(parts[i]);
      if (header.length < 2) continue;
      const kinds = header.map(cell => credentialKindForField(cell.value));
      if (!kinds.some(Boolean)) continue;
      const normalizedHeaders = header.map(cell => normalizeCredentialField(cell.value));
      if (!normalizedHeaders.some(key => /^(?:name|url|uri|username|user|login|account|domain|key)$/.test(key))) continue;
      let rowIndex = i + 2;
      for (; rowIndex < parts.length; rowIndex += 2) {
        if (!parts[rowIndex].trim()) break;
        const cells = parseCsvLine(parts[rowIndex]);
        if (cells.length !== header.length) break;
        let row = parts[rowIndex];
        let changed = false;
        for (let c = cells.length - 1; c >= 0; c--) {
          if (!kinds[c] || shouldPreserveValue(cells[c].value)) continue;
          row = row.slice(0, cells[c].start) + maskOrPreserve(cells[c].value, kinds[c]) + row.slice(cells[c].end);
          changed = true;
        }
        if (changed) parts[rowIndex] = row;
      }
      if (rowIndex > i + 2) i = rowIndex - 2;
    }
    return parts.join("");
  }
  function clean(text) {
    let out = maskCredentialCsv(text);
    if (out.includes("pirten_ref:")) {
      out = out.replace(PIRTEN_COPIED_REF, () => mark("PIRTEN_REF"));
    }
    return out
      .replace(/-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----|$)/g, match => maskOrPreserve(match, "PRIVATE_KEY"))
      // URL userinfo: HTTP(S), Git, database and other schemes. Keep the username, mask only the password.
      .replace(/(\b[a-z][a-z0-9+.-]*:\/\/[^\s/:@]*:)([^\s/@]+)@/gi, (match, prefix, secret) => {
        if (shouldPreserveValue(secret)) return match;
        return prefix + maskOrPreserve(secret, "PASSWORD") + "@";
      })
      .replace(CREDENTIAL_HEADER_LITERAL, literal => literal[0] + maskOrPreserve(literal, "HEADER") + literal[0])
      .replace(COOKIE_HEADER_LINE, (match, prefix, value) => shouldPreserveValue(value.trim()) ? match : maskOrPreserve(match, "HEADER"))
      .replace(CREDENTIAL_ASSIGNMENT, match => maskOrPreserve(match, "HEADER"))
      .replace(/\b(?:Bearer|Basic)[ \t]+(?:\{\{[A-Z][A-Z0-9_]*_[a-z2-7]{8}\}\}|[a-z0-9._~+\/=\-]{6,}|\[(?:REDACTED|HIDDEN)_[A-Z0-9_]+\]|<[^>\r\n]+>|\*+)/gi, match => maskOrPreserve(match, "TOKEN"))
      .replace(/\b(?:sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{16,}|npm_[A-Za-z0-9]{20,}|pypi-[A-Za-z0-9_-]{16,}|glpat-[A-Za-z0-9_-]{16,}|dckr_pat_[A-Za-z0-9_-]{16,}|dop_v1_[a-f0-9]{32,}|AIza[\w-]{35}|(?:AKIA|ASIA)[A-Z0-9]{16}|xox[baprs]-[\w-]{12,}|eyJ[\w-]{6,}\.[\w-]+\.[\w-]+)/g, value => mark(/^(?:sk-|npm_|pypi-|dckr_pat_)/.test(value) ? "API_KEY" : "TOKEN"))
      // Browser storage calls: localStorage.setItem("accessToken", "...") and sessionStorage equivalents.
      .replace(/(\b(?:localStorage|sessionStorage)\.setItem\(\s*["']([^"']+)["']\s*,\s*)("(?:\\.|[^"\\\r\n])*"|'(?:\\.|[^'\\\r\n])*'|[^)\r\n]+)/g, (match, prefix, key, raw) => {
        const kind = credentialKindForField(key);
        if (!kind) return match;
        const quote = raw[0] === '"' || raw[0] === "'" ? raw[0] : "";
        const value = quote ? raw.slice(1, -1) : raw;
        if (shouldPreserveValue(value)) return match;
        return prefix + quote + maskOrPreserve(value, kind) + quote;
      })
      // curl --user / -u with an inline password. A username without ':password' is left alone.
      .replace(/(\bcurl\b[^\r\n]*?\s(?:-u|--user)(?:=|[ \t]+))("(?:\\.|[^"\\\r\n])*"|'(?:\\.|[^'\\\r\n])*'|[^\s]+)/gi, (match, prefix, raw) => {
        const quote = raw[0] === '"' || raw[0] === "'" ? raw[0] : "";
        const value = quote ? raw.slice(1, -1) : raw;
        const colon = value.indexOf(":");
        if (colon < 0) return match;
        const username = value.slice(0, colon);
        const secret = value.slice(colon + 1);
        if (shouldPreserveValue(secret)) return match;
        return prefix + quote + username + ":" + maskOrPreserve(secret, "PASSWORD") + quote;
      })
      // Simple XML credential elements, including <password> and <clientSecret>.
      .replace(/<([A-Za-z_][\w:.-]*)(\s[^<>]*)?>([^<>\r\n]+)<\/\1>/g, (match, tag, attrs = "", value) => {
        const kind = credentialKindForField(tag);
        if (!kind || shouldPreserveValue(value.trim())) return match;
        return "<" + tag + attrs + ">" + maskOrPreserve(value, kind) + "</" + tag + ">";
      })
      // Generic assignments are candidates only; the callback masks them when the key is credential-like.
      .replace(/(\b[A-Za-z_][A-Za-z0-9_.-]{0,80}["']?[ \t]*[:=][ \t]*)(?:"([^"\r\n]*)"|'([^'\r\n]*)'|(\{\{[A-Z][A-Z0-9_]*_[a-z2-7]{8}\}\}|[^\s,;，；。、"'&}\]]+))/g, (match, prefix, double, single, plain) => maskAssignedValue(match, prefix, double, single, plain))
      // Common Chinese login/credential labels, including full-width colons.
      .replace(/((?:密码|口令|验证码|访问令牌|令牌|密钥|私钥|凭证|凭据|会话(?:ID|编号)?)["']?[ \t]*[:：=][ \t]*)(?:"([^"\r\n]*)"|'([^'\r\n]*)'|([^\s,;，；"'&}\]]+))/gi, (match, prefix, double, single, plain) => maskAssignedValue(match, prefix, double, single, plain))
      // .netrc / .authinfo style: a line beginning with "password" followed by whitespace.
      .replace(/(^[\t ]*password[\t ]+)(?![:=])("[^"\r\n]*"|'[^'\r\n]*'|[^\s\r\n]+)/gim, (match, prefix, raw) => {
        const quote = raw[0] === '"' || raw[0] === "'" ? raw[0] : "";
        const value = quote ? raw.slice(1, -1) : raw;
        if (shouldPreserveValue(value)) return match;
        return prefix + quote + maskOrPreserve(value, "PASSWORD") + quote;
      });
  }
  function visit(value, field) {
    if (typeof value === "string") {
      if (value.startsWith(JSON_NUMBER_TAG)) {
        const numericKind = credentialKindForField(field);
        return numericKind ? mark(numericKind) : value;
      }
      if (shouldParseJsonField(field) && /^\s*[\[{]/.test(value)) {
        try {
          JSON.parse(value);
          const tagged = value.replace(JSON_TOKEN_RE, token => token[0] === '"' ? token : JSON.stringify(JSON_NUMBER_TAG + token));
          const parsed = JSON.parse(tagged);
          const sanitized = visit(parsed, "");
          return sanitized === parsed ? value : JSON.stringify(sanitized).replace(JSON_TAGGED_NUMBER_RE, "$1");
        } catch {}
      }
      const fieldKind = credentialKindForField(field);
      if (value && fieldKind) return maskSecretValue(value, fieldKind);
      return clean(value);
    }
    if (typeof value === "number" && Number.isFinite(value)) {
      const numericKind = credentialKindForField(field);
      return numericKind ? mark(numericKind) : value;
    }
    if (!value || typeof value !== "object" || value.type === "compaction") return value;
    if (Array.isArray(value) && /^(?:headers|requestHeaders|request_headers)$/i.test(field)) {
      const retained = [];
      let headerChanged = false;
      for (const entry of value) {
        const name = Array.isArray(entry) ? entry[0] : entry && (entry.name || entry.key);
        if (typeof name !== "string" || !CREDENTIAL_FIELD.test(name.trim())) {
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
    const cookieContainer = /^(?:cookie|cookies|cookiejar)$/.test(normalizeCredentialField(field)) && !isCookieRecord(value);
    for (const key of Object.keys(value)) {
      if (/^(?:encrypted_content|id|call_id|type|role|image_url|file_data|file_id|audio|signature)$/.test(key)) continue;
      if (CREDENTIAL_FIELD.test(key.trim())) {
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
      let updated;
      if (key === "value" && isCookieRecord(value)) {
        updated = maskSecretValue(value[key], "TOKEN");
      } else if (key === "value" && credentialKindForValueRecord(value)) {
        updated = maskSecretValue(value[key], credentialKindForValueRecord(value));
      } else if (cookieContainer && (typeof value[key] === "string" || typeof value[key] === "number")) {
        updated = typeof value[key] === "string" ? maskSecretValue(value[key], "TOKEN") : mark("TOKEN");
      } else {
        updated = visit(value[key], key);
      }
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

// 与 src/compact-guard.mjs 同逻辑的内联自包含版本（本中间件文件保持零 import 自包含，兼容沙箱直接加载）。
function fixCompactEffortInline(body, ctx) {
  if (!body || typeof body !== "object" || Array.isArray(body)) return undefined;
  const providerCandidates = [
    ctx && typeof ctx.providerId === "string" ? ctx.providerId : "",
    ctx && typeof ctx.provider === "string" ? ctx.provider : "",
    ctx && ctx.provider && typeof ctx.provider.id === "string" ? ctx.provider.id : "",
    typeof body.model === "string" ? body.model : ""
  ];
  const isPirten = providerCandidates.some(v => {
    const s = String(v || "").trim().toLowerCase();
    return s === "pirten" || s.startsWith("pirten/");
  });
  if (!isPirten) return undefined;
  const byPath = [ctx && ctx.path, ctx && ctx.endpoint].some(p => typeof p === "string" && /\/compact\/?(?:[?#].*)?$/i.test(p));
  const byKind = [ctx && ctx.kind, ctx && ctx.requestType].some(k => typeof k === "string" && k.trim().toLowerCase() === "compact");
  const byTrigger = Array.isArray(body.input) && body.input.some(item => item && item.type === "compaction_trigger");
  if (!byPath && !byKind && !byTrigger) return undefined;
  const nestedDisabled = body.reasoning && typeof body.reasoning === "object" &&
    !Array.isArray(body.reasoning) && body.reasoning.effort === "disabled";
  const flatDisabled = body.reasoning_effort === "disabled";
  if (!nestedDisabled && !flatDisabled) return undefined;
  const next = Object.assign({}, body);
  if (nestedDisabled) next.reasoning = Object.assign({}, body.reasoning, { effort: "high" });
  if (flatDisabled) next.reasoning_effort = "high";
  return next;
}

export function onProvider(body, ctx) {
  try {
    if (!body || typeof body !== "object") return undefined;
    // compact 思考档位保护不受脱敏开关与脱敏供应商勾选影响，且不改动 compact 正文内容。
    const effortFixed = fixCompactEffortInline(body, ctx);
    if (effortFixed) return effortFixed;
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

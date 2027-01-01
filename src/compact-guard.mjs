// Pirten 远程上下文压缩（compact）思考档位保护：
// Codex 客户端 compact 请求默认携带 reasoning.effort="disabled"；Magpie 对普通 turn 会将其映射为
// persistent，但对 compact（/responses/compact 转为 /responses + compaction_trigger）不映射，导致
// 上游 Pirten 报 400「本站不支持关闭思考（reasoning.effort=disabled），请将客户端思考强度设为 high / xhigh」。
// 本模块只做一件事：精准识别“正在发起的压缩请求”，把其中的 effort="disabled" 改为 "high"，
// 其余所有字段（input 文本、compaction/compaction_trigger item、tools 等）保持 100% 原样。
// 普通对话请求绝不修改 reasoning，避免破坏用户开启的 Persistent 持久思考模式。

function readProviderId(body, ctx) {
  const candidates = [
    typeof ctx?.providerId === "string" ? ctx.providerId : "",
    typeof ctx?.provider === "string" ? ctx.provider : "",
    typeof ctx?.provider?.id === "string" ? ctx.provider.id : "",
    typeof ctx?.vendor === "string" ? ctx.vendor : "",
    typeof ctx?.upstream === "string" ? ctx.upstream : ""
  ];
  for (const raw of candidates) {
    const v = String(raw || "").trim().toLowerCase();
    if (v) return v;
  }
  const model = String(body?.model || "").trim().toLowerCase();
  if (model.includes("/")) return model.split("/")[0];
  return "";
}

/** 判断是否为发往 Pirten 的请求（严格限定供应商，避免误伤其它供应商的参数约定）。 */
export function isPirtenRequest(body, ctx) {
  return readProviderId(body, ctx) === "pirten";
}

/**
 * 判断是否为“正在发起”的 compact 压缩请求（而不是 input 里含历史 compaction 块的普通对话请求）。
 * 命中条件（任一）：
 * 1) 请求路径为 /compact 结尾（例如客户端原始请求 /v1/responses/compact）；
 * 2) input 中含 { type: "compaction_trigger" }（Magpie 远程压缩专属触发项，普通对话绝不会携带；
 *    注意与压缩完成后的历史块 { type: "compaction" } 严格区分）；
 * 3) ctx.kind / ctx.requestType / ctx.request_type 明确为 "compact"。
 */
export function isCompactTriggerRequest(body, ctx) {
  const paths = [ctx?.path, ctx?.endpoint, ctx?.url];
  for (const p of paths) {
    if (typeof p === "string" && /\/compact\/?(?:[?#].*)?$/i.test(p)) return true;
  }
  const kinds = [ctx?.kind, ctx?.requestType, ctx?.request_type];
  for (const k of kinds) {
    if (typeof k === "string" && k.trim().toLowerCase() === "compact") return true;
  }
  if (Array.isArray(body?.input)) {
    for (const item of body.input) {
      if (item && typeof item === "object" && item.type === "compaction_trigger") return true;
    }
  }
  return false;
}

/**
 * 若发往 Pirten 的 compact 请求携带 reasoning.effort="disabled"，返回只改写 effort 为 "high" 的新对象；
 * 其它任何情况一律返回 undefined（表示不改写，调用方原样处理）。
 */
export function fixCompactReasoningEffort(body, ctx) {
  if (!body || typeof body !== "object" || Array.isArray(body)) return undefined;
  if (!isPirtenRequest(body, ctx)) return undefined;
  if (!isCompactTriggerRequest(body, ctx)) return undefined;

  const nestedDisabled = body.reasoning && typeof body.reasoning === "object" &&
    !Array.isArray(body.reasoning) && body.reasoning.effort === "disabled";
  const flatDisabled = body.reasoning_effort === "disabled";
  if (!nestedDisabled && !flatDisabled) return undefined;

  const next = { ...body };
  if (nestedDisabled) {
    next.reasoning = { ...body.reasoning, effort: "high" };
  }
  if (flatDisabled) {
    next.reasoning_effort = "high";
  }
  return next;
}

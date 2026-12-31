import test from "node:test";
import assert from "node:assert/strict";
import { onProvider } from "../pirten.redaction.middleware.mjs";

const sample = "synthetic-only-".repeat(3);
const ctx = (options = {}) => ({ provider: { id: "pirten" }, protocol: "responses", path: "/v1/responses", options });

test("仅对 pirten 发前脱敏：清理凭据并保持原始请求不变", () => {
  const body = {
    model: "pirten/gpt-6.3-astra",
    instructions: "Authorization: Bearer " + sample,
    input: [
      { role: "user", content: [{ type: "input_text", text: "OPENAI_API_KEY=sk-" + sample }] },
      { type: "function_call", call_id: "pair", arguments: JSON.stringify({ password: sample, path: "test" }) },
      { type: "function_call_output", call_id: "pair", output: "postgres://user:" + sample + "@localhost/db" },
      { role: "assistant", content: "-----BEGIN RSA PRIVATE KEY-----\n" + sample + "\n-----END RSA PRIVATE KEY-----" },
      { role: "user", content: "pirten_ref:v1:AbCdEf123456" },
    ],
  };
  const original = structuredClone(body);
  const result = onProvider(body, ctx());
  assert.ok(result && result !== body);
  const text = JSON.stringify(result);
  assert.doesNotMatch(text, /synthetic-only/);
  assert.doesNotMatch(text, /AbCdEf123456/);
  assert.match(text, /\[REDACTED_PASSWORD\]/);
  assert.match(text, /\[REDACTED_PRIVATE_KEY\]/);
  assert.match(text, /\[REDACTED_PIRTEN_REF\]/);
  assert.deepEqual(body, original);
});

test("无敏感内容或选择关闭时原样放行", () => {
  const clean = { model: "pirten/gpt-6.3-astra", input: [{ role: "user", content: "hello" }] };
  assert.equal(onProvider(clean, ctx()), undefined);
  const secret = { input: [{ role: "user", content: "Authorization: Bearer " + sample }] };
  assert.equal(onProvider(secret, ctx({ pirtenRedactionEnabled: false })), undefined);
  assert.equal(onProvider(secret, { provider: { id: "other" }, options: {} }), undefined);
  assert.equal(onProvider(secret, { provider: { id: "openminds" }, options: {} }), undefined);
  // 默认只匹配 pirten 供应商（未保存 redactProviders 时）：面板 providerId 改掉或为空时，仍只对 provider.id === pirten 脱敏
  assert.equal(onProvider(secret, ctx({ providerId: "shu" })) !== undefined, true);
  assert.equal(onProvider(secret, { provider: { id: "shu" }, options: { providerId: "pirten" } }), undefined);
  assert.equal(onProvider(secret, { options: {} }), undefined);
});

test("/compact 与含 compaction 项的请求 100% 原样透传", () => {
  const body = { input: [{ role: "user", content: "sk-" + sample }] };
  assert.equal(onProvider(body, { provider: { id: "pirten" }, path: "/v1/responses/compact", options: {} }), undefined);
  const compaction = { input: [{ type: "compaction", id: "c1" }, { role: "user", content: "sk-" + sample }] };
  assert.equal(onProvider(compaction, ctx()), undefined);
});

test("不设置也不修改 max_output_tokens", () => {
  const withLimit = { max_output_tokens: 4096, input: [{ role: "user", content: "sk-" + sample }] };
  const redacted = onProvider(withLimit, ctx());
  assert.equal(redacted.max_output_tokens, 4096);
  assert.doesNotMatch(JSON.stringify(redacted), /synthetic-only/);
  const withoutLimit = { input: [{ role: "user", content: "sk-" + sample }] };
  const result = onProvider(withoutLimit, ctx());
  assert.equal(Object.prototype.hasOwnProperty.call(result, "max_output_tokens"), false);
  const cleanWithLimit = { max_output_tokens: 1024, input: [{ role: "user", content: "hello" }] };
  assert.equal(onProvider(cleanWithLimit, ctx()), undefined);
});

test("保留 Magpie 原生占位符与长整型数字精度", () => {
  const body = {
    input: [
      { role: "user", content: "Authorization: Bearer {{PIRTON_TOKEN_abcdefgh}}" },
      { type: "function_call", call_id: "n", arguments: '{"account":12345678901234567890,"password":"' + sample + '"}' },
    ],
  };
  const result = onProvider(body, ctx());
  const text = JSON.stringify(result);
  assert.match(text, /\{\{PIRTON_TOKEN_abcdefgh\}\}/);
  assert.match(text, /12345678901234567890/);
  assert.doesNotMatch(text, /synthetic-only/);
});

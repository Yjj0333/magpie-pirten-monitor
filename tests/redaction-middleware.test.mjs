import test from "node:test";
import assert from "node:assert/strict";
import { onProvider, previewPirtenRedaction } from "../pirten.redaction.middleware.mjs";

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

test("布尔与空值标记不当作密码，真实密码仍然脱敏", () => {
  assert.equal(previewPirtenRedaction({ input: "预检 pass=false，隔离目录整组 audit-upload 未通过。" }).total, 0);
  assert.equal(previewPirtenRedaction({ input: "password=false\npassword: null\npin=true" }).total, 0);
  assert.equal(previewPirtenRedaction({ input: "- 第129至134章最终预检均为 `pass=true`、`warnings=[]`。" }).total, 0);
  const inlineReal = previewPirtenRedaction({ input: "`password=real-secret-value`" });
  assert.equal(inlineReal.total, 1);
  assert.equal(inlineReal.counts.PASSWORD, 1);
  const real = previewPirtenRedaction({ input: "password=real-secret-value\n预检 pass=false，说明。" });
  assert.equal(real.total, 1);
  assert.equal(real.counts.PASSWORD, 1);
  const redacted = onProvider({ input: [{ role: "user", content: "预检 pass=false，密码=real-secret-value。" }] }, ctx());
  const text = JSON.stringify(redacted);
  assert.match(text, /pass=false/);
  assert.match(text, /\[REDACTED_PASSWORD\]/);
  assert.doesNotMatch(text, /real-secret-value/);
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

function assertNoneOf(text, values) {
  for (const value of values) assert.equal(text.includes(value), false, "仍包含合成敏感值：" + value);
}

test("登录凭据：驼峰键、中文键、Session、Cookie、PIN 均脱敏，账号与普通设置保留", () => {
  const body = {
    input: [
      { role: "user", content: [
        "userPassword=camel-password\nloginPassword=login-password\nclientSecret=client-secret\nidToken=id-token",
        "Cookie: sessionid=cookie-line; theme=dark\nSet-Cookie: SESSION=set-cookie-secret; HttpOnly",
        "密码：chinese-password\n访问令牌=chinese-token"
      ].join("\n") },
      { role: "user", content: {
        username: "alice",
        userPassword: "object-password",
        clientSecret: "object-client-secret",
        session_id: "object-session-id",
        sid: "object-sid",
        cookieValue: "object-cookie-value",
        tokenValue: "object-token-value",
        pin: 1234,
        theme: "dark"
      } },
      { role: "user", content: { headers: [
        { name: "Cookie", value: "sid=header-cookie" },
        { name: "Set-Cookie", value: "SESSION=header-set-cookie" },
        { name: "Accept", value: "application/json" }
      ] } }
    ]
  };
  const original = structuredClone(body);
  const result = onProvider(body, ctx());
  const text = JSON.stringify(result);
  assertNoneOf(text, [
    "camel-password", "login-password", "client-secret", "id-token", "cookie-line", "set-cookie-secret",
    "chinese-password", "chinese-token", "object-password", "object-client-secret", "object-session-id",
    "object-sid", "object-cookie-value", "object-token-value", "header-cookie", "header-set-cookie"
  ]);
  assert.match(text, /alice/);
  assert.match(text, /dark/);
  assert.match(text, /application\/json/);
  assert.match(text, /\[REDACTED_PASSWORD\]/);
  assert.match(text, /\[REDACTED_TOKEN\]/);
  assert.match(text, /\[REDACTED_HEADER\]/);
  assert.deepEqual(body, original);
});

test("浏览器存储、Cookie 导出和密码库 name/value 记录会脱敏", () => {
  const body = {
    input: [
      { role: "user", content: "localStorage.setItem(\"accessToken\", \"local-token\"); sessionStorage.setItem(\"refreshToken\", \"refresh-token\"); localStorage.setItem(\"theme\", \"dark\");" },
      { role: "user", content: [
        { name: "SESSION", value: "browser-cookie-secret", domain: "example.com", path: "/", httpOnly: true },
        { name: "databasePassword", value: "vault-password" },
        { name: "serviceToken", value: "concealed-token", type: "concealed" },
        { name: "note", value: "ordinary-note", type: "text" }
      ] },
      { role: "user", content: { cookies: { CUSTOM_SESSION: "cookie-map-secret", other: "cookie-map-other" } } }
    ]
  };
  const result = onProvider(body, ctx());
  const text = JSON.stringify(result);
  assertNoneOf(text, ["local-token", "refresh-token", "browser-cookie-secret", "vault-password", "concealed-token", "cookie-map-secret", "cookie-map-other"]);
  assert.match(text, /theme/);
  assert.match(text, /dark/);
  assert.match(text, /ordinary-note/);
  assert.match(text, /example\.com/);
});

test("常见凭证存储：env/netrc/npmrc/Git/URL/curl/Docker/Kubernetes/AWS/服务账号", () => {
  const dockerConfig = { auths: { "registry.example.com": { auth: "ZG9ja2VyLXNlY3JldA==", identitytoken: "docker-identity-token" } } };
  const serviceAccount = JSON.stringify({ client_email: "service@example.com", private_key: "service-private-key", client_id: "visible-client-id" });
  const text = [
    "DB_PASS=env-db-password\nJWT_SECRET=env-jwt-secret\nSSHPASS=env-ssh-password",
    "AWS_ACCESS_KEY_ID=AKIAABCDEFGHIJKLMNOP\nAWS_SECRET_ACCESS_KEY=env-aws-secret\nAWS_SESSION_TOKEN=env-aws-session",
    "machine git.example.com\n  login alice\n  password netrc-password",
    "//registry.npmjs.org/:_auth=npm-basic-secret\n//registry.npmjs.org/:_authToken=npm_abcdefghijklmnopqrstuvwxyz123456",
    "https://alice:git-url-password@git.example.com/repo.git",
    "curl --user alice:curl-password https://example.com/login",
    "-----BEGIN PGP PRIVATE KEY BLOCK-----\npgp-private-material\n-----END PGP PRIVATE KEY BLOCK-----"
  ].join("\n");
  const body = { input: [
    { role: "user", content: text },
    { role: "user", content: { dockerConfig, kubernetesSecret: { data: { ".dockerconfigjson": JSON.stringify(dockerConfig) } }, serviceAccount } }
  ] };
  const result = onProvider(body, ctx());
  const serialized = JSON.stringify(result);
  assertNoneOf(serialized, [
    "env-db-password", "env-jwt-secret", "env-ssh-password", "AKIAABCDEFGHIJKLMNOP", "env-aws-secret", "env-aws-session",
    "netrc-password", "npm-basic-secret", "npm_abcdefghijklmnopqrstuvwxyz123456", "git-url-password", "curl-password",
    "pgp-private-material", "ZG9ja2VyLXNlY3JldA==", "docker-identity-token", "service-private-key"
  ]);
  assert.match(serialized, /alice/);
  assert.match(serialized, /service@example\.com/);
  assert.match(serialized, /visible-client-id/);
  assert.match(serialized, /\[REDACTED_PRIVATE_KEY\]/);
});

test("浏览器与密码管理器 CSV 导出按表头脱敏敏感列", () => {
  const csv = [
    "name,url,username,password,note",
    "Example,https://example.com,alice,csv-password,visible-note",
    'Quoted,https://quoted.example.com,bob,"csv,password,2","still-visible"'
  ].join("\n");
  const firefox = '"url","username","password"\n"https://firefox.example.com","carol","firefox-password"';
  const result = onProvider({ input: [{ role: "user", content: csv + "\n" + firefox }] }, ctx());
  const text = JSON.stringify(result);
  assertNoneOf(text, ["csv-password", "csv,password,2", "firefox-password"]);
  assert.match(text, /visible-note/);
  assert.match(text, /still-visible/);
  assert.match(text, /alice/);
  assert.match(text, /carol/);
});

test("新增登录与存储规则同时作用于面板隐藏原值和实际脱敏副本，非 pirten 仍透传", () => {
  const body = { input: [{ role: "user", content: "userPassword=preview-password\nCookie: SESSION=preview-cookie\ncurl -u alice:preview-curl-password https://example.com" }] };
  const original = structuredClone(body);
  const preview = previewPirtenRedaction(body, { includeBodies: true });
  assert.equal(preview.total, 3, "密码、Cookie、curl 各命中一次，Cookie 不重复计数");
  const after = JSON.stringify(preview.afterBody);
  const before = JSON.stringify(preview.beforeBody);
  assertNoneOf(after, ["preview-password", "preview-cookie", "preview-curl-password"]);
  assertNoneOf(before, ["preview-password", "preview-cookie", "preview-curl-password"]);
  assert.match(after, /\[REDACTED_PASSWORD\]/);
  assert.match(before, /\[HIDDEN_PASSWORD\]/);
  assert.match(before, /\[HIDDEN_HEADER\]/);
  assert.deepEqual(body, original);
  assert.equal(onProvider(body, { provider: { id: "other" }, options: {} }), undefined);
});

test("普通账号资料和非敏感配置不被新增规则误改", () => {
  const clean = { input: [{ role: "user", content: {
    username: "alice@example.com",
    login: "alice",
    account: "12345678901234567890",
    passwordHint: "eight characters",
    passwordPolicy: "strict",
    authenticationMethod: "password",
    sessionTimeout: 30,
    clientSecretName: "example-name",
    apiKeyName: "example-key-name",
    theme: "dark"
  } }] };
  assert.equal(onProvider(clean, ctx()), undefined);
});

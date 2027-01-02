import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { writeFallbackContext, buildFallbackResumePrompt } from "../src/handoff-fallback.mjs";

test("兜底续接提示词解包桌面端 ask-user 回答，不把原始 XML/JSON 写进新会话首句", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pirten-fallback-"));
  const project = path.join(tmp, "Noval");
  const codexHome = path.join(tmp, "codex");
  const threadId = "01a2d510-9d24-7e01-96f8-af015654046f";
  const dir = path.join(codexHome, "sessions", "2027", "01", "02");
  fs.mkdirSync(project, { recursive: true });
  fs.mkdirSync(dir, { recursive: true });
  const records = [
    { type: "session_meta", payload: { id: threadId, cwd: project } },
    { type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "继续修订第134章和第138章" }] } },
    {
      type: "response_item",
      payload: {
        type: "message",
        role: "user",
        content: [{
          type: "input_text",
          text: '<send_user_message_question_reply>\n[{"questionItemId":"[\\"request_user_input_async\\",\\"call_b3f3b58b6ce248c891de73454c30e739\\",0]","question":"是否把两处一并列入特批校正？","answer":"一并允许，只修这两处并重新验收"}]\n</send_user_message_question_reply>\n'
        }]
      }
    },
    { type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "我先读取交接摘要和项目当前状态。" }] } }
  ];
  fs.writeFileSync(path.join(dir, `rollout-2027-01-02T14-22-45-${threadId}.jsonl`), records.map(r => JSON.stringify(r)).join("\n") + "\n");

  const written = writeFallbackContext({ project, oldThreadId: threadId, codexHome, reason: "原会话已中断" });
  assert.equal(written.latestUserMessage, "一并允许，只修这两处并重新验收");
  const contextText = fs.readFileSync(written.contextFile, "utf8");
  assert.doesNotMatch(contextText, /send_user_message_question_reply|questionItemId/);
  assert.match(contextText, /一并允许，只修这两处并重新验收/);

  const prompt = buildFallbackResumePrompt(written.contextFile, "原会话已中断", {
    project,
    oldThreadId: threadId,
    latestUserMessage: written.latestUserMessage,
    firstUserMessage: written.firstUserMessage
  });
  assert.doesNotMatch(prompt, /send_user_message_question_reply|questionItemId|request_user_input_async/);
  assert.match(prompt, /继续处理「Noval」项目：优先响应我最后提出的要求——一并允许，只修这两处并重新验收/);
  fs.rmSync(tmp, { recursive: true, force: true });
});

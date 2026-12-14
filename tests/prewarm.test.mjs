import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";

const profileDir = await mkdtemp(join(tmpdir(), "webchatmcp-prewarm-"));
const previousProfile = process.env.WEBCHATMCP_PROFILE_DIR;
process.env.WEBCHATMCP_PROFILE_DIR = profileDir;
const { WebChatSession } = await import("../dist/session.js");
const { createScheduler } = await import("../dist/scheduler.js");
if (previousProfile === undefined) delete process.env.WEBCHATMCP_PROFILE_DIR;
else process.env.WEBCHATMCP_PROFILE_DIR = previousProfile;

const html = `<!doctype html><title>Gemini</title><div class="temporary-chat-card">Temporary chat</div>
  <div contenteditable="true" role="textbox"></div>
  <button aria-label="Send message">Send</button>
  <button data-test-id="bard-mode-menu-button" onclick="document.querySelector('gem-menu').hidden=false">Models</button>
  <gem-menu role="menu" hidden>
    <button data-test-id="bard-mode-option-a" aria-checked="true">A</button>
    <button data-test-id="bard-mode-option-b" aria-checked="false">B</button>
    <button role="menuitem" id="thinking-level">Thinking level</button>
  </gem-menu>
  <script>
    const menu = document.querySelector('gem-menu');
    window.state = { model: 'A', thinking: null, thinkingClicks: 0 };
    // 模型切換會重設思考深度（真實 UI 也如此），並收起選單。
    for (const button of menu.querySelectorAll('[data-test-id^="bard-mode-option"]')) button.onclick = () => {
      for (const item of menu.querySelectorAll('[data-test-id^="bard-mode-option"]')) item.setAttribute('aria-checked', String(item === button));
      state.model = button.textContent;
      state.thinking = null;
      closeThinkingSub();
      menu.hidden = true;
    };
    // 「Thinking level」子選單：hover／點擊才建立（真實 UI 同），Escape 或選定後移除。
    function openThinkingSub() {
      if (document.getElementById('thinking-sub')) return;
      const sub = document.createElement('span');
      sub.setAttribute('role', 'menu');
      sub.id = 'thinking-sub';
      for (const label of ['Low', 'Medium', 'High']) {
        const item = document.createElement('button');
        item.setAttribute('role', 'menuitemradio');
        item.setAttribute('aria-checked', 'false');
        item.textContent = label;
        item.onclick = () => {
          state.thinking = label;
          state.thinkingClicks++;
          closeThinkingSub();
          menu.hidden = true;
        };
        sub.append(item);
      }
      menu.append(sub);
    }
    function closeThinkingSub() { document.getElementById('thinking-sub')?.remove(); }
    const levelItem = document.getElementById('thinking-level');
    levelItem.addEventListener('mouseenter', openThinkingSub);
    levelItem.addEventListener('click', openThinkingSub);
    document.addEventListener('keydown', event => { if (event.key === 'Escape') { menu.hidden = true; closeThinkingSub(); } });
    document.querySelector('[aria-label="Send message"]').onclick = () => {
      const message = document.createElement('model-response');
      const content = document.createElement('message-content');
      content.textContent = JSON.stringify({ ...state, prompt: document.querySelector('[contenteditable]').textContent });
      message.append(content);
      document.body.append(message);
    };
  </script>`;

const session = new WebChatSession();
const scheduler = createScheduler(session, () => {});
let navigations = 0;
let hold = null;
const options = { timeoutMs: 15000 };
const ask = async (prompt, settings = {}) => JSON.parse((await session.ask("gemini", prompt, { ...options, ...settings })).answer);
try {
  await session.launch({ headless: true });
  await session.context.route("https://gemini.google.com/**", async (route) => {
    navigations++;
    const gate = hold;
    hold = null;
    if (gate) {
      gate.entered.resolve();
      await gate.release.promise;
    }
    await route.fulfill({ contentType: "text/html; charset=utf-8", body: html }).catch(() => {});
  });

  await test("重複暖機保留未使用的頁面，但每題仍使用全新的聊天", async () => {
    await session.prewarm("gemini");
    const page = session.page;
    const before = navigations;
    assert.equal(await session.prewarm("gemini"), true);
    assert.equal(session.page, page);
    assert.equal(navigations, before);
    assert.deepEqual(await ask("first"), { model: "A", thinking: null, thinkingClicks: 0, prompt: "first" });
    assert.equal(navigations, before);
    assert.deepEqual(await ask("second"), { model: "A", thinking: null, thinkingClicks: 0, prompt: "second" });
    assert.equal(navigations, before + 1);
  });

  await test("只指定思考深度也能預先設定，重複暖機與下一題不重複點選", async () => {
    await session.prewarm("gemini", { thinking: "Medium" });
    const before = navigations;
    await session.prewarm("gemini", { thinking: "Medium" });
    assert.deepEqual(await ask("thinking", { thinking: "Medium" }), {
      model: "A", thinking: "Medium", thinkingClicks: 1, prompt: "thinking",
    });
    assert.equal(navigations, before);
  });

  await test("接手預載後換模型，必須重新套用會被模型切換重設的思考深度", async () => {
    await session.prewarm("gemini", { model: "A", thinking: "Medium" });
    const before = navigations;
    assert.deepEqual(await ask("new model", { model: "B", thinking: "Medium" }), {
      model: "B", thinking: "Medium", thinkingClicks: 2, prompt: "new model",
    });
    assert.equal(navigations, before);
  });

  await test("未指定選項與導航後暖機都不沿用不相容的預載設定", async () => {
    await session.prewarm("gemini", { model: "B", thinking: "Medium" });
    const before = navigations;
    assert.deepEqual(await ask("default"), { model: "A", thinking: null, thinkingClicks: 0, prompt: "default" });
    assert.equal(navigations, before + 1);
    await session.prewarm("gemini");
    const stale = session.page;
    await stale.goto("about:blank");
    assert.equal(await session.prewarm("gemini"), true);
    assert.notEqual(session.page, stale);
    assert.equal(stale.isClosed(), true);
  });

  await test("明確暖機接手送出後並行、仍在載入的預載，不取消後重開分頁", { timeout: 9000 }, async () => {
    // 上一個測試留下可用的預載頁：這一題直接接手，送出後的並行預載就是下一次導航。
    const gate = { entered: Promise.withResolvers(), release: Promise.withResolvers() };
    hold = gate;
    try {
      const asked = await scheduler.runAsk("gemini", "schedule", { ...options, model: "A" });
      assert.equal(JSON.parse(asked.answer).prompt, "schedule");
      await gate.entered.promise;
      const before = navigations;
      const warming = scheduler.runWarmup("gemini", "A");
      await nextTurn();
      gate.release.resolve();
      assert.equal(await warming, true);
      assert.equal(navigations, before);
      const result = await scheduler.runAsk("gemini", "reuse", { ...options, model: "A" });
      assert.equal(JSON.parse(result.answer).prompt, "reuse");
      // 這一題沒有自己導航；唯一一次是它送出後為下一題並行預載。
      assert.equal(navigations, before + 1);
    } finally {
      gate.release.resolve();
      await scheduler.withBrowserLock(async () => {});
    }
  });
} finally {
  await scheduler.withBrowserLock(() => session.close());
  await rm(profileDir, { recursive: true, force: true });
}

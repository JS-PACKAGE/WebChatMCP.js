/**
 * WebChatMCP.js — 各服務的模型選單與思考深度擷取。
 *
 * 四個服務的選單結構各異（ChatGPT 的兩層視圖、Claude 的子選單、Gemini 的 gem-menu），
 * 這裡集中處理差異；網址與選擇器仍全部來自 config.ts。
 */

import type { ElementHandle, Page } from "playwright";
import { PROVIDERS, TIMEOUTS, type MenuKind, type ProviderConfig, type ProviderId } from "./config.js";

export interface MenuEntry {
  label: string;
  current: boolean;
  /** 該項需要較高方案（例如 Grok 的 Requires SuperGrok、Gemini 的 upsell 模式）；點選會跳升級提示而非切換 */
  locked?: boolean;
}

export interface MenuContents {
  models: MenuEntry[];
  /** 思考深度（沒有此概念的服務為空陣列） */
  thinking: MenuEntry[];
}

/** 找不到模型選單按鈕等 UI 變動徵兆 */
export class MenuError extends Error {}

interface Adapter {
  /** 選單已開啟時，取得可點擊的模型項目 */
  modelItems(page: Page, config: ProviderConfig): Promise<ElementHandle[]>;
  /** 主選單沒有的其餘模型（收在子選單的服務才有） */
  moreItems?(page: Page, config: ProviderConfig): Promise<ElementHandle[]>;
  /** 選單剛開啟時，讀取模型與思考深度 */
  read(page: Page, items: () => Promise<ElementHandle[]>, config: ProviderConfig): Promise<MenuContents>;
  /** 選單已開啟時，把思考深度設成指定項目；回傳實際選到的標籤，比對不中（或此服務沒有思考設定）回 null */
  selectThinking(page: Page, wanted: string, config: ProviderConfig): Promise<string | null>;
}

const RADIO = '[role="menuitemradio"]';
/** Gemini 的 gem-menu 不一定宣告 role；保留一般選單作為 fallback。 */
const GEMINI_MENU = '[role="menu"], gem-menu';

/** 標籤完全相同者優先，其次取包含關係者（「High」不該先被「Extra high」吃掉）；空字串不比對。 */
function pickByLabel<T extends { label: string }>(candidates: T[], wanted: string): T | undefined {
  const want = wanted.trim().toLowerCase();
  if (!want) return undefined;
  return (
    candidates.find((c) => c.label.toLowerCase() === want) ??
    candidates.find((c) => c.label.toLowerCase().includes(want))
  );
}

/** 一次在頁面內讀完整批標籤與勾選狀態，避免每個項目各來回兩次。 */
async function entriesOf(page: Page, items: ElementHandle[]): Promise<Array<MenuEntry | null>> {
  if (items.length === 0) return [];
  const read = (nodes: Node[]): Array<MenuEntry | null> => nodes.map((el) => {
    if (!(el instanceof HTMLElement)) return null;
    const label = el.innerText.trim().split("\n")[0].trim();
    if (!label) return null;
    // 需要較高方案的項目：Grok 在文字裡寫「Requires SuperGrok」，Gemini 以 upsell_ 開頭的 data-test-id 標記；
    // 點選它們只會跳升級提示而不是切換，一律視為選不到。只有 locked 為真時才寫出這個欄位，
    // 一般項目的輸出形狀保持不變。
    const testid = el.getAttribute("data-testid") ?? el.getAttribute("data-test-id") ?? "";
    const locked = /upsell/i.test(testid) || /requires\s+(super)?grok|requires\s+premium/i.test(el.innerText ?? "");
    const entry: MenuEntry = {
      label,
      current: el.getAttribute("aria-checked") === "true" ||
        el.getAttribute("data-state") === "checked" ||
        el.classList.contains("selected"),
    };
    if (locked) entry.locked = true;
    return entry;
  });
  // 某個 handle 若已失效，仍保留其他可讀項目，與原本逐項讀取的容錯一致。
  return page.evaluate(read, items).catch(() =>
    Promise.all(items.map((item) => page.evaluate(read, [item]).then(([entry]) => entry).catch(() => null))),
  );
}

async function menuEntries(page: Page, items: ElementHandle[]): Promise<MenuEntry[]> {
  return (await entriesOf(page, items)).filter((entry): entry is MenuEntry => entry !== null);
}

/** 同 entriesOf，但保留元素以便點擊。 */
async function entriesWithItems(page: Page, items: ElementHandle[]): Promise<Array<MenuEntry & { item: ElementHandle }>> {
  const out: Array<MenuEntry & { item: ElementHandle }> = [];
  const entries = await entriesOf(page, items);
  for (let i = 0; i < items.length; i += 1) {
    const entry = entries[i];
    if (entry) out.push({ ...entry, item: items[i] });
  }
  return out;
}

/**
 * 狀態一變就繼續；未變時只等到原本的等待上限。給了 settleMs 時，滿足條件後還要維持不變這麼久
 * （逐步繪製的選單才不會只讀到一半），整體仍不超過 timeoutMs。
 */
async function pollUntil<T>(
  page: Page,
  read: () => Promise<T>,
  ready: (state: T) => boolean,
  timeoutMs: number,
  settleMs = 0,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let state = await read();
  let since = Date.now();
  while (!(ready(state) && Date.now() - since >= settleMs)) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    await page.waitForTimeout(Math.min(TIMEOUTS.menuPollMs, remaining));
    const next = await read();
    if (next !== state) since = Date.now();
    state = next;
  }
  return state;
}

/** 開啟模型選單（找不到開關即回報 UI 變動徵兆）；回傳選單項目的取得函式。 */
export async function openModelMenu(page: Page, provider: ProviderId): Promise<() => Promise<ElementHandle[]>> {
  const config = PROVIDERS[provider];
  const switcher = await page
    .locator(config.selectors.modelSwitcher)
    .first()
    .elementHandle({ timeout: TIMEOUTS.modelSwitcherMs })
    .catch(() => null);
  if (!switcher) {
    throw new MenuError(`找不到 ${config.label} 的模型選單按鈕（model switcher；UI 變動徵兆）。`);
  }
  if (await switcher.getAttribute("aria-expanded") !== "true") await switcher.click();
  // 選單項目是逐步繪製的：等選單文字出現且維持不變才算就緒，避免漏掉後面的項目。
  const readMenuText = () => page.locator(config.menu === "gemini" ? GEMINI_MENU : '[role="menu"]')
    .evaluateAll((menus) => menus.map((menu) => (menu as HTMLElement).innerText).join("\n")).catch(() => "");
  let menuText = await pollUntil(page, readMenuText, (text) => text !== "", 4_000, TIMEOUTS.menuSettleMs);
  if (menuText === "") {
    // aria-expanded 可能過期（標記為開、畫面卻沒渲染）：文字為空代表選單沒開，再點一次強制開啟；
    // 若選單其實開著，文字不會是空的，這次點擊不會誤關。
    await switcher.click().catch(() => {});
    menuText = await pollUntil(page, readMenuText, (text) => text !== "", 4_000, TIMEOUTS.menuSettleMs);
  }
  return () => adapterOf(provider).modelItems(page, PROVIDERS[provider]);
}

/** 開啟選單並讀取模型與思考深度，最後關閉選單。 */
export async function readMenu(page: Page, provider: ProviderId): Promise<MenuContents> {
  const items = await openModelMenu(page, provider);
  try {
    return await adapterOf(provider).read(page, items, PROVIDERS[provider]);
  } finally {
    await page.keyboard.press("Escape").catch(() => {});
    await page.keyboard.press("Escape").catch(() => {});
  }
}

/** 點選項目後等選單收起（最多 800ms；不收起的選單就等滿），再留一點時間讓設定生效。 */
async function settleAfterPick(page: Page, kind: MenuKind): Promise<void> {
  await page
    .locator(kind === "gemini" ? GEMINI_MENU : '[role="menu"]')
    .filter({ visible: true })
    .first()
    .waitFor({ state: "hidden", timeout: 800 })
    .catch(() => {});
  await page.waitForTimeout(150);
}

/** 開啟選單並點選標籤相符的模型（完全相同優先，其次包含）；比對不中回 null。 */
export async function selectModelItem(page: Page, provider: ProviderId, wanted: string): Promise<string | null> {
  const items = await openModelMenu(page, provider);
  const pick = async (candidates: ElementHandle[]): Promise<string | null> => {
    const target = pickByLabel(await entriesWithItems(page, candidates), wanted);
    if (!target) return null;
    // 需要較高方案的項目點下去是升級提示而不是切換，視為選不到
    if (target.locked) return null;
    // 已經是目前選中的模型就不必再點（也省下切換後的等待）
    if (target.current) return target.label;
    await target.item.click();
    await settleAfterPick(page, PROVIDERS[provider].menu);
    return target.label;
  };
  try {
    const direct = await pick(await items());
    if (direct !== null) return direct;
    const moreItems = adapterOf(provider).moreItems;
    return moreItems ? await pick(await moreItems(page, PROVIDERS[provider])) : null;
  } finally {
    await page.keyboard.press("Escape").catch(() => {});
  }
}

/**
 * 開啟選單並把思考深度設成指定項目（labels 即 webchat_models 的 thinking[].label）；
 * 比對不中或此服務沒有思考設定回 null。須在選完模型之後呼叫，因為可選的深度會隨模型而異。
 */
export async function selectThinkingItem(page: Page, provider: ProviderId, wanted: string): Promise<string | null> {
  await openModelMenu(page, provider);
  try {
    return await adapterOf(provider).selectThinking(page, wanted, PROVIDERS[provider]);
  } finally {
    await page.keyboard.press("Escape").catch(() => {});
    await page.keyboard.press("Escape").catch(() => {});
  }
}

/** 項目的圓心座標是否落在項目自己身上（DOM 存在且 visible 不代表沒被別的視圖蓋住）。 */
function clickable(page: Page, selector: string): Promise<boolean> {
  return page
    .locator(selector)
    .first()
    .evaluate((el) => {
      const r = el.getBoundingClientRect();
      const top = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
      return !!top && el.contains(top);
    })
    .catch(() => false);
}

interface SliderState {
  label: string;
  index: number;
  count: number;
}

/** ChatGPT 滑桿的朗讀文字，例如「Medium, 2 of 3.」。 */
async function sliderState(page: Page): Promise<SliderState | null> {
  return page
    .evaluate(() => {
      for (const el of document.querySelectorAll('[role="menu"] *')) {
        if (el.children.length > 0) continue;
        const m = /^(.+), (\d+) of (\d+)\.?$/.exec((el.textContent ?? "").trim());
        if (m) return { label: m[1], index: Number(m[2]), count: Number(m[3]) };
      }
      return null;
    })
    .catch(() => null);
}

const chatgpt: Adapter = {
  /**
   * 新版選單預設顯示「思考強度」視圖，模型清單被它遮住，
   * 需點擊標題列（第一個 menuitem）切換到模型視圖。
   */
  async modelItems(page, config) {
    const items = config.selectors.menuItems ?? RADIO;
    if (!(await clickable(page, items))) {
      const header = page.locator('[role="menuitem"]').first();
      if (await header.isVisible().catch(() => false)) {
        await header.click();
        // 視圖切換後清單也是逐步繪製：等模型項目可點且選單文字穩定後才讀取。
        await pollUntil(
          page,
          async () => ((await clickable(page, items))
            ? page.locator('[role="menu"]').evaluateAll((menus) => menus.map((menu) => (menu as HTMLElement).innerText).join("\n")).catch(() => "")
            : ""),
          (text) => text !== "",
          TIMEOUTS.menuViewMs,
          TIMEOUTS.menuSettleMs,
        );
      }
    }
    return page.$$(items);
  },
  async read(page, items) {
    const thinking = await readChatGPTThinking(page);
    return { models: await menuEntries(page, await items()), thinking };
  },
  selectThinking: selectChatGPTThinking,
};

async function pressSlider(
  page: Page,
  key: "ArrowLeft" | "ArrowRight",
  previous: SliderState,
) {
  await page.keyboard.press(key);
  return pollUntil(
    page,
    () => sliderState(page),
    (state) => state !== null && state.index !== previous.index,
    TIMEOUTS.sliderStepMs,
  );
}

/**
 * 以方向鍵逐段走過滑桿並讀取每段的名稱，最後回到原本的位置（會短暫改動設定，結束時還原）。
 * 滑桿本身沒有列出全部段名的 DOM。
 */
async function scanChatGPTSlider(page: Page): Promise<{ start: number; count: number; levels: Map<number, string> } | null> {
  const start = await sliderState(page);
  const slider = page.locator('[role="slider"]').first();
  if (!start || (await slider.count()) === 0) return null;
  await slider.focus().catch(() => {});
  const levels = new Map<number, string>([[start.index, start.label]]);
  try {
    let state = start;
    for (let i = 0; i < start.count && state.index > 1; i += 1) {
      state = (await pressSlider(page, "ArrowLeft", state)) ?? state;
      levels.set(state.index, state.label);
    }
    for (let i = 0; i < start.count && state.index < start.count; i += 1) {
      const next = (await pressSlider(page, "ArrowRight", state)) ?? state;
      if (next.index === state.index) break;
      state = next;
      levels.set(state.index, state.label);
    }
  } finally {
    let state = await sliderState(page);
    for (let i = 0; i < start.count && state && state.index !== start.index; i += 1) {
      state = await pressSlider(page, state.index > start.index ? "ArrowLeft" : "ArrowRight", state);
    }
  }
  return { start: start.index, count: start.count, levels };
}

async function readChatGPTThinking(page: Page): Promise<MenuEntry[]> {
  const scan = await scanChatGPTSlider(page);
  if (!scan) return [];
  return [...scan.levels.entries()]
    .sort(([a], [b]) => a - b)
    .map(([index, label]) => ({ label, current: index === scan.start }));
}

/** 先走訪滑桿取得各段名稱（並還原），再依方向鍵移到目標段，最後以讀數確認真的停在那裡。 */
async function selectChatGPTThinking(page: Page, wanted: string): Promise<string | null> {
  const current = await sliderState(page);
  // 只有完全相符才可略過走訪；包含比對仍需先確認其他段是否有更優先的完全相符標籤。
  if (current && current.label.toLowerCase() === wanted.trim().toLowerCase() &&
    await page.locator('[role="slider"]').count() > 0) return current.label;
  const scan = await scanChatGPTSlider(page);
  if (!scan) return null;
  const target = pickByLabel([...scan.levels].map(([index, label]) => ({ index, label })), wanted);
  if (!target) return null;
  await page.locator('[role="slider"]').first().focus().catch(() => {});
  let state = await sliderState(page);
  for (let i = 0; i < scan.count && state && state.index !== target.index; i += 1) {
    state = await pressSlider(page, state.index > target.index ? "ArrowLeft" : "ArrowRight", state);
  }
  if (state?.index !== target.index) {
    throw new MenuError(`無法把 ChatGPT 的思考強度調到「${target.label}」（滑桿沒有回應；UI 變動徵兆）。`);
  }
  return target.label;
}

/** 點開指定的子選單項（Claude 的「努力程度」「更多模型」），回傳子選單中的 radio 項目。 */
async function submenuRadios(page: Page, pattern: string | null): Promise<ElementHandle[]> {
  if (!pattern) return [];
  const entry = page.locator('[role="menuitem"]').filter({ hasText: new RegExp(pattern, "i") }).first();
  if (!(await entry.isVisible().catch(() => false))) return [];
  // 子選單可能在 hover 時就展開，再點擊反而會收起；以「最上層選單的內容是否改變」判斷是否已展開。
  const signature = () =>
    page
      .locator('[role="menu"]')
      .evaluateAll((menus) => `${menus.length}:${(menus.at(-1) as HTMLElement | undefined)?.innerText ?? ""}`)
      .catch(() => "");
  const before = await signature();
  await entry.hover().catch(() => {});
  if ((await pollUntil(page, signature, (value) => value !== before, TIMEOUTS.submenuMs, TIMEOUTS.menuSettleMs)) === before) {
    await entry.click().catch(() => {});
    if ((await pollUntil(page, signature, (value) => value !== before, TIMEOUTS.submenuMs, TIMEOUTS.menuSettleMs)) === before) return [];
  }
  return page.locator('[role="menu"]').last().locator(RADIO).elementHandles();
}

/** 從 thinkingMenuItem 子選單讀思考深度，讀完按 Escape 收起子選單（只收子選單，主選單留著）。 */
async function readThinkingSubmenu(page: Page, config: ProviderConfig): Promise<MenuEntry[]> {
  if (!config.thinkingMenuItem) return [];
  // 一次只能開一個子選單，且展開的子選單會蓋住其他選單項；後面的項目要等收起後才開得動。
  const radios = await submenuRadios(page, config.thinkingMenuItem);
  // 子選單沒開就沒有要收的；此時按 Escape 反而會把還開著的主選單收掉
  // （讀 moreModels 子選單時需要它，且會白等一個收起逾時）。
  if (radios.length === 0) return [];
  const thinking = await menuEntries(page, radios);
  const menusBefore = await page.locator('[role="menu"]').count();
  await page.keyboard.press("Escape");
  await pollUntil(
    page,
    () => page.locator('[role="menu"]').count(),
    (count) => count < menusBefore,
    TIMEOUTS.submenuCloseMs,
  );
  return thinking;
}

/** 點選 thinkingMenuItem 子選單裡標籤相符的思考深度；比對不中（或沒設定此選單）回 null。 */
async function selectThinkingSubmenu(page: Page, wanted: string, config: ProviderConfig): Promise<string | null> {
  if (!config.thinkingMenuItem) return null;
  const target = pickByLabel(await entriesWithItems(page, await submenuRadios(page, config.thinkingMenuItem)), wanted);
  if (!target) return null;
  if (target.current) return target.label;
  await target.item.click();
  await settleAfterPick(page, config.menu);
  return target.label;
}

/**
 * 一般的 radio 選單（Grok、Claude 與外掛預設）：模型項目見 selectors.menuItems
 * （預設 menuitemradio；新版 Grok 是 menuitemcheckbox）；
 * 設定了 thinkingMenuItem／moreModelsMenuItem 時，另從子選單讀思考深度與其餘模型。
 */
const radio: Adapter = {
  modelItems: (page, config) => page.$$(config.selectors.menuItems ?? RADIO),
  moreItems: (page, config) => submenuRadios(page, config.moreModelsMenuItem),
  async read(page, items, config) {
    const main = await menuEntries(page, await items());
    const thinking = await readThinkingSubmenu(page, config);
    const more = await menuEntries(page, await submenuRadios(page, config.moreModelsMenuItem));
    const known = new Set(main.map((entry) => entry.label));
    return { models: [...main, ...more.filter((entry) => !known.has(entry.label))], thinking };
  },
  /** 思考深度收在子選單（Claude 的「努力程度」）；沒設定 thinkingMenuItem 的服務沒有此設定。 */
  selectThinking: (page, wanted, config) => selectThinkingSubmenu(page, wanted, config),
};

const GEMINI_MODEL = '[data-test-id^="bard-mode-option-"]';

const gemini: Adapter = {
  modelItems: (page) => page.$$(GEMINI_MODEL),
  async read(page, items, config) {
    const models = await menuEntries(page, await items());
    // 思考深度收在選單的「Thinking level」子選單（Low/Medium/High，隨模式而異）；
    // 找不到子選單時 thinking 為空，不影響模型清單。
    const thinking = await readThinkingSubmenu(page, config);
    return { models, thinking };
  },
  /** 思考深度是子選單裡的 radio 項目：點選標籤相符者（已選中就不再點）。 */
  selectThinking: (page, wanted, config) => selectThinkingSubmenu(page, wanted, config),
};

const ADAPTERS: Record<MenuKind, Adapter> = { chatgpt, radio, gemini };

function adapterOf(provider: ProviderId): Adapter {
  return ADAPTERS[PROVIDERS[provider].menu];
}

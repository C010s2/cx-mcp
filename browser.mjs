/**
 * browser.mjs — 章节视频真实播放(无头 Chrome/Edge, 1x, 不跳不并行)
 *
 * 依据已定案事实:
 *  - cards 页任务点需点击后才加载 /ananas/modules/video/index.html 播放器; 播放器再点 video 才开始。
 *  - 播放进度 = player.currentTime / duration; 完成条件 >=90% (rt=0.9), 心跳由播放器自身发出。
 *  - 完成后父容器加 .ans-job-finished, 图标 aria-label 变"任务点已完成"。
 *  - 驻点题由 initdata 下发, 播放器 showPopIframe(quizUrl, player); 本课无样本, 仅做通用探测。
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";
import { HOSTS } from "./client.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const COOKIES_FILE = process.env.CX_COOKIES_FILE || path.join(__dirname, "cookies.json");

let BROWSER = null;
let CONTEXT = null;
let PAGE = null;

const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const jitter = (a, b) => a + Math.floor(Math.random() * (b - a + 1));

function loadLogin() {
  if (process.env.CX_COOKIES) return { cookie: process.env.CX_COOKIES, ua: "" };
  const j = JSON.parse(fs.readFileSync(COOKIES_FILE, "utf8"));
  return { cookie: j.cookie || "", ua: j.ua || "" };
}

function cookieObjects(header) {
  const out = [];
  const seen = new Set();
  for (const part of String(header).split(/;\s*/)) {
    const i = part.indexOf("=");
    if (i <= 0) continue;
    const name = part.slice(0, i).trim();
    const value = part.slice(i + 1);
    if (!name || seen.has(name)) continue;
    seen.add(name);
    for (const domain of [".chaoxing.com", "mooc1.chaoxing.com", "mooc2-ans.chaoxing.com", "i.chaoxing.com"]) {
      out.push({ name, value, domain, path: "/" });
    }
  }
  return out;
}

async function launch() {
  const { cookie, ua } = loadLogin();
  if (!cookie) throw new Error("缺少登录 Cookie(cookies.json), 先登录或 cx_set_cookies");
  const args = [
    "--disable-blink-features=AutomationControlled",
    "--disable-background-timer-throttling",
    "--disable-backgrounding-occluded-windows",
    "--disable-renderer-backgrounding",
    "--autoplay-policy=no-user-gesture-required",
    "--mute-audio",
    "--no-first-run",
    "--no-default-browser-check",
  ];
  // 本机适配(维护者本地补丁, 非上游代码): 无 Chrome/Edge 的 Linux VPS 上,
  // channel 两条都会 ENOENT; 依次退回系统 chromium 与 playwright 自带 chromium(--no-sandbox)。
  let browser;
  try {
    browser = await chromium.launch({ channel: "chrome", headless: true, args });
  } catch {
    try {
      browser = await chromium.launch({ channel: "msedge", headless: true, args });
    } catch {
      const vpsArgs = [...args, "--no-sandbox"];
      try {
        browser = await chromium.launch({ executablePath: process.env.CX_CHROME_PATH || "/snap/bin/chromium", headless: true, args: vpsArgs });
      } catch {
        browser = await chromium.launch({ headless: true, args: vpsArgs });
      }
    }
  }
  const context = await browser.newContext({
    userAgent: ua || undefined,
    viewport: { width: 1366, height: 900 },
    locale: "zh-CN",
    timezoneId: "Asia/Shanghai",
  });
  await context.addInitScript(() => {
    Object.defineProperty(navigator, "webdriver", { get: () => undefined });
  });
  await context.addCookies(cookieObjects(cookie));
  BROWSER = browser;
  CONTEXT = context;
  return { browser, context };
}

export async function getPage() {
  if (PAGE && !PAGE.isClosed()) return PAGE;
  if (!CONTEXT) await launch();
  PAGE = await CONTEXT.newPage();
  PAGE.on("dialog", d => d.dismiss().catch(() => {}));
  return PAGE;
}

export async function closeBrowser() {
  try { if (BROWSER) await BROWSER.close(); } catch {}
  BROWSER = null; CONTEXT = null; PAGE = null;
}

export function browserState() {
  return { open: !!BROWSER, pageUrl: PAGE && !PAGE.isClosed() ? PAGE.url() : "" };
}

const cardsUrl = (courseId, classId, cpi, knowledgeid) =>
  `${HOSTS.mooc1}/mooc-ans/knowledge/cards?clazzid=${classId}&courseid=${courseId}&knowledgeid=${knowledgeid}&num=0&ut=s&cpi=${cpi}&mooc2=1`;

async function openCards(page, { courseId, classId, cpi, knowledgeid }) {
  const url = cardsUrl(courseId, classId, cpi, knowledgeid);
  if (page.url() !== url) {
    await page.goto(url, { waitUntil: "domcontentloaded", timeout: 45000 });
  }
  // cards 页的任务 iframe 由页面脚本渲染, domcontentloaded 常常还没出现;
  // 多视频章节尤其慢. 等至少一个任务点 iframe 再去找, 避免误报"未找到 jobid".
  await page.waitForSelector("iframe.ans-attach-online, iframe.ans-module", { timeout: 8000 }).catch(() => {});
  await page.waitForTimeout(jitter(500, 1200));
  return url;
}

// 找到指定 jobid 的任务点元素; 点击后返回视频 iframe
export async function openVideoTask(page, jobid, task = {}) {
  const info = await page.evaluate((jid) => {
    const frames = [...document.querySelectorAll("iframe.ans-attach-online, iframe.ans-module")];
    for (const f of frames) {
      let data = {};
      try { data = JSON.parse(f.getAttribute("data") || "{}"); } catch {}
      if (String(data.jobid || data._jobid || f.getAttribute("jobid") || "") !== jid) continue;
      const wrap = f.closest(".ans-job-icon") || f.parentElement;
      f.scrollIntoView({ block: "center" });
      return { found: true, src: f.src, cls: f.className, wrapCls: wrap ? wrap.className : "" };
    }
    return { found: false, count: frames.length };
  }, String(jobid));
  if (!info.found) throw new Error(`cards 页未找到 jobid=${jobid} 的视频任务点 (现有 ${info.count} 个)`);

  // 点击任务点加载播放器模块(可能需要两次: 任务点区域 + video 本体)
  const frameHandle = await page.evaluateHandle((jid) => {
    const frames = [...document.querySelectorAll("iframe.ans-attach-online, iframe.ans-module")];
    for (const f of frames) {
      let data = {};
      try { data = JSON.parse(f.getAttribute("data") || "{}"); } catch {}
      if (String(data.jobid || data._jobid || f.getAttribute("jobid") || "") === jid) return f;
    }
    return null;
  }, String(jobid));
  const el = frameHandle.asElement();
  if (!el) throw new Error("任务点 iframe 句柄失效");
  await el.click({ force: true }).catch(async () => {
    await page.evaluate((jid) => {
      const frames = [...document.querySelectorAll("iframe.ans-attach-online, iframe.ans-module")];
      const f = frames.find(x => { try { const d = JSON.parse(x.getAttribute("data") || "{}"); return String(d.jobid || d._jobid || x.getAttribute("jobid") || "") === jid; } catch { return false; } });
      if (f) { f.click(); f.dispatchEvent(new MouseEvent("click", { bubbles: true })); }
    }, String(jobid));
  });

  // 等播放器 iframe 出现 —— 必须绑定"被点击的那个 iframe 元素"自己的 frame。
  // 一个 cards 页会同时加载本章所有播放器 iframe, 且它们的 URL 完全相同
  // (/ananas/modules/video/index.html?v=...), 因此 frames().find() 会一律命中第一个播放器:
  // 本章第 2 个及以后的视频会读到上一条视频的进度(实测 1242s 的视频被按 2270.4s 判 not_passed)。
  // 音频与视频同族, 模块路径兼容 video/audio。
  const wantD = Number(task.attDuration) || 0;
  const durMatches = (d) => {
    const n = Number(d);
    if (!wantD) return true;                        // 无基准时长 → 不校验
    if (!isFinite(n) || n <= 0) return false;       // 还没拿到时长
    return Math.abs(n - wantD) <= Math.max(3, wantD * 0.03);
  };
  let vframe = null;
  let ownFrame = null;   // 元素自己的 frame(兜底: 时长拿不到时也比命中第一个播放器可靠)
  for (let i = 0; i < 40; i++) {
    await sleep(700);
    let cand = null;
    try { cand = await el.contentFrame(); } catch {}
    if (cand && /\/ananas\/modules\/(video|audio)\/index\.html/.test(cand.url())) {
      if (!ownFrame) ownFrame = cand;
      const st = await cand.evaluate(videoStateExpr()).catch(() => null);
      if (st && durMatches(st.d)) { vframe = cand; break; }
    }
    if (!vframe && !ownFrame) {
      // 兜底: 元素 frame 失效时, 按上报时长在已出现的播放器 frame 中匹配
      for (const f of page.frames()) {
        if (!/\/ananas\/modules\/(video|audio)\/index\.html/.test(f.url())) continue;
        const st = await f.evaluate(videoStateExpr()).catch(() => null);
        if (st && durMatches(st.d)) { vframe = f; break; }
      }
    }
  }
  if (!vframe) vframe = ownFrame;
  if (!vframe) throw new Error("点击后未出现视频/音频播放器 iframe");
  await vframe.waitForSelector("video, audio", { timeout: 30000 });
  return vframe;
}

function videoStateExpr() {
  return () => {
    const v = document.querySelector("video, audio");
    const p = window.player || window.videoPlayer || null;
    const num = (x) => (typeof x === "function" ? x.call(p) : x);
    let t = v ? v.currentTime : null, d = v ? v.duration : null;
    if (p) {
      try {
        if (t == null || !isFinite(t)) t = num(p.currentTime);
        if (d == null || !isFinite(d)) d = num(p.duration);
      } catch {}
    }
    return {
      t, d,
      paused: v ? v.paused : null,
      ended: v ? v.ended : null,
      rate: v ? v.playbackRate : null,
      ready: v ? v.readyState : null,
      popPlay: typeof window.popPlayState !== "undefined" ? window.popPlayState : null,
      popFn: typeof window.showPopIframe === "function",
    };
  };
}

// 弹题探测: 只认播放器内的 .ans-videoquiz。
// 不能把所有可见 iframe/浮层都当弹题: 播放器还有字幕桥、广告、人脸核验等 iframe,
// 误判会把正常播放暂停并索要一个无法作答的“题”。
async function detectCheckpoint(page, vframe) {
  let inPlayer = null;
  try {
    inPlayer = await vframe.evaluate(() => {
      const vis = (el) => {
        const r = el.getBoundingClientRect();
        const s = getComputedStyle(el);
        return r.width > 80 && r.height > 40 && s.display !== "none" && s.visibility !== "hidden" && Number(s.opacity) > 0.1;
      };
      const quiz = document.querySelector(".ans-videoquiz");
      if (!quiz || !vis(quiz)) return null;
      const qr = quiz.getBoundingClientRect();
      if (!(qr.bottom > 0 && qr.right > 0 && qr.top < window.innerHeight && qr.left < window.innerWidth)) return null;
      const titleEl = quiz.querySelector(".ans-videoquiz-title, .title");
      const opts = [...quiz.querySelectorAll(".ans-videoquiz-opt label, .ans-videoquiz-opt input")].map((el, i) => ({
        index: i,
        text: (el.innerText || el.value || "").trim(),
        tag: el.tagName,
      }));
      return {
        kind: "videoquiz",
        title: titleEl ? (titleEl.innerText || "").trim().slice(0, 500) : "",
        options: opts,
        submit: !!document.querySelector("#videoquiz-submit"),
        rawText: (quiz.innerText || "").slice(0, 800),
      };
    });
  } catch {}
  return inPlayer;
}

// 作答视频弹题: value 可为选项字母("A")/序号/选项文本/"对"/"错"
async function answerVideoQuiz(vframe, value) {
  const r = await vframe.evaluate((val) => {
    const quiz = document.querySelector(".ans-videoquiz");
    if (!quiz) return { ok: false, error: "弹题容器不存在" };
    const labels = [...quiz.querySelectorAll(".ans-videoquiz-opt label")];
    if (!labels.length) return { ok: false, error: "没有选项" };
    const texts = labels.map(l => (l.innerText || "").trim());
    const v = String(val || "").trim();
    let idx = -1;
    // 1) 字母/序号
    const letter = v.toUpperCase().charAt(0);
    if (/^[A-Z]$/.test(letter)) {
      idx = texts.findIndex(t => t.toUpperCase().startsWith(letter) || t.toUpperCase().includes(letter + "、") || t.toUpperCase().includes(letter + "."));
    }
    // 2) 数字序号(1-based)
    if (idx < 0 && /^\d+$/.test(v)) idx = parseInt(v, 10) - 1;
    // 3) 文本包含
    if (idx < 0) idx = texts.findIndex(t => t.includes(v));
    // 4) 判断题语义
    if (idx < 0) {
      const isTrue = /^(对|正确|true|right|a)$/i.test(v);
      const isFalse = /^(错|错误|false|wrong|b)$/i.test(v);
      if (isTrue) idx = texts.findIndex(t => /对|正确/.test(t));
      if (isFalse) idx = texts.findIndex(t => /错|错误/.test(t));
    }
    if (idx < 0 || idx >= labels.length) return { ok: false, error: `未匹配到选项: ${v}`, texts };
    labels[idx].click();
    const input = labels[idx].querySelector("input") || quiz.querySelector(`.ans-videoquiz-opt input:nth-of-type(${idx + 1})`);
    if (input && !input.checked) input.click();
    const btn = document.querySelector("#videoquiz-submit");
    if (btn) btn.click();
    return { ok: true, clicked: texts[idx], index: idx };
  }, value).catch(e => ({ ok: false, error: String(e) }));
  if (r.ok) {
    // 等弹层消失(模块会自动续播)
    for (let i = 0; i < 20; i++) {
      await sleep(500);
      const visible = await vframe.evaluate(() => {
        const q = document.querySelector(".ans-videoquiz");
        if (!q) return false;
        const b = q.getBoundingClientRect();
        return b.width > 80 && b.height > 40;
      }).catch(() => false);
      if (!visible) break;
    }
    await vframe.evaluate(() => { const v = document.querySelector("video, audio"); if (v) { v.playbackRate = 1; return v.play(); } }).catch(() => {});
  }
  return r;
}

async function pauseVideo(vframe) {
  try {
    await vframe.evaluate(() => {
      const v = document.querySelector("video, audio");
      if (v) v.pause();
    });
  } catch {}
}

async function readVideoState(vframe, tries = 5) {
  for (let i = 0; i < tries; i++) {
    const s = await vframe.evaluate(videoStateExpr()).catch(() => null);
    if (s && s.t != null) return s;
    await sleep(400);
  }
  return null;
}

// 播放一条视频, 直到 >=92% 或服务端确认通过
export async function playVideoTask(opts) {
  const { courseId, classId, cpi, knowledgeid, task, onState = () => {}, shouldStop = () => false, onCheckpoint = null } = opts;
  const page = await getPage();
  await openCards(page, { courseId, classId, cpi, knowledgeid });
  const vframe = await openVideoTask(page, task.jobid, task);
  const state0 = await readVideoState(vframe);
  if (!state0) throw new Error("播放器状态读取失败");
  onState({ phase: "player_loaded", duration: state0.d, ...state0 });

  // 点 video 起播(原生点击)
  try {
    const video = await vframe.$("video, audio");
    await video.scrollIntoViewIfNeeded().catch(() => {});
    await video.click({ position: { x: 120, y: 80 }, force: true });
  } catch {}
  await sleep(1200);
  let st = await readVideoState(vframe, 3);
  if (!st) throw new Error("点击播放后读取播放器状态失败");
  if (st.paused) {
    try { await vframe.evaluate(() => { const v = document.querySelector("video, audio"); if (v) { v.playbackRate = 1; return v.play(); } }); } catch {}
  }
  // 强制 1x(禁止快进/倍速)
  await vframe.evaluate(() => { const v = document.querySelector("video, audio"); if (v) v.playbackRate = 1; }).catch(() => {});

  const startedAt = Date.now();
  let lastReport = 0;
  let lastT = -1, stuckSince = Date.now();
  const duration = task.attDuration || st.d || 0;

  while (true) {
    if (shouldStop()) { await pauseVideo(vframe); return { status: "stopped" }; }
    await sleep(jitter(1800, 3200));
    st = await readVideoState(vframe, 2);
    if (!st) {
      // 播放器 iframe 消失(可能已跳转/关闭) → 以服务端为准
      const passed = await verify(courseId, classId, cpi, knowledgeid, task.jobid);
      return passed ? { status: "passed", t: lastT, duration } : { status: "error", error: "播放器 iframe 消失" };
    }
    const t = Number(st.t) || 0;
    const d = Number(st.d) || duration || 0;
    onState({ phase: "playing", t, d, paused: st.paused, rate: st.rate });

    // 驻点题/弹题探测
    const cp = await detectCheckpoint(page, vframe).catch(() => null);
    if (cp) {
      onState({ phase: "checkpoint_detected", checkpoint: cp });
      if (onCheckpoint) {
        const verdict = await onCheckpoint(cp, { answer: (v) => answerVideoQuiz(vframe, v) });
        if (verdict === false) return { status: "checkpoint_unhandled", checkpoint: cp, t, d };
        await sleep(1500);
        continue;
      }
      return { status: "checkpoint", checkpoint: cp, t, d };
    }

    // 完成判定: 92% 或 ended; 再等服务端心跳/状态
    if ((d > 0 && t / d >= 0.92) || st.ended) {
      onState({ phase: "reaching_end", t, d });
      // 等播放器发完最后一次心跳, 并轮询服务端 isPassed
      const deadline = Date.now() + 120000;
      let passed = null;
      while (Date.now() < deadline) {
        await sleep(jitter(8000, 12000));
        if (shouldStop()) { await pauseVideo(vframe); return { status: "stopped" }; }
        passed = await verify(courseId, classId, cpi, knowledgeid, task.jobid).catch(() => null);
        if (passed) break;
        const st2 = await readVideoState(vframe, 1);
        if (!st2) break;
      }
      if (passed) { await pauseVideo(vframe); return { status: "passed", t, d, duration }; }
      // 未通过但已到 92%: 继续播到结束再验一次
      if (!st.ended) continue;
      await pauseVideo(vframe);
      return { status: "not_passed", t, d, duration };
    }

    // 卡住检测(暂停/无进度) — 触发继续播放, 不拖动
    if (t <= lastT + 0.2) {
      if (Date.now() - stuckSince > 45000) {
        await vframe.evaluate(() => { const v = document.querySelector("video, audio"); if (v) { v.playbackRate = 1; return v.play(); } }).catch(() => {});
        stuckSince = Date.now();
      }
    } else { lastT = t; stuckSince = Date.now(); }

    if (Date.now() - startedAt > (duration ? duration * 1000 * 2.2 + 300000 : 3 * 3600 * 1000)) {
      await pauseVideo(vframe);
      return { status: "timeout", t, d, duration };
    }
  }
}

async function verify(courseId, classId, cpi, knowledgeid, jobid) {
  const { verifyTaskPassed } = await import("./chapters.mjs");
  return verifyTaskPassed({ courseId, classId, cpi, knowledgeid, jobid });
}

// ---------- 图书任务点 (insertbook) ----------
// 机制: 阅读器翻到 end 页时回调 /mooc-ans/job/book; timing 只是每页最少停留秒数。
// 阅读器跨域(readsvr-fanya), 无下一页按钮: 点击阅读器右半屏翻页; 页码读 innerbook 的 currpage。
async function findInnerbookFrame(page, jobid) {
  for (const f of page.frames()) {
    if (!/\/ananas\/modules\/innerbook\/index\.html/.test(f.url())) continue;
    const jid = await f.evaluate(() => {
      try { return window.frameElement && window.frameElement.getAttribute("jobid"); } catch { return null; }
    }).catch(() => null);
    if (String(jid) === String(jobid)) return f;
  }
  return null;
}

async function findBookReaderFrame(page, innerFrame) {
  // 优先按 frame 树: 任务书的 innerbook 内部子 frame(不依赖 readstyle/view 参数)
  const isDescendant = (f, ancestor) => {
    let p = f.parentFrame && f.parentFrame();
    while (p) { if (p === ancestor) return true; p = p.parentFrame && p.parentFrame(); }
    return false;
  };
  if (innerFrame) {
    for (let i = 0; i < 40; i++) {
      const candidates = page.frames().filter(x => isDescendant(x, innerFrame) && /(readsvr|resapi)\./.test(x.url()));
      const f = candidates.find(x => /readsvr-fanya\.sslibrary\.com/.test(x.url())) || candidates[0];
      if (f) return f;
      await sleep(500);
    }
  }
  // 兜底: 按 URL 特征找任务书阅读器
  for (let i = 0; i < 20; i++) {
    const f = page.frames().find(x => /readsvr-fanya\.sslibrary\.com/.test(x.url()) && (/[?&]view=3(?:&|$)/.test(x.url()) || /[?&]gopage=false(?:&|$)/.test(x.url())));
    if (f) return f;
    await sleep(500);
  }
  return null;
}

async function bookCurrPage(innerFrame, readerFrame) {
  if (!innerFrame) return 0;
  const p = await innerFrame.evaluate(() => {
    const c = window.currpage;
    if (c !== undefined && c !== null && c !== "") return parseInt(c, 10) || 0;
    const f = document.querySelector("#dopagechange");
    const m = f && f.src && f.src.match(/[?&]p=(\d+)/);
    return m ? parseInt(m[1], 10) : 0;
  }).catch(() => 0);
  if (p) return p;
  // 兜底: reader URL 的 cpage(部分 readstyle=4 页面初始不写 currpage)
  if (readerFrame) {
    const m = readerFrame.url().match(/[?&]cpage=(\d+)/);
    if (m) return parseInt(m[1], 10) || 0;
  }
  return 0;
}

async function flipBookNext(readerFrame) {
  const size = await readerFrame.evaluate(() => ({ w: window.innerWidth || 790, h: window.innerHeight || 965 })).catch(() => ({ w: 790, h: 965 }));
  const x = Math.max(30, Math.round(size.w * 0.82));
  const y = Math.max(30, Math.round(size.h * 0.5));
  try {
    await readerFrame.locator("body").click({ position: { x, y }, force: true, timeout: 8000 });
    return true;
  } catch {}
  // 兜底: 在阅读器内派发右半屏 MouseEvent(平台 click 处理器只用 pageX)
  try {
    await readerFrame.evaluate(({ x, y }) => {
      const el = document.querySelector(".reader") || document.body;
      const r = el.getBoundingClientRect();
      el.dispatchEvent(new MouseEvent("click", { bubbles: true, clientX: r.left + x, clientY: r.top + y, pageX: r.left + x, pageY: r.top + y }));
    }, { x, y });
    return true;
  } catch { return false; }
}

export async function readBookTask({ courseId, classId, cpi, knowledgeid, task, onState = () => {}, shouldStop = () => false }) {
  const page = await getPage();
  await openCards(page, { courseId, classId, cpi, knowledgeid });
  const end = Number(task.endPage) || 0;
  if (!end) throw new Error(`图书任务缺少 end 页 (jobid=${task.jobid})`);

  // 先点一下任务点区域(部分课程图书模块懒加载), 再等 innerbook 出现
  await page.evaluate((jid) => {
    const f = [...document.querySelectorAll("iframe[jobid]")].find(x => x.getAttribute("jobid") === jid);
    if (f) { f.scrollIntoView({ block: "center" }); f.click(); }
  }, String(task.jobid)).catch(() => {});

  // 确保任务书的 innerbook iframe 已加载
  let innerFrame = null, readerFrame = null;
  for (let i = 0; i < 30; i++) {
    innerFrame = await findInnerbookFrame(page, task.jobid);
    if (innerFrame) break;
    await sleep(700);
  }
  if (!innerFrame) throw new Error(`未找到 jobid=${task.jobid} 的 innerbook iframe`);

  readerFrame = await findBookReaderFrame(page, innerFrame);
  if (!readerFrame) throw new Error("图书阅读器 iframe 未出现 (readsvr/resapi)");

  let p = 0;
  for (let i = 0; i < 25; i++) {
    if (shouldStop()) return { status: "stopped", page: p, end };
    p = await bookCurrPage(innerFrame, readerFrame);
    if (p) break;
    await sleep(800);
  }
  if (!p) throw new Error("无法读取阅读器页码(currpage/#dopagechange)");
  onState({ phase: "reading", page: p, end });
  if (p >= end) {
    // 已在末页: 用平台自身的 book.jsp 桥触发一次 onchangepage(end)
    await triggerBookChangePage(innerFrame, end).catch(() => {});
  }

  const timing = Math.max(3, Number(task.timing) || 10);
  let lastFlipAt = 0;
  let stalls = 0;
  while (p < end) {
    if (shouldStop()) return { status: "stopped", page: p, end };
    if (lastFlipAt) {
      const wait = lastFlipAt + timing * 1000 + 1200 - Date.now();
      if (wait > 0) await sleep(wait);
    } else {
      await sleep(2500);
    }
    const ok = await flipBookNext(readerFrame);
    lastFlipAt = Date.now();
    if (!ok) { stalls++; } else { stalls = 0; }
    let np = p;
    for (let k = 0; k < 10; k++) {
      await sleep(400);
      np = await bookCurrPage(innerFrame, readerFrame);
      if (np > p) break;
    }
    if (np > p) {
      p = np;
      onState({ phase: "reading", page: p, end });
    } else {
      onState({ phase: "reading_stall", page: p, end });
      if (stalls >= 6) return { status: "error", error: `翻页未生效, 停在 p=${p}/${end}`, page: p, end };
    }
  }

  // 到末页后服务端上报 + greenligth, 轮询任务点状态
  for (let i = 0; i < 15; i++) {
    await sleep(4000);
    if (shouldStop()) return { status: "stopped", page: p, end };
    const domPassed = await page.evaluate((jid) => {
      const f = [...document.querySelectorAll("iframe[jobid]")].find(x => x.getAttribute("jobid") === jid);
      if (!f) return false;
      const wrap = f.closest(".ans-job-icon") || f.parentElement;
      if (!wrap) return false;
      const icon = wrap.querySelector(".ans-job-icon");
      return wrap.className.includes("ans-job-finished") || (icon && icon.getAttribute("aria-label") === "任务点已完成");
    }, String(task.jobid)).catch(() => false);
    if (domPassed) return { status: "passed", page: p, end, timing, via: "dom" };
    const passed = await verify(courseId, classId, cpi, knowledgeid, task.jobid).catch(() => null);
    if (passed) return { status: "passed", page: p, end, timing };
  }
  return { status: "not_passed", page: p, end, timing };
}

async function triggerBookChangePage(innerFrame, p) {
  await innerFrame.evaluate((page) => {
    const f = document.createElement("iframe");
    f.style.display = "none";
    f.src = `https://mooc1.chaoxing.com/ananas/book.jsp?f=changepage&p=${page}&t=5&time=${Date.now()}`;
    document.body.appendChild(f);
  }, p);
}

// 联调探针: 打开任务点并读播放器状态, 不做完整播放
export async function probeVideoTask({ courseId, classId, cpi, knowledgeid, task, play = true }) {
  const page = await getPage();
  await openCards(page, { courseId, classId, cpi, knowledgeid });
  const vframe = await openVideoTask(page, task.jobid, task);
  if (play) {
    try {
      const video = await vframe.$("video, audio");
      await video.scrollIntoViewIfNeeded().catch(() => {});
      await video.click({ position: { x: 120, y: 80 }, force: true });
    } catch {}
    await sleep(1500);
    await vframe.evaluate(() => { const v = document.querySelector("video, audio"); if (v) { v.playbackRate = 1; return v.play(); } }).catch(() => {});
  }
  await sleep(3000);
  const states = [];
  for (let i = 0; i < 3; i++) {
    states.push(await vframe.evaluate(videoStateExpr()).catch(e => ({ error: String(e) })));
    await sleep(2000);
  }
  const domDone = await page.evaluate((jid) => {
    const frames = [...document.querySelectorAll("iframe.ans-attach-online, iframe.ans-module")];
    for (const f of frames) {
      let d = {};
      try { d = JSON.parse(f.getAttribute("data") || "{}"); } catch {}
      if (String(d.jobid || d._jobid || "") !== jid) continue;
      const wrap = f.closest(".ans-job-icon") || f.parentElement;
      return { aria: wrap && wrap.querySelector(".ans-job-icon") ? wrap.querySelector(".ans-job-icon").getAttribute("aria-label") : "", finished: wrap ? wrap.className.includes("ans-job-finished") : false };
    }
    return null;
  }, String(task.jobid)).catch(() => null);
  return { frameUrl: vframe.url(), states, domDone, browser: browserState() };
}

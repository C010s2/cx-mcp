/**
 * chapters.mjs — 章节任务点协议 (纯 HTTP 部分)
 *
 * 已定案事实:
 *  - 任务清单: GET mooc1/mooc-ans/knowledge/cards?clazzid&courseid&knowledgeid&num=0&ut=s&cpi&mooc2=1
 *    页面内 `mArg = {...}`; attachments[] 每项 type=video/document/workid,
 *    含 jobid/objectId/mid/isPassed/attDuration/playTime/otherInfo, 文档带 jtoken,
 *    测验(workid)带 property.workid(md5) + enc。
 *  - 文档任务: GET mooc-ans/job/document?jobid&knowledgeid&courseid&clazzid&jtoken&checkMicroTopic&microTopicId
 *    打开即完成(与页面 Ext.Ajax 同步调用一致)。
 *  - 章节测验: /mooc-ans/api/work?... → 302 workHandle/handle → 302 work/doHomeWorkNew
 *    与作业同一套作答页/提交端点 addStudentWorkNewWeb。
 *  - 视频: 必须真实播放(浏览器), 心跳由播放器发出; 本模块只管枚举与完成校验。
 */
import {
  httpText, httpReq, humanPause, cxSleep, HOSTS,
  ensureLogin, parseQuestions, TYPE_NAMES,
} from "./client.mjs";
import { makeFontDecoder } from "./fontdecode.mjs";

const CARDS = (courseId, classId, cpi, knowledgeid) =>
  `${HOSTS.mooc1}/mooc-ans/knowledge/cards?clazzid=${classId}&courseid=${courseId}&knowledgeid=${knowledgeid}&num=0&ut=s&cpi=${cpi}&mooc2=1`;

// ---------- 章节树 ----------
// 链路: stucoursemiddle → 壳页(含 oldenc) → mooc-ans/mycourse/studentcourse?courseId&clazzid&enc={oldenc}
//       返回 HTML, 每个二级小节是 <a href='...studentstudy?chapterId=<kid>...' aria-label="1.2 标题">
export async function listChapters({ courseId, classId, cpi }) {
  const _gate = await ensureLogin();
  if (_gate) return _gate;
  const s1 = await httpText(`${HOSTS.mooc1}/mooc-ans/visit/stucoursemiddle?courseid=${courseId}&clazzid=${classId}&cpi=${cpi}&v=2&ismooc2=1`, { redirect: "manual" });
  const shellUrl = s1.location && s1.location.startsWith("http") ? s1.location : s1.location ? HOSTS.shell + s1.location : "";
  if (!shellUrl) throw new Error(`stucoursemiddle 未返回壳页地址 (status=${s1.status})`);
  const shell = await httpText(shellUrl, { referer: `${HOSTS.i}/` });
  const oldenc = (shell.text.match(/id="oldenc"[^>]*value="([0-9a-f]{32})"/) || [])[1]
    || (shell.text.match(/id="enc"[^>]*value="([0-9a-f]{32})"/) || [])[1]
    || (shellUrl.match(/[?&]enc=([0-9a-f]{32})/) || [])[1] || "";
  if (!oldenc) throw new Error("壳页未解析到 oldenc/enc");
  await humanPause();
  const sc = await httpText(`${HOSTS.mooc1}/mooc-ans/mycourse/studentcourse?courseId=${courseId}&clazzid=${classId}&enc=${oldenc}`, {
    referer: `${HOSTS.mooc1}/mycourse/studentstudy`,
  });
  if (sc.status !== 200 || sc.text.length < 2000) throw new Error(`studentcourse HTTP ${sc.status} len=${sc.text.length}`);
  const chapters = parseStudentCourse(sc.text);
  return { courseId, classId, cpi, enc: oldenc, count: chapters.length, chapters };
}

export function parseStudentCourse(html) {
  const out = [];
  const seen = new Set();
  // 格式一: 每个小节入口 a 标签: href 带 chapterId, 内部含 chapterNumber/articlename
  const re = /<a\b[^>]*href=["']([^"']*studentstudy\?chapterId=(\d+)[^"']*)["'][^>]*>([\s\S]*?)<\/a>/g;
  let m;
  while ((m = re.exec(html))) {
    const kid = m[2];
    if (seen.has(kid)) continue;
    const href = m[1].replace(/&amp;/g, "&");
    const inner = m[3];
    const num = stripTags((inner.match(/class="chapterNumber"[^>]*>([\s\S]*?)<\/span>/) || [])[1] || "");
    const title = stripTags(
      (inner.match(/class="articlename"[^>]*>([\s\S]*?)<\/span>/) || [])[1]
      || (inner.match(/class="articlename"[^>]*title="([^"]*)"/) || [])[1]
      || inner
    );
    seen.add(kid);
    out.push({ knowledgeid: kid, number: num, title, label: [num, title].filter(Boolean).join(" "), href });
  }
  // 格式二: 新版章节树用 <div class="chapter_item" id="cur<kid>" onclick="toOld('courseId', 'kid', 'classId',0)" title="...">
  if (!out.length) {
    const re2 = /<div\b[^>]*class="[^"]*chapter_item[^"]*"[^>]*>/g;
    while ((m = re2.exec(html))) {
      const tag = m[0];
      const idInTag = (tag.match(/id="cur(\d+)"/) || [])[1] || "";
      const old = tag.match(/onclick="toOld\('(\d+)',\s*'(\d+)',\s*'(\d+)'/);
      const kid = old ? old[2] : idInTag;
      if (!kid || seen.has(kid)) continue;
      const title = unescapeHtml((tag.match(/title="([^"]*)"/) || [])[1] || "");
      seen.add(kid);
      out.push({ knowledgeid: kid, number: "", title, label: title, href: "" });
    }
  }
  return out;
}

// ---------- mArg 解析 ----------
function extractBalanced(s, start) {
  let depth = 0, inStr = false, esc = false;
  for (let i = start; i < s.length; i++) {
    const c = s[i];
    if (inStr) {
      if (esc) esc = false;
      else if (c === String.fromCharCode(92)) esc = true;
      else if (c === '"') inStr = false;
    } else {
      if (c === '"') inStr = true;
      else if (c === "{") depth++;
      else if (c === "}") { depth--; if (depth === 0) return s.slice(start, i + 1); }
    }
  }
  return null;
}

export function parseMArg(html) {
  // 页面先有 mArg = ""; 再在 IIFE 里 mArg = {...}; 可能有多处赋值, 优先取含 attachments 的那个
  const re = /mArg\s*=\s*(\{)/g;
  const positions = [];
  let m;
  while ((m = re.exec(html))) positions.push(m.index + m[0].length - 1);
  if (!positions.length) return null;
  let lastObj = null, emptyObj = null;
  for (const start of positions) {
    const raw = extractBalanced(html, start);
    if (!raw) continue;
    try {
      const obj = JSON.parse(raw);
      lastObj = obj;
      if (obj && Array.isArray(obj.attachments)) {
        if (obj.attachments.length) return obj;
        emptyObj = obj;
      }
    } catch {}
  }
  return emptyObj || lastObj;
}

function taskType(a) {
  if (a.type === "video" || a.type === "audio" || (a.property || {}).module === "insertaudio") return "video";
  if (a.type === "document") return "document";
  if (a.type === "workid" || a.type === "work" || a.type === "exam") return "work";
  if ((a.property || {}).module === "insertbook") return "book";
  return a.type || "other";
}

export async function fetchCards({ courseId, classId, cpi, knowledgeid }) {
  // 限速: 连续枚举章节/任务点时避免触发反爬
  await cardsPace();
  const r = await httpText(CARDS(courseId, classId, cpi, knowledgeid), {
    referer: `${HOSTS.mooc1}/mycourse/studentstudy?courseId=${courseId}&clazzid=${classId}&cpi=${cpi}&chapterId=${knowledgeid}`,
  });
  const mArg = parseMArg(r.text);
  if (!mArg) {
    // 空章节: 服务端直接回「暂无内容/暂无任务点」的壳页(无 iframe / 无 mArg), 不是解析失败。
    // 返回 empty 标记, 让上层得到 tasks:[] 而不是误导性的 mArg 解析错误。
    if (/暂无内容|暂无任务点|暂无章节内容|该章节无内容|本章节暂无|没有任务点/.test(r.text)) {
      return { html: r.text, mArg: null, empty: true };
    }
    throw new Error(`knowledge/cards 未解析到 mArg (status=${r.status}, len=${r.text.length})`);
  }
  return { html: r.text, mArg };
}

let _lastCardsAt = 0;
async function cardsPace() {
  const wait = (1800 + Math.random() * 2200) - (Date.now() - _lastCardsAt);
  if (wait > 0) await cxSleep(wait);
  _lastCardsAt = Date.now();
}

export async function listChapterTasks({ courseId, classId, cpi, knowledgeid }) {
  const _gate = await ensureLogin();
  if (_gate) return _gate;
  const fc = await fetchCards({ courseId, classId, cpi, knowledgeid });
  const mArg = fc.mArg || { attachments: [], defaults: {} };
  const d = mArg.defaults || {};
  const tasks = (mArg.attachments || []).map((a, i) => {
    const p = a.property || {};
    const type = taskType(a);
    const activeJob = a.job === true;   // 完成后服务端会移除 job 字段
    // 完成判定: 视频看 isPassed; 文档/测验完成后 job 字段消失
    const passed = type === "video" ? (a.isPassed === true || !activeJob) : !activeJob;
    return {
      index: i,
      type,
      name: p.name || p.title || p.bookname || (a.type === "video" ? "视频" : a.type === "document" ? "文档" : a.type === "workid" ? "测验" : ""),
      module: p.module || "",
      jobid: a.jobid || "",
      objectId: a.objectId || a.objectid || p.objectid || "",
      mid: a.mid || p.mid || "",
      isPassed: passed,
      job: activeJob,          // 只有 job:true 才是待完成任务点
      playTime: a.playTime,
      attDuration: a.attDuration,
      jumpTimePoints: Array.isArray(a.jumpTimePointList) ? a.jumpTimePointList : [],
      topicList: Array.isArray(a.topicList) ? a.topicList : [],
      hasVideoQuiz: !!(Array.isArray(a.topicList) && a.topicList.length) || !!(Array.isArray(a.jumpTimePointList) && a.jumpTimePointList.length),
      faceCaptures: Array.isArray(a.randomFaceCaptureTimeList) ? a.randomFaceCaptureTimeList : [],
      enc: a.enc || "",
      jtoken: a.jtoken || "",
      otherInfo: a.otherInfo || "",
      workid: p.workid || "",
      worktype: p.worktype || "",
      startPage: p.start ? Number(p.start) : undefined,
      endPage: p.end ? Number(p.end) : undefined,
      timing: p.timing ? Number(p.timing) : undefined,
      readurl: p.readurl || "",
      pdgurl: p.pdgurl || "",
      bookname: p.bookname || "",
      ktoken: d.ktoken || "",
      _raw: undefined,
    };
  });
  return {
    knowledgeid,
    chapterName: mArg.knowledgename || "",
    courseName: mArg.coursename || "",
    empty: !!fc.empty,
    defaults: {
      courseid: d.courseid || courseId,
      clazzId: d.clazzId || classId,
      cpi: d.cpi || cpi,
      ktoken: d.ktoken || "",
      reportUrl: d.reportUrl || "",
      initdataUrl: d.initdataUrl || "",
      mtEnc: d.mtEnc || "",
      qnenc: d.qnenc || "",
      defenc: d.defenc || "",
    },
    tasks,
    unfinished: tasks.filter(t => t.job && !t.isPassed),
  };
}

// 重新拉 mArg 校验某个 jobid 是否已完成
export async function verifyTaskPassed({ courseId, classId, cpi, knowledgeid, jobid }) {
  const { mArg } = await fetchCards({ courseId, classId, cpi, knowledgeid });
  if (!mArg) return null;
  const a = (mArg.attachments || []).find(x => String(x.jobid) === String(jobid));
  if (!a) return null;
  const type = taskType(a);
  const activeJob = a.job === true;
  return type === "video" ? (a.isPassed === true || !activeJob) : !activeJob;
}

// ---------- 文档任务(打开即完成) ----------
export async function completeDocumentTask({ courseId, classId, cpi, knowledgeid, task }) {
  const _gate = await ensureLogin();
  if (_gate) return _gate;
  if (!task.jtoken) throw new Error(`文档任务缺少 jtoken (jobid=${task.jobid})`);
  const u = `${HOSTS.mooc1}/mooc-ans/job/document?jobid=${encodeURIComponent(task.jobid)}&knowledgeid=${knowledgeid}` +
    `&courseid=${courseId}&clazzid=${classId}&jtoken=${task.jtoken}` +
    `&checkMicroTopic=${task.worktype === "workB" ? 1 : 0}&microTopicId=0&courseEngineInfo=false`;
  const r = await httpText(u, { referer: CARDS(courseId, classId, cpi, knowledgeid) });
  let apiOk = false, apiMsg = "";
  try {
    const j = JSON.parse(r.text);
    apiMsg = j.msg || "";
    apiOk = j.status === true || /成功|success/i.test(apiMsg);
  } catch {}
  await cxSleep(700 + Math.floor(Math.random() * 900));
  let passed = null;
  for (let i = 0; i < 4; i++) {
    passed = await verifyTaskPassed({ courseId, classId, cpi, knowledgeid, jobid: task.jobid }).catch(() => null);
    if (passed) break;
    await cxSleep(1200);
  }
  return { jobid: task.jobid, name: task.name, httpStatus: r.status, response: r.text.slice(0, 300), apiOk, passed: !!(passed || apiOk) };
}

// ---------- 章节测验(workid) ----------
function workApiUrl({ courseId, classId, cpi, knowledgeid, task }) {
  const q = new URLSearchParams({
    api: "1",
    workId: task.workid,
    jobid: task.jobid,
    originJobId: task.jobid,
    needRedirect: "true",
    skipHeader: "true",
    knowledgeid,
    ktoken: task.ktoken || "",
    cpi,
    ut: "s",
    clazzId: classId,
    type: "",
    enc: task.enc,
    utenc: "undefined",
    mooc2: "1",
    courseid: courseId,
  });
  return `${HOSTS.mooc1}/mooc-ans/api/work?${q.toString()}`;
}

// 连续跟随 302, 直到拿到 doHomeWorkNew 页面
export async function resolveChapterWork({ courseId, classId, cpi, knowledgeid, task }) {
  const _gate = await ensureLogin();
  if (_gate) return _gate;
  let url = workApiUrl({ courseId, classId, cpi, knowledgeid, task });
  let referer = CARDS(courseId, classId, cpi, knowledgeid);
  let pageUrl = "";
  for (let hop = 0; hop < 5; hop++) {
    const r = await httpText(url, { redirect: "manual", referer });
    if (r.location) {
      url = r.location.startsWith("http") ? r.location : new URL(r.location, url).href;
      referer = url;
      await humanPause();
      continue;
    }
    pageUrl = url;
    break;
  }
  if (!pageUrl || !/work\/doHomeWorkNew/.test(pageUrl)) {
    throw new Error(`章节测验未跳到 doHomeWorkNew (最后 URL=${String(pageUrl || url).slice(0, 200)})`);
  }
  const page = await httpText(pageUrl, { referer: referer, mode: "navigate" });
  const html = page.text;
  const workId = (pageUrl.match(/[?&]workId=(\d+)/) || [])[1] || "";
  const answerId = (pageUrl.match(/[?&]workAnswerId=(\d+)/) || [])[1] || (html.match(/id="workAnswerId"[^>]*value="(\d+)"/) || [])[1] || "";
  const tokens = {
    standardEnc: (html.match(/id="standardEnc"[^>]*value="([0-9a-f]{32})"/) || [])[1] || "",
    encWork: (html.match(/id="enc_work"[^>]*value="([0-9a-f]{32})"/) || [])[1] || "",
    totalQuestionNum: (html.match(/name="totalQuestionNum"[^>]*value="([0-9a-f]{32})"/) || html.match(/totalQuestionNum=([0-9a-f]{32})/) || [])[1] || "",
  };
  const formAction = (html.match(/<form[^>]*id="form1"[^>]*action="([^"]+)"/) || html.match(/<form[^>]*action="(addStudentWorkNewWeb[^"]*)"/) || [])[1] || "";
  const questions = parseCeyanQuestions(html);
  return { pageUrl, html, workId, answerId, tokens, formAction, questions };
}

// 新版测验页(ceyan) DOM: div.singleQuesId id=question<qid> + li[qid][qtype] + span[data=A]
export function parseCeyanQuestions(html) {
  const questions = [];
  const re = /<div[^>]*class="([^"]*QuesId[^"]*)"[^>]*id="question(\d+)"[^>]*>/g;
  const marks = [];
  let m;
  while ((m = re.exec(html))) marks.push({ cls: m[1], qid: m[2], start: m.index, bodyStart: re.lastIndex });
  for (let i = 0; i < marks.length; i++) {
    const mk = marks[i];
    const end = i + 1 < marks.length ? marks[i + 1].start : html.length;
    const b = html.slice(mk.bodyStart, end);
    const type = parseInt((b.match(new RegExp(`id="answertype${mk.qid}"[^>]*value="(\\d+)"`)) || b.match(new RegExp(`name="answertype${mk.qid}"[^>]*value="(\\d+)"`)) || [])[1] || "0", 10);
    const titleBlock = (b.match(/<div class="Zy_TItle clearfix">([\s\S]*?)<\/div>\s*(?:<div class="clearfix">|<ul)/) || [])[1] || b.slice(0, 1800);
    const stem = stripTags(titleBlock).replace(/^【[^】]+】\s*/, "");
    const options = [];
    for (const li of b.matchAll(/<li[^>]*qid="\d+"[^>]*qtype="\d+"[^>]*>/g)) {
      const tag = li[0];
      const tail = b.slice(li.index + tag.length, li.index + tag.length + 800);
      const dataVal = (tail.match(/class="num_option[^"]*"[^>]*data="([^"]*)"/) || tag.match(/data="([^"]*)"/) || [])[1] || "";
      const key = (tag.match(/aria-label='([A-Z])/) || tag.match(/aria-label="([A-Z])/) || [])[1] || "";
      const text = stripTags((tail.match(/<p>([\s\S]*?)<\/p>/) || tail.match(/<a[^>]*>([\s\S]*?)<\/a>/) || [])[1] || "").replace(/^[A-Z]\s*/, "");
      options.push({ key: key || (type === 3 ? text : ""), text, value: dataVal, ...(type === 3 ? {} : {}) });
    }
    const blanks = parseInt((b.match(new RegExp(`name="tiankongsize${mk.qid}"[^>]*value="(\\d+)"`)) || [])[1] || "0", 10);
    questions.push({
      qid: mk.qid,
      type,
      typeName: TYPE_NAMES[type] || `type${type}`,
      stem,
      options: options.length ? options : undefined,
      blanks: blanks || undefined,
    });
  }
  // 旧版 dowork 页兜底
  if (!questions.length) {
    const fallback = parseQuestions(html);
    return decodeQuestions(fallback, html);
  }
  return decodeQuestions(questions, html);
}

function decodeQuestions(questions, html) {
  const font = makeFontDecoder(html);
  if (!font.glyphs) return questions;
  for (const q of questions) {
    q.stem = font.decode(q.stem || "");
    if (q.options) q.options = q.options.map(o => ({ ...o, text: font.decode(o.text || "") }));
  }
  return questions;
}

function stripTags(html) {
  return String(html)
    .replace(/<style[\s\S]*?<\/style>/gi, "").replace(/<script[\s\S]*?<\/script>/gi, "")
    .replace(/<br\s*\/?>/gi, "\n").replace(/<\/(p|div|li|tr|h\d)>/gi, "\n")
    .replace(/<[^>]+>/g, "").replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .replace(/[ \t]+/g, " ").replace(/\n{3,}/g, "\n\n").trim();
}

function unescapeHtml(s) {
  return String(s).replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">");
}

// 读取章节测验题目(只读)
export async function getChapterQuiz({ courseId, classId, cpi, knowledgeid, task }) {
  const _gate = await ensureLogin();
  if (_gate) return _gate;
  const w = await resolveChapterWork({ courseId, classId, cpi, knowledgeid, task });
  return {
    knowledgeid,
    task: { name: task.name, jobid: task.jobid, workid: task.workid, enc: task.enc },
    workId: w.workId,
    answerId: w.answerId,
    pageUrl: w.pageUrl,
    tokens: w.tokens,
    submittable: !!(w.workId && w.answerId && w.tokens.encWork && w.tokens.totalQuestionNum),
    questionCount: w.questions.length,
    questions: w.questions,
    answerFormat: {
      单选: "单个大写字母, 如 'A'",
      多选: "字母升序连写, 如 'ABD'",
      判断: "'true' 或 'false'(也接受 Right/Wrong/对/错, 会自动归一)",
      填空: "JSON数组字符串(每空一项): '[\"答案1\",\"答案2\"]'",
      简答及其它富文本: "HTML 字符串",
    },
  };
}

function encForm(s) { return encodeURIComponent(s).replace(/%20/g, "+"); }

// 章节测验答案归一化: 判断=true/false; 多选=字母升序; 单选=大写字母
function normalizeAnswer(q, v) {
  const s = String(v ?? "");
  if (q.type === 3) {
    const t = s.trim().toLowerCase();
    if (["true", "right", "对", "正确", "a", "1"].includes(t)) return "true";
    if (["false", "wrong", "错", "错误", "b", "0"].includes(t)) return "false";
    return t;
  }
  if (q.type === 1) return s.toUpperCase().replace(/[^A-Z]/g, "").split("").sort().join("");
  if (q.type === 0) return s.trim().toUpperCase();
  return s;
}

// 人类作答节奏: 每题按题干+选项长度停留, 不固定
function readingDelay(q) {
  const chars = (q.stem || "").length + (q.options || []).reduce((n, o) => n + (o.text || "").length, 0);
  const base = Math.min(9000, 1600 + chars * 18);
  const jitter = 0.7 + Math.random() * 0.8;
  return Math.round(base * jitter);
}

export async function submitChapterQuiz({ courseId, classId, cpi, knowledgeid, task, answers, dryRun = false, pacing = true, pyFlag = "" }) {
  const _gate = await ensureLogin();
  if (_gate) return _gate;
  const w = await resolveChapterWork({ courseId, classId, cpi, knowledgeid, task });
  if (!w.formAction) throw new Error("章节测验页未解析到 form1 action");
  const qids = w.questions.map(q => q.qid);
  const missing = qids.filter(q => !(q in answers));
  const extra = Object.keys(answers).filter(q => !qids.includes(q));

  // 表单隐藏域(与浏览器 form1.serialize() 同源)
  const fields = new Map();
  for (const m of w.html.matchAll(/<input[^>]*type="hidden"[^>]*>/g)) {
    const tag = m[0];
    const name = (tag.match(/name="([^"]+)"/) || [])[1];
    if (!name || /^answer\d+$/.test(name)) continue;   // answer<qid> 由 answers 覆盖
    const value = (tag.match(/value="([^"]*)"/) || [])[1] || "";
    fields.set(name, value);
  }
  fields.set("pyFlag", String(pyFlag));
  fields.set("answerwqbid", qids.join(",") + ",");
  for (const q of w.questions) {
    fields.set(`answertype${q.qid}`, String(q.type));
    const v = answers[q.qid];
    if (v === undefined) continue;
    if (q.type === 2 || q.type === 9 || q.type === 10) {
      let arr = null;
      try { arr = typeof v === "string" ? JSON.parse(v) : v; } catch {}
      if (Array.isArray(arr)) {
        const n = q.blanks || arr.length;
        fields.set(`tiankongsize${q.qid}`, String(n));
        for (let i = 0; i < n; i++) fields.set(`answerEditor${q.qid}${i + 1}`, String(arr[i] ?? ""));
        continue;
      }
    }
    fields.set(`answer${q.qid}`, normalizeAnswer(q, v));
  }
  const body = [...fields.entries()].map(([k, v]) => `${encForm(k)}=${encForm(v)}`).join("&");
  const baseAction = w.formAction.startsWith("http") ? w.formAction : new URL(w.formAction, w.pageUrl).href;
  const action = `${baseAction}${baseAction.includes("?") ? "&" : "?"}ua=pc&formType=post&saveStatus=1&version=1`;

  const result = {
    qids, missing, extra, bodyLength: body.length,
    warnings: [
      ...(missing.length ? [`未提供答案的题: ${missing.join(",")}`] : []),
      ...(extra.length ? [`多余的qid(将被忽略): ${extra.join(",")}`] : []),
    ],
  };
  if (dryRun) return { ...result, dryRun: true, action, bodyPreview: body.length > 2500 ? body.slice(0, 2500) + "…" : body };

  // 每题阅读/作答停顿(提交前累计), 模拟人节奏
  if (pacing) {
    for (const q of w.questions) await cxSleep(readingDelay(q));
    await humanPause();
  }

  const res = await httpReq(action, { method: "POST", body, referer: w.pageUrl });
  const txt = await res.text();
  let resp;
  try { resp = JSON.parse(txt); } catch { resp = { raw: txt.slice(0, 500) }; }
  let passed = null;
  try { passed = await verifyTaskPassed({ courseId, classId, cpi, knowledgeid, jobid: task.jobid }); } catch {}
  return {
    ...result,
    submitted: true,
    httpStatus: res.status,
    serverResponse: resp,
    success: !!(resp && (resp.status || /success/i.test(resp.msg || ""))),
    taskPassed: passed,
    nextHint: resp && resp.url ? `服务端跳转: ${resp.url}` : "",
  };
}

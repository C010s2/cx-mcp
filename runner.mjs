/**
 * runner.mjs — 章节任务串行执行器 (视频真实播放 / 文档打开 / 测验停下等 AI 作答)
 *
 * 约束: 同一时间只允许一个 job; 严格按 attachments 顺序, 不跳过未完成任务;
 * 视频一律 1x 真实播放, 不并行、不快进; 每个任务之间随机停顿。
 */
import { listChapterTasks, completeDocumentTask, getChapterQuiz, verifyTaskPassed } from "./chapters.mjs";
import { playVideoTask, readBookTask, browserState } from "./browser.mjs";

let JOB = null;
let SEQ = 0;
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const jitter = (a, b) => a + Math.floor(Math.random() * (b - a + 1));

export function chapterJobStatus() {
  if (!JOB) return { active: false, browser: browserState() };
  return {
    active: JOB.status === "running" || JOB.status === "waiting_quiz" || JOB.status === "waiting_checkpoint",
    jobId: JOB.id,
    status: JOB.status,
    chapter: { knowledgeid: JOB.knowledgeid, name: JOB.chapterName },
    seq: JOB.seq,
    current: JOB.current ? {
      index: JOB.current.index,
      count: JOB.tasks.length,
      type: JOB.current.task.type,
      name: JOB.current.task.name,
      phase: JOB.current.phase,
      t: JOB.current.t,
      d: JOB.current.d,
      page: JOB.current.page,
      end: JOB.current.end,
      paused: JOB.current.paused,
    } : null,
    done: JOB.done,
    pending: JOB.tasks.filter(t => t.job && !t.isPassed).length,
    quiz: JOB.quiz || undefined,
    checkpoint: JOB.checkpoint || undefined,
    error: JOB.error || undefined,
    log: JOB.log.slice(-40),
    startedAt: JOB.startedAt,
    updatedAt: JOB.updatedAt,
    browser: browserState(),
  };
}

export function stopChapterJob() {
  if (!JOB) return { stopped: false, note: "没有进行中的 job" };
  JOB.stopRequested = true;
  if (["running", "waiting_quiz", "waiting_checkpoint"].includes(JOB.status)) JOB.status = "stopped";
  JOB.updatedAt = Date.now();
  return { stopped: true, jobId: JOB.id, status: JOB.status };
}

function log(text) {
  if (!JOB) return;
  JOB.log.push({ at: new Date().toISOString(), text });
  JOB.updatedAt = Date.now();
}

// 开始(或继续)一个章节的串行任务; 返回快照, 后台继续跑
export async function startChapterJob({ courseId, classId, cpi, knowledgeid, types }) {
  if (JOB && (JOB.status === "running" || JOB.status === "waiting_quiz" || JOB.status === "waiting_checkpoint")) {
    return { alreadyRunning: true, ...chapterJobStatus() };
  }
  const listed = await listChapterTasks({ courseId, classId, cpi, knowledgeid });
  if (listed && listed.error) return listed;
  const wanted = types && types.length ? new Set(types) : null;
  const tasks = listed.tasks.map(t => ({ ...t }));
  const runnable = tasks.filter(t => t.job && !t.isPassed && (!wanted || wanted.has(t.type)));

  JOB = {
    id: `ch${++SEQ}-${Date.now().toString(36)}`,
    seq: 0,
    status: "running",
    courseId, classId, cpi, knowledgeid,
    chapterName: listed.chapterName,
    tasks,
    typesFilter: wanted,
    done: [],
    log: [],
    current: null,
    quiz: null,
    checkpoint: null,
    stopRequested: false,
    startedAt: Date.now(),
    updatedAt: Date.now(),
  };
  log(`开始: ${listed.chapterName || knowledgeid}, 未完成任务 ${runnable.length}/${tasks.length} (${runnable.map(t => t.type).join(",") || "无"})`);

  runJob().catch(e => {
    if (JOB) { JOB.status = "error"; JOB.error = String(e).slice(0, 500); JOB.updatedAt = Date.now(); }
  });
  return { started: true, ...chapterJobStatus() };
}

async function runJob() {
  const job = JOB;
  for (let i = 0; i < job.tasks.length; i++) {
    if (job.stopRequested) { job.status = "stopped"; return; }
    const task = job.tasks[i];
    if (!task.job || task.isPassed) continue;
    if (job.typesFilter && !job.typesFilter.has(task.type)) continue;
    job.seq = i;
    job.current = { index: i, task, phase: "starting", t: null, d: null };
    job.updatedAt = Date.now();

    if (task.type === "video") {
      log(`[${i + 1}/${job.tasks.length}] 视频开始: ${task.name} (${task.attDuration || "?"}s)`);
      const res = await playVideoTask({
        courseId: job.courseId, classId: job.classId, cpi: job.cpi, knowledgeid: job.knowledgeid, task,
        shouldStop: () => job.stopRequested,
        onCheckpoint: async (cp, actions) => {
          job.status = "waiting_checkpoint";
          job.checkpoint = cp;
          job.checkpointActions = actions;
          job.updatedAt = Date.now();
          log(`视频弹题: ${cp.title || cp.rawText || "(无题面)"} — 等待作答`);
          await Promise.race([
            new Promise(res => { job.checkpointResolver = res; }),
            (async () => { while (!job.stopRequested) await sleep(1000); })(),
          ]);
          job.checkpointResolver = null;
          job.status = "running";
          job.checkpoint = null;
          job.checkpointActions = null;
          job.updatedAt = Date.now();
          return true;
        },
        onState: (s) => {
          if (!job.current) return;
          if (s.phase) job.current.phase = s.phase;
          if (s.t != null) job.current.t = Math.round(s.t);
          if (s.d != null) job.current.d = Math.round(s.d);
          if (s.paused != null) job.current.paused = s.paused;
          if (s.checkpoint) job.checkpoint = s.checkpoint;
          job.updatedAt = Date.now();
        },
      });
      if (job.stopRequested) { job.status = "stopped"; return; }
      if (res.status === "passed") {
        task.isPassed = true;
        job.done.push({ jobid: task.jobid, name: task.name, type: task.type, result: "passed", t: res.t, d: res.d });
        log(`视频完成: ${task.name}`);
      } else if (res.status === "checkpoint") {
        job.status = "waiting_checkpoint";
        job.checkpoint = res.checkpoint;
        log(`视频出现驻点题, 已暂停等待处理: ${task.name}`);
        return; // 由外部处理后 resume
      } else {
        job.status = "error";
        job.error = `视频未完成: ${task.name} → ${res.status}${res.error ? " " + res.error : ""} (t=${res.t || 0}/${res.d || task.attDuration || 0})`;
        log(job.error);
        return;
      }
      await sleep(jitter(2500, 6000));
    } else if (task.type === "book") {
      job.current.phase = "reading";
      job.current.page = 0;
      job.current.end = task.endPage || 0;
      log(`[${i + 1}/${job.tasks.length}] 图书开始: ${task.bookname || task.name} (1-${task.endPage || "?"} 页, 每页至少 ${task.timing || 10}s)`);
      const res = await readBookTask({
        courseId: job.courseId, classId: job.classId, cpi: job.cpi, knowledgeid: job.knowledgeid, task,
        shouldStop: () => job.stopRequested,
        onState: (s) => {
          if (!job.current) return;
          if (s.phase) job.current.phase = s.phase;
          if (s.page != null) job.current.page = s.page;
          if (s.end != null) job.current.end = s.end;
          job.updatedAt = Date.now();
        },
      });
      if (job.stopRequested) { job.status = "stopped"; return; }
      if (res.status === "passed") {
        task.isPassed = true;
        job.done.push({ jobid: task.jobid, name: task.name, type: task.type, result: "passed", page: res.page, end: res.end });
        log(`图书完成: ${task.bookname || task.name} (到第 ${res.page} 页)`);
      } else {
        job.status = "error";
        job.error = `图书未完成: ${task.bookname || task.name} → ${res.status}${res.error ? " " + res.error : ""} (p=${res.page || 0}/${res.end || task.endPage || "?"})`;
        log(job.error);
        return;
      }
      await sleep(jitter(2000, 4500));
    } else if (task.type === "document") {
      job.current.phase = "document";
      const r = await completeDocumentTask({ ...job, task });
      if (r && r.error) { job.status = "error"; job.error = JSON.stringify(r).slice(0, 400); return; }
      if (r.passed) {
        task.isPassed = true;
        job.done.push({ jobid: task.jobid, name: task.name, type: task.type, result: "passed" });
        log(`文档完成: ${task.name}`);
      } else {
        job.status = "error";
        job.error = `文档上报后仍未通过: ${task.name} (${String(r.response || "").slice(0, 120)})`;
        log(job.error);
        return;
      }
      await sleep(jitter(2000, 5000));
    } else if (task.type === "work") {
      // 测验: 取题后停下, 交给调用方 AI 作答
      try {
        const quiz = await getChapterQuiz({ courseId: job.courseId, classId: job.classId, cpi: job.cpi, knowledgeid: job.knowledgeid, task });
        if (quiz && quiz.error) { job.status = "error"; job.error = JSON.stringify(quiz).slice(0, 300); return; }
        job.status = "waiting_quiz";
        job.quiz = {
          jobid: task.jobid,
          name: task.name,
          knowledgeid: job.knowledgeid,
          workId: quiz.workId,
          answerId: quiz.answerId,
          questionCount: quiz.questionCount,
          questions: quiz.questions,
          answerFormat: quiz.answerFormat,
          hint: "调用 cx_submit_chapter_quiz 提交答案(answers 为 qid→值); 交卷后调用 cx_chapter_run 继续剩余任务",
        };
        log(`测验待作答: ${task.name} (${quiz.questionCount} 题)`);
        return;
      } catch (e) {
        job.status = "error";
        job.error = `测验打开失败: ${String(e).slice(0, 300)}`;
        return;
      }
    } else {
      job.status = "error";
      job.error = `遇到未支持的任务点类型: ${task.type}/${task.module || "-"} (${task.name}) — 已停止, 未跳过`;
      log(job.error);
      return;
    }
  }
  job.status = "done";
  job.current = null;
  job.updatedAt = Date.now();
  log("本章未完成任务已按顺序处理完毕");
}

// 驻点题作答: value=选项字母/序号/文本/对错
export async function answerCheckpoint(value) {
  if (!JOB || JOB.status !== "waiting_checkpoint" || !JOB.checkpointActions) {
    return { ok: false, error: "当前没有等待作答的弹题", status: JOB ? JOB.status : "none" };
  }
  const r = await JOB.checkpointActions.answer(value);
  JOB.lastCheckpointAnswer = { at: Date.now(), value, ...r };
  if (r && r.ok) {
    const resolve = JOB.checkpointResolver;
    JOB.checkpointResolver = null;
    if (resolve) resolve();
  }
  return r;
}

// 驻点题处理完后调用: 唤醒当前视频循环(不能另起 runJob, 否则会和旧循环并发播放)
export async function resumeChapterJob() {
  if (!JOB) return { resumed: false, note: "没有 job" };
  if (JOB.status !== "waiting_checkpoint") return { resumed: false, status: JOB.status };
  const resolve = JOB.checkpointResolver;
  if (!resolve) return { resumed: false, status: JOB.status, note: "没有待唤醒的播放循环; 如需重试请重新 cx_run_chapter" };
  JOB.checkpointResolver = null;
  JOB.status = "running";
  JOB.checkpoint = null;
  JOB.checkpointActions = null;
  JOB.updatedAt = Date.now();
  resolve();
  return { resumed: true };
}

// 测验交卷后调用: 根据任务是否已通过决定是否继续
export async function notifyQuizSubmitted(jobid) {
  if (!JOB || JOB.status !== "waiting_quiz") return { resumed: false };
  if (JOB.quiz && String(JOB.quiz.jobid) !== String(jobid)) return { resumed: false, note: "jobid 不匹配" };
  let passed = null;
  for (let i = 0; i < 5; i++) {
    passed = await verifyTaskPassed({
      courseId: JOB.courseId, classId: JOB.classId, cpi: JOB.cpi, knowledgeid: JOB.knowledgeid, jobid,
    }).catch(() => null);
    if (passed) break;
    await sleep(1500);
  }
  if (!passed) return { resumed: false, passed, note: "服务端尚未标记该测验完成" };
  const task = JOB.tasks.find(t => String(t.jobid) === String(jobid));
  if (task) task.isPassed = true;
  JOB.done.push({ jobid, name: JOB.quiz && JOB.quiz.name, type: "work", result: "passed" });
  JOB.quiz = null;
  JOB.status = "running";
  JOB.stopRequested = false;
  runJob().catch(e => { JOB.status = "error"; JOB.error = String(e).slice(0, 400); });
  return { resumed: true, passed: true };
}

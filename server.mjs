#!/usr/bin/env node
/**
 * cx-mcp — xxt 作业协议 MCP 服务器 (stdio)
 *
 * 协议事实（逆向定案）:
 *  - 全链路无前端签名: enc/standardEnc/enc_work/totalQuestionNum 均为服务端渲染令牌,
 *    按会话逐跳抓取(对同一作业跨会话稳定,可缓存)。
 *  - 提交: POST /mooc-ans/work/addStudentWorkNewWeb, 17字段, pyFlag 3=提交 1=暂存,
 *    需头 X-Requested-With: XMLHttpRequest; 响应声明 text/html 实为 JSON。
 *  - answer<qid> 取值: 单选="A"; 多选="ABD"(升序连写); 判断="Right"/"Wrong";
 *    简答/富文本(type 4/5/6/7/8/18)=HTML 字符串。
 *
 * 登录态: cookies.json {"cookie": "...", "ua": "登录浏览器的UA", ...}
 *         或环境变量 CX_COOKIES(整段cookie字符串)。
 *         两条获取路径: cx_login(浏览器登录, 自动抓cookie+UA) / cx_set_cookies(agent自行交付)。
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import * as cx from "./client.mjs";
import * as ch from "./chapters.mjs";
import * as runner from "./runner.mjs";
import { closeBrowser } from "./browser.mjs";
import { loginStart, loginStatus, loginCancel } from "./login.mjs";

const server = new McpServer(
  { name: "cx-mcp", version: "0.4.1" },
  { instructions:
    "xxt 作业/章节工具。作业流程: cx_list_courses 选课 → cx_list_homework 看作业 → " +
    "cx_get_homework 拿题目(cx_submit 所需的全部字段都会返回) → 由你(调用方AI)写答案 → " +
    "cx_submit_homework 提交。answer 值格式: 单选单个大写字母; 多选字母升序连写; " +
    "判断 Right/Wrong(章节测验用 true/false); 填空见 get 返回的说明; 简答/富文本=HTML。提交会用 pyFlag=3 真实交卷, " +
    "拿不准时先 dryRun:true 看将发送的请求体。" +
    "章节任务流程: cx_list_chapters → cx_list_chapter_tasks 看任务点 → cx_run_chapter 后台串行执行" +
    "(文档打开即完成; 视频用无头浏览器 1x 真实播放, 绝不快进/并行; 图书按每页停留时间翻到末页) → cx_chapter_status 轮询进度。" +
    "遇到测验任务会停下并返回题目: 你写完答案后调 cx_submit_chapter_quiz, 交卷成功后会自动继续剩余任务。" +
    "视频中途若弹出驻点题会暂停并返回题面, 用 cx_chapter_checkpoint_answer 作答后自动续播。" +
    "资料: cx_list_materials 看目录, cx_download_materials 递归下载到本地。登录: 未登录时业务工具返回 {error:'NOT_LOGGED_IN',...}。恢复方式二选一: " +
    "① cx_login_start 启动本机浏览器登录(无账密则用户在窗口里扫码/登录), cx_login_status 轮询, " +
    "成功后 cookie+UA 自动保存; ② 你自行获取 Cookie 后 cx_set_cookies 交付(建议带 userAgent)。" },
);

server.registerTool("cx_login_start", {
  title: "浏览器登录",
  description: "拉起本机 Chrome/Edge 打开登录页完成登录。username/password 可选(给了会自动填; 验证码/滑块由用户在弹出的窗口里手动处理); 都不给则窗口等用户扫码或手动登录。成功后自动抓取全部 cookie(含 HttpOnly)和该浏览器的 UA 存盘。本调用立即返回, 用 cx_login_status 轮询结果。",
  inputSchema: {
    username: z.string().optional().describe("登录账号(手机号/学号)"),
    password: z.string().optional().describe("登录密码"),
    headless: z.boolean().default(false).describe("无头模式(有验证码/扫码时不建议)"),
  },
}, async (a) => text(await loginStart(a)));

server.registerTool("cx_login_status", {
  title: "登录进度",
  description: "查询浏览器登录流程状态: idle/running/success/failed/timeout/cancelled。running 时提示用户到弹出的浏览器窗口完成验证码或扫码。",
  inputSchema: {},
}, async () => text(loginStatus()));

server.registerTool("cx_login_cancel", {
  title: "取消登录",
  description: "关闭登录浏览器并取消进行中的登录流程。",
  inputSchema: {},
}, async () => text(await loginCancel()));

server.registerTool("cx_set_cookies", {
  title: "设置登录 Cookie",
  description: "交付登录态(备选路径, 推荐用 cx_login_start)。cookie 为浏览器请求头里的整段 Cookie 字符串(需含 UID/_uid/vc3/uf/_d; vc3 是 HttpOnly, 只能从请求头或能读 HttpOnly 的自动化 cookie API 获取)。userAgent 强烈建议同时提供(Cookie 来源浏览器的 UA), 客户端会用它发请求保持指纹一致。保存后当场验证有效性。",
  inputSchema: {
    cookie: z.string().min(20).describe("整段 Cookie 请求头字符串"),
    userAgent: z.string().optional().describe("该 Cookie 来源浏览器的 User-Agent"),
  },
}, async ({ cookie, userAgent }) => {
  const r = await cx.setCookies(cookie, userAgent);
  const chk = await cx.checkLogin();
  return text({ ...r, verified: chk.loggedIn, check: chk });
});

server.registerTool("cx_check_login", {
  title: "检查登录态",
  description: "验证 Cookie 是否有效。有效返回 loggedIn:true；无效返回 loggedIn:false 及 NOT_LOGGED_IN 引导(需要什么 Cookie、怎么交付)。",
  inputSchema: {},
}, async () => {
  const chk = await cx.checkLogin();
  if (chk.loggedIn) return text({ loggedIn: true, ...chk });
  if (chk.antispider) {
    return text({
      error: "ANTISPIDER_VERIFY",
      message: chk.message || "触发站点反爬验证，本次检查未通过。",
      verifyUrl: chk.verifyUrl || "https://mooc1.chaoxing.com/antispiderShowVerify.ac",
      what_to_do: ["暂停自动请求，不要高频重试", "在浏览器完成人机验证或等待几分钟", "验证后重新交付 Cookie 再检查"],
    });
  }
  return text(cx.notLoggedInPayload(chk));
});

server.registerTool("cx_list_courses", {
  title: "列出课程",
  description: "返回全部课程: courseId/classId/cpi/课程名/教师。后续作业接口都需要这三个 id。",
  inputSchema: {},
}, async () => text(await cx.listCourses()));

server.registerTool("cx_list_homework", {
  title: "列出课程作业",
  description: "返回某门课的全部作业: workId/answerId/enc/标题/状态(待作答/待批阅/已完成)。enc 是会话令牌, 直接透传给 cx_get_homework。",
  inputSchema: {
    courseId: z.string().describe("课程 id"),
    classId: z.string().describe("班级 id"),
    cpi: z.string().describe("cpi (课程列表里带的第三个 id)"),
  },
}, async (a) => text(await cx.listHomework(a)));

server.registerTool("cx_get_homework", {
  title: "读作业题目",
  description: "打开作业作答页, 返回: 题目列表(题干/题型/选项/题干附件attachments/题干图片stemImages/已有答案)、提交所需的全部令牌(standardEnc/enc_work/totalQuestionNum)、以及每题 answer<qid> 的填写格式要求。题干附件用 cx_get_attachment_download 拿下载地址。只读, 不提交。",
  inputSchema: {
    courseId: z.string(), classId: z.string(), cpi: z.string(),
    workId: z.string().describe("作业 id (workRelationId)"),
    answerId: z.string().describe("作答 id (workAnswerId)"),
    enc: z.string().describe("列表页带来的该条作业 enc"),
  },
}, async (a) => text(await cx.getHomework(a)));

server.registerTool("cx_get_attachment_download", {
  title: "附件下载地址",
  description: "按 objectid 解析附件(题目给的文件)的下载 URL 与元信息(filename/size)。下载 URL 是带签名的直链, 用任意 HTTP 客户端即可下载。",
  inputSchema: { objectid: z.string().describe("附件 objectid (32位hex, 题目 attachments 里带的)") },
}, async ({ objectid }) => text(await cx.attachmentInfo(objectid)));

server.registerTool("cx_upload_attachment", {
  title: "上传作业附件/图片",
  description: "上传本地文件作为作业答案的附件或图片(zip/doc/pdf/图片等), 返回 objectid、url 和 answerHtml —— 把 answerHtml 原样拼进该题 answer<qid> 的 HTML 里再提交即可。图片类扩展名自动用 <img>, 其它用附件 iframe。",
  inputSchema: {
    courseId: z.string(), classId: z.string(), cpi: z.string(),
    workId: z.string(), answerId: z.string(), enc: z.string(),
    filePath: z.string().describe("本地文件绝对路径"),
  },
}, async (a) => text(await cx.uploadAttachment(a)));


server.registerTool("cx_list_materials", {
  title: "列出课程资料",
  description: "列出课程「资料」模块的内容(默认根层; 可指定 folderName/folderId 进入某个文件夹): 文件夹列表 + 文件列表(id/名称/类型/objectId/是否可下载)。",
  inputSchema: {
    courseId: z.string(), classId: z.string(), cpi: z.string(),
    folderName: z.string().optional().describe("文件夹名(模糊匹配)"),
    folderId: z.string().optional().describe("文件夹 id(优先)"),
  },
}, async (a) => text(await cx.listMaterials(a)));

server.registerTool("cx_download_materials", {
  title: "下载课程资料",
  description: "把课程资料下载到本地。默认下载所有非空文件夹(递归含子文件夹); 指定 folderName/folderId 则只下该文件夹。保持文件夹层级结构, 文件名自动补扩展名。返回下载清单与失败列表。",
  inputSchema: {
    courseId: z.string(), classId: z.string(), cpi: z.string(),
    destDir: z.string().describe("本地保存目录(绝对路径)"),
    folderName: z.string().optional().describe("只下载该文件夹(模糊匹配)"),
    folderId: z.string().optional().describe("只下载该文件夹 by id"),
    includeRootFiles: z.boolean().default(false).describe("是否也下载根层散文件"),
    onlyRootFiles: z.boolean().default(false).describe("只下载根层散文件(不碰文件夹)"),
    maxFiles: z.number().default(500).describe("单次下载文件数上限(防误操作)"),
  },
}, async (a) => text(await cx.downloadMaterials(a)));

server.registerTool("cx_list_chapters", {
  title: "列出课程章节",
  description: "返回课程全部小节(knowledgeid/编号/标题)。后续 cx_list_chapter_tasks / cx_run_chapter 用它。",
  inputSchema: { courseId: z.string(), classId: z.string(), cpi: z.string() },
}, async (a) => text(await ch.listChapters(a)));

server.registerTool("cx_list_chapter_tasks", {
  title: "列出章节任务点",
  description: "列出某小节全部任务点: 类型(video/document/work/book)、名称、jobid、是否已完成、视频时长、图书页码、测验 workid。只读。",
  inputSchema: {
    courseId: z.string(), classId: z.string(), cpi: z.string(),
    knowledgeid: z.string().describe("小节 id(cx_list_chapters 返回)"),
  },
}, async (a) => text(await ch.listChapterTasks(a)));

server.registerTool("cx_run_chapter", {
  title: "串行执行章节任务",
  description: "按任务点顺序串行执行(不会跳过未完成任务): 文档打开即完成; 视频用本机无头 Chrome/Edge 1x 真实播放(不并行、不快进、不拖拽); 图书按教师设置的每页停留时间翻到末页; 遇到测验任务会停下返回题目。本调用立即返回 job 快照, 用 cx_chapter_status 轮询。注意: 会真实产生学习记录与完成状态。",
  inputSchema: {
    courseId: z.string(), classId: z.string(), cpi: z.string(),
    knowledgeid: z.string(),
    types: z.array(z.enum(["video", "document", "work", "book"])).optional().describe("只做指定类型(默认全部)"),
  },
}, async (a) => text(await runner.startChapterJob(a)));

server.registerTool("cx_chapter_status", {
  title: "章节任务进度",
  description: "查询当前 job: 状态(running/waiting_quiz/waiting_checkpoint/done/error/stopped)、当前任务、视频进度(t/d)、已完成列表、待答测验题目、日志。",
  inputSchema: {},
}, async () => text(runner.chapterJobStatus()));

server.registerTool("cx_chapter_stop", {
  title: "停止章节任务",
  description: "停止当前 job(不会关闭浏览器)。",
  inputSchema: {},
}, async () => text(runner.stopChapterJob()));

server.registerTool("cx_get_chapter_quiz", {
  title: "读取章节测验题目",
  description: "读取章节测验(workid 任务)的题目与令牌(只读)。jobid 可省略: 该章节只有一个测验时自动选。",
  inputSchema: {
    courseId: z.string(), classId: z.string(), cpi: z.string(), knowledgeid: z.string(),
    jobid: z.string().optional().describe("任务点 jobid(work-<md5>); 省略则取该章唯一测验"),
  },
}, async (a) => {
  const picked = await pickWorkTask(a);
  if (picked.error) return text(picked);
  return text(await ch.getChapterQuiz({ ...a, task: picked.task }));
});

server.registerTool("cx_submit_chapter_quiz", {
  title: "提交章节测验",
  description: "提交章节测验答案(真实交卷)。answers 为 qid→值: 单选='A'; 多选='ABD'升序; 判断='true'|'false'(也接受 Right/Wrong/对/错); 填空=JSON数组; 简答=HTML。提交前会按每题题干长度做不固定停顿(pacing)。成功后自动继续 cx_run_chapter 的剩余任务。拿不准先 dryRun:true。",
  inputSchema: {
    courseId: z.string(), classId: z.string(), cpi: z.string(), knowledgeid: z.string(),
    jobid: z.string().optional().describe("任务点 jobid; 省略则取该章唯一测验"),
    answers: z.record(z.string(), z.string()).describe("qid → answer 值"),
    dryRun: z.boolean().default(false),
    pacing: z.boolean().default(true).describe("按题面长度模拟作答停顿"),
    pyFlag: z.string().optional().describe("提交标志, 默认空串(章节测验实测为空; 作业才是3)"),
  },
}, async (a) => {
  const picked = await pickWorkTask(a);
  if (picked.error) return text(picked);
  const r = await ch.submitChapterQuiz({ ...a, task: picked.task, answers: a.answers, dryRun: a.dryRun, pacing: a.pacing, pyFlag: a.pyFlag ?? "" });
  const resume = !a.dryRun && r && (r.taskPassed || r.success) ? await runner.notifyQuizSubmitted(picked.task.jobid) : undefined;
  return text({ ...r, jobResume: resume });
});

server.registerTool("cx_chapter_checkpoint_answer", {
  title: "回答视频弹题",
  description: "视频播放中弹出驻点题时(状态 waiting_checkpoint), 用本工具作答。answer 可为选项字母('A')、序号、选项文本或判断题('对'/'错')。作答成功后视频自动续播。",
  inputSchema: {
    answer: z.string().describe("选项字母/序号/文本/对错"),
  },
}, async ({ answer }) => text(await runner.answerCheckpoint(answer)));

server.registerTool("cx_chapter_resume", {
  title: "继续章节任务",
  description: "驻点题处理完/手动暂停后, 继续当前 job 的播放与剩余任务。",
  inputSchema: {},
}, async () => text(await runner.resumeChapterJob()));

server.registerTool("cx_close_browser", {
  title: "关闭无头浏览器",
  description: "关闭章节任务使用的无头浏览器, 释放资源。有 job 在跑时需先 cx_chapter_stop。",
  inputSchema: {},
}, async () => {
  const st = runner.chapterJobStatus();
  if (st.active) return text({ error: "JOB_RUNNING", message: "先 cx_chapter_stop 停止当前 job 再关闭浏览器", status: st.status });
  await closeBrowser();
  return text({ closed: true });
});

async function pickWorkTask(a) {
  const listed = await ch.listChapterTasks(a);
  if (listed && listed.error) return { error: listed.error };
  const works = (listed.tasks || []).filter(t => t.type === "work");
  if (!works.length) return { error: "该章节没有测验任务", tasks: (listed.tasks || []).map(t => ({ type: t.type, name: t.name })) };
  let task;
  if (a.jobid) {
    task = works.find(t => t.jobid === a.jobid || t.workid === a.jobid || t.jobid === `work-${a.jobid}`);
  } else if (works.length === 1) {
    task = works[0];
  }
  if (!task) return { error: "未匹配到测验任务", available: works.map(t => ({ jobid: t.jobid, workid: t.workid, name: t.name, isPassed: t.isPassed })) };
  return { task };
}

server.registerTool("cx_submit_homework", {
  title: "提交作业",
  description: "提交作业(pyFlag=3 真实交卷)。answers 为 {qid: answer值}。取值: 单选='A'; 多选='ABD'升序连写; 判断='Right'|'Wrong'; 简答/富文本=HTML。会先重取令牌再提交。建议先 dryRun:true 检查请求体。",
  inputSchema: {
    courseId: z.string(), classId: z.string(), cpi: z.string(),
    workId: z.string(), answerId: z.string(), enc: z.string(),
    answers: z.record(z.string(), z.string()).describe("qid → answer 值"),
    dryRun: z.boolean().default(false).describe("true=只生成请求体不发送"),
  },
}, async (a) => text(await cx.submitHomework(a)));

function text(v) {
  return { content: [{ type: "text", text: typeof v === "string" ? v : JSON.stringify(v, null, 2) }] };
}

const transport = new StdioServerTransport();
await server.connect(transport);
console.error("[cx-mcp] stdio server started");

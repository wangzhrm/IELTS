'use strict';



const BASE_URL = 'https://api.deepseek.com';

const DEFAULT_MODEL = process.env.DEEPSEEK_MODEL || 'deepseek-flash';

// 出题（文字→HTML）用快速文本模型：实测同一提示词下 qwen-flash ~12s 且完整度与旗舰一致，

// 而 qwen3-vl-plus ~32s 极易撞 32s 超时。可用 QWEN_HTML_MODEL 覆盖切回任意模型。

const HTML_MODEL = process.env.DEEPSEEK_HTML_MODEL || 'deepseek-flash';



function extractJson(text) {

  let cleaned = String(text || '').trim();

  if (cleaned.startsWith('```')) cleaned = cleaned.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');

  try { return JSON.parse(cleaned); } catch (_) {}

  const first = cleaned.indexOf('{');

  const last = cleaned.lastIndexOf('}');

  if (first >= 0 && last > first) {

    try { return JSON.parse(cleaned.slice(first, last + 1)); } catch (_) {}

  }

  throw new Error('AI 返回的 JSON 无法解析：' + cleaned.slice(0, 300));

}



async function callQwen(messages, { model, maxTokens = 8000, temperature = 0.2, jsonMode = true, timeoutMs = 0 } = {}) {

  const apiKey = process.env.DEEPSEEK_API_KEY;

  if (!apiKey) throw new Error('云函数未配置 DEEPSEEK_API_KEY');

  const payload = {

    model: model || process.env.DEEPSEEK_MODEL || DEFAULT_MODEL,

    messages, temperature, max_tokens: maxTokens, thinking: { type: 'disabled' }

  };

  if (jsonMode) {
    // DeepSeek requires the word "json" in the prompt for json_object mode.
    if (!messages.some(m => /json/i.test(JSON.stringify(m && m.content || '')))) {
      messages = [{ role: 'system', content: 'Output a valid JSON object only.' }].concat(messages);
    }
    payload.response_format = { type: 'json_object' };
  }

  const opts = {

    method: 'POST',

    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` }

  };

  const url = `${BASE_URL}/chat/completions`;

  const controller = timeoutMs > 0 ? new AbortController() : null;

  const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;

  const fetchOpts = controller ? { ...opts, signal: controller.signal } : opts;

  try {

    let response = await fetch(url, { ...fetchOpts, body: JSON.stringify(payload) });

    if (response.status === 400 && jsonMode) {

      delete payload.response_format;

      response = await fetch(url, { ...fetchOpts, body: JSON.stringify(payload) });

    }

    const text = await response.text();

    if (!response.ok) throw new Error(`DeepSeek API 请求失败 (${response.status}): ${text.slice(0, 400)}`);

    const data = JSON.parse(text);

    const content = data?.choices?.[0]?.message?.content;

    if (!content) throw new Error('DeepSeek API 返回内容为空');

    return jsonMode ? extractJson(content) : content;

  } finally {

    if (timer) clearTimeout(timer);

  }

}



function hashPassword(password) {

  const crypto = require('crypto');

  const salt = crypto.randomBytes(16).toString('hex');

  const hash = crypto.createHash('sha256').update(salt + String(password)).digest('hex');

  return `${salt}:${hash}`;

}



function verifyPassword(password, stored) {

  const crypto = require('crypto');

  try {

    const [salt, hash] = String(stored).split(':');

    const candidate = crypto.createHash('sha256').update(salt + String(password)).digest('hex');

    return candidate === hash;

  } catch (_) { return false; }

}



function newToken() {

  return require('crypto').randomBytes(32).toString('hex');

}



const TEACHER_TOKEN_TTL_MS = 12 * 60 * 60 * 1000;



async function createTeacherSession(username) {

  const token = newToken();

  const expiresAt = new Date(Date.now() + TEACHER_TOKEN_TTL_MS).toISOString();

  await setSettingJson('teacher_session:' + token, {

    role: 'teacher', username: String(username || ''),

    createdAt: new Date().toISOString(), expiresAt

  });

  return { token, username, expiresAt };

}



async function verifyTeacherSession(token) {

  const raw = await getSettingValue('teacher_session:' + String(token || ''));

  if (!raw) throw new Error('请先登录老师账号');

  let session;

  try { session = JSON.parse(raw); } catch (_) { throw new Error('登录状态损坏，请重新登录'); }

  if (session.expiresAt && new Date(session.expiresAt).getTime() < Date.now()) {

    throw new Error('登录已过期，请重新登录');

  }

  return session.username || 'teacher';

}



const TEACHER_ONLY_ACTIONS = new Set([

  'seed.demo', 'bootstrap', 'settings.get', 'settings.set',

  'admin.username', 'admin.password',

  'students.list', 'students.add', 'students.update', 'students.delete',

  'catalog.get', 'catalog.init', 'category.add', 'category.rename', 'category.delete',

  'volume.add', 'volume.rename', 'volume.delete', 'test.add', 'test.rename', 'test.delete',

  'test.get', 'test.save', 'html.get', 'html.save', 'html.clear',

  'ai.editHtml', 'ai.findOnlineMatches', 'ai.generateAnswers', 'ai.uploadChunk', 'ai.runUploaded',

  'ai.parsePdf', 'ai.parsePdfBatch', 'ai.parsePdfHtml', 'ai.locateImages', 'ai.grade',

  'answers.get', 'answers.save', 'ai.generateHtmlAnswers', 'exam.create',

  'grading.attempts', 'grading.detail', 'grading.save',

  'grading.exams', 'grading.examDetail', 'grading.attemptDetail', 'grading.saveToken', 'grading.reactivate',

  'progress.data', 'progress.save', 'paper.save', 'paper.update', 'paper.delete',

  'structure.save', 'structure.delete', 'structure.saveQuestions',

  'submission.save'

]);



function bandFor(score, total) {

  if (!total) return 0;

  const scaled = Math.round((score / total) * 40);

  const table = [[39,9],[37,8.5],[35,8],[33,7.5],[30,7],[27,6.5],[23,6],[19,5.5],[15,5],[13,4.5],[10,4],[8,3.5],[6,3],[4,2.5],[2,2],[1,1],[0,0]];

  return table.find(([min]) => scaled >= min)[1];

}



function normalizeAnswer(value) {

  const clean = v => String(v ?? '').trim().toLowerCase().replace(/[.,;:!?"'“”‘’]/g, '').replace(/\s+/g, ' ');

  if (Array.isArray(value)) return value.map(clean).sort();

  return clean(value);

}



function answersEqual(q, studentValue, correctValue) {

  if (correctValue === undefined || correctValue === null || correctValue === '') return false;

  if (Array.isArray(correctValue) || Array.isArray(studentValue)) {

    const a = normalizeAnswer(studentValue);

    const b = normalizeAnswer(correctValue);

    const arrA = Array.isArray(a) ? a : [a];

    const arrB = Array.isArray(b) ? b : [b];

    return arrA.length === arrB.length && arrA.every((v, i) => v === arrB[i]);

  }

  const accept = String(correctValue).split('|').map(normalizeAnswer);

  const student = normalizeAnswer(studentValue);

  if (accept.includes(student)) return true;

  const strip = s => s.replace(/^(a|an|the)\s+/, '');

  return accept.some(a => strip(a) === strip(student));

}



function validateContent(content) {

  if (!content || typeof content !== 'object') throw new Error('题库内容格式不正确');

  if (!Array.isArray(content.passages)) throw new Error('缺少 passages');

  if (!Array.isArray(content.questions)) throw new Error('缺少 questions');

  content.instructions ||= 'You should spend about 20 minutes on each passage.';

  content.timeLimitMinutes = 60;

  content.images ||= [];

  content.sections ||= [];

  while (content.passages.length < 3) {

    const n = content.passages.length + 1;

    content.passages.push({ id: `p${n}`, title: `Reading Passage ${n}`, html: '' });

  }

  content.questions.forEach((q, i) => {

    q.id ||= `q${i + 1}`;

    q.number = Number(q.number) || i + 1;

    q.type ||= 'completion';

    q.prompt ||= '';

    q.passageId ||= content.passages[0]?.id || 'p1';

    q.options = Array.isArray(q.options) ? q.options : [];

    q.answer = Array.isArray(q.answer) ? q.answer : (q.answer ? [q.answer] : []);

    q.wordLimit = q.wordLimit ? Number(q.wordLimit) : null;

    q.maxAnswers = q.maxAnswers ? Number(q.maxAnswers) : null;

  });

  return content;

}



async function aiParsePdf(pages, files = []) {

  if (!Array.isArray(pages) || !pages.length) throw new Error('没有收到 PDF 页面');

  const fileInfo = Array.isArray(files) ? files : [];

  const fileCount = fileInfo.length || new Set(pages.map(p => p.file).filter(Boolean)).size || 1;

  const imageDescriptors = pages.flatMap(pg => (pg.images || []).map((img, i) => ({

    marker: `[[IMAGE:${img.index || i + 1}]]`, file: pg.file || '', page: pg.page,

    pdfPage: pg.pdfPage || pg.page, nearText: img.nearText || ''

  })));

  let textPayload = pages.map(pg => {

    const label = pg.file ? `File ${pg.fileIndex || 1}: ${pg.file} | PDF Page ${pg.pdfPage || pg.page} | Global Page ${pg.page}` : `Page ${pg.page}`;

    return `=== ${label} ===\n${pg.text || ''}`;

  }).join('\n\n').slice(0, 120000);

  textPayload = sanitizeSourceText(textPayload);

  const multiNote = fileCount > 1

    ? `这些页面来自 ${fileCount} 个 PDF 文件，它们共同组成一套完整的 IELTS Academic Reading Test。请按文件顺序和页码顺序合并识别，输出恰好 3 篇 Reading Passage，并把所有题目汇总成这一套试卷，通常共 40 题。不要按文件分别输出多套试卷，不要重复题目。`

    : '请按页码顺序提取，输出一套 IELTS Academic Reading Test。';

  const content = [

    { type: 'text', text: `请从雅思阅读 PDF 中提取完整结构化题库。\n\n${multiNote}\n\n文件清单：\n${JSON.stringify(fileInfo)}\n\n文字层：\n${textPayload}\n\n图片清单（必须在文章 HTML 中用对应 marker 原样插入到正确位置，且每个 marker 只使用一次）：\n${JSON.stringify(imageDescriptors)}\n\n请严格输出 JSON：\n{\n  "title":"试卷标题",\n  "instructions":"指导语",\n  "passages":[{"id":"p1","title":"Reading Passage 1","page":1,"html":"段落 HTML，插图处写 [[IMAGE:n]]"},{"id":"p2","title":"Reading Passage 2","page":2,"html":"..."},{"id":"p3","title":"Reading Passage 3","page":3,"html":"..."}],\n  "sections":[{"id":"s1","passageId":"p1","instruction":"Questions 1-5","questionIds":["q1"]}],\n  "questions":[{"id":"q1","number":1,"type":"mcq|multiple|tfng|ynng|matching|completion|short-answer|diagram","passageId":"p1","prompt":"题干","context":"","options":["A ...","B ..."],"wordLimit":2,"maxAnswers":2,"answer":[]}],\n  "images":[]\n}\n题型规则：True/False/Not Given 用 tfng；Yes/No/Not Given 用 ynng；标题匹配、段落匹配、句子结尾匹配、人名匹配用 matching；摘要/笔记/图表/流程填空用 completion 或 diagram；简答题用 short-answer；单选 mcq；多选 multiple。每个空格/判断句/匹配项都必须是独立题目并有唯一 number。不要遗漏任何题目；题号从 q1 连续编号到 q40。` }

  ];

  for (const pg of pages.slice(0, 18)) {

    if (pg.image) content.push({ type: 'image_url', image_url: { url: String(pg.image).slice(0, 4000000), detail: 'high' } });

  }

  return await callQwen([

    { role: 'system', content: '你是 OCR 与雅思试题结构化专家。输出必须是可被 JSON.parse 解析的纯 JSON，不要 Markdown。多份 PDF 必须合并为一套试卷，不是多套。' },

    { role: 'user', content }

  ], { maxTokens: 30000, temperature: 0 });

}



const escHtml = s => String(s == null ? '' : s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));



// 扫描 App 水印、试卷册次标签、页眉页脚等不属于文章/要求/问题/选项的内容，先统一剔除。

// 保留 === 页面标记，便于后续按页定位；只删整行噪声和已知水印短语，不碰正文。

function sanitizeSourceText(text) {

  // 剑桥雅思书页常见非试题内容：出版社/认证机构 branding、书名封面、Contents、版权页、网址、页码。

  const noiseLineRe = /^\s*(?:CS\s*扫描全能王.*|扫描全能王.*|CamScanner.*|3亿人都在用的扫描App.*|Test\s*\d+\s*|IELTS\s+(?:Academic\s+)?Reading\s+Test\s*\d*\s*|Cambridge\s+English(?:\s+Language\s+Assessment)?.*|Part\s+of\s+the\s+University\s+of\s+Cambridge.*|Cambridge\s+University\s+Press.*|Cambridge\s+IELTS\s*\d+.*|IELTS\s*\d+\s+(?:ACADEMIC|GENERAL\s+TRAINING).*|OFFICIAL\s+PREPARATION\s+MATERIAL.*|AUTHENTIC\s+EXAMINATION\s+PAPERS.*|British\s+Council.*|IDP\s+Education.*|IELTS\s+Australia.*|www\.ielts\.org|ielts\.org|©\s*Cambridge.*|Photocopiable.*|Acknowledgements.*|Contents.*|Page\s*\d+\s*(?:of\s*\d+)?\s*|https?:\/\/\S+|www\.\S+|\S+@\S+\.\S+)\s*$/i;

  const inlineNoiseRe = /(?:CS\s*扫描全能王|扫描全能王|CamScanner|3亿人都在用的扫描App|Cambridge\s+English\s+Language\s+Assessment\s+Part\s+of\s+the\s+University\s+of\s+Cambridge|Cambridge\s+English(?:\s+Language\s+Assessment)?|Part\s+of\s+the\s+University\s+of\s+Cambridge|Cambridge\s+University\s+Press(?:\s*&\s*Assessment)?|Cambridge\s+IELTS\s*\d+|OFFICIAL\s+PREPARATION\s+MATERIAL|AUTHENTIC\s+EXAMINATION\s+PAPERS|British\s+Council|IDP\s+Education(?:\s+Pty\s+Limited)?|IELTS\s+Australia|www\.ielts\.org|ielts\.org|©\s*Cambridge)/gi;

  return String(text || '').split('\n').map(line => {

    if (/^===/i.test(line.trim())) return line;

    let s = line.replace(inlineNoiseRe, '').trim();

    // 水印/册次标签有时会和正文粘在同一行，只在行首做保守剥离

    s = s.replace(/^(?:Test\s*\d+|IELTS\s+(?:Academic\s+)?Reading\s+Test\s*\d*)\s*[—–\-:：]?\s*/i, '');

    s = s.replace(/^Page\s*\d+\s*(?:of\s*\d+)?\s*/i, '');

    // 雅思文章正文不应出现中文；中文占绝对多数的行直接丢弃，混在英文里的中文碎片剔除。
    if (/[\u3400-\u9fff]/.test(s) && (s.match(/[A-Za-z]/g) || []).length < 12) return '';

    s = s.replace(/[\u3400-\u9fff\u3000-\u303f\uff01-\uff65]+/g, ' ').replace(/\s+/g, ' ').trim();

    if (!s || noiseLineRe.test(s)) return '';

    return s;

  }).filter(Boolean).join('\n');

}



// 直接从 PDF 文字层程序化提取三篇文章正文——100% 逐字保真、零 AI 调用。

// 文字层每行是 PDF 的一个视觉行；按句末标点合并成段落，遇到题目组/页眉则停止。

// 正文质量评分：真正正文应止于题目组，不能混入题目/选项、下一篇标题或字面 HTML 标签。
function scoreBodyHtml(h) {
  const plain = String(h || '').replace(/<[^>]*>/g, ' ').replace(/&[a-z]+;/gi, ' ').replace(/\s+/g, ' ').trim();
  let s = plain.length;
  const badWords = (plain.match(/\b(classify|choose|write|match|which of|true|false|not given|yes|no|select|identify|table|wave number)\b/gi) || []).length;
  s -= badWords * 150;
  if (/READING PASSAGE\s*[123]/i.test(plain)) s -= 600;
  if (/[\u3400-\u9fff]/.test(plain)) s -= 400;
  if (/\b(?:IELTS\s+(?:Academic\s+)?Reading\s+Test|Test\s*[123])\b/i.test(plain)) s -= 400;
  if (/&lt;\/?[a-z]/i.test(String(h || '')) || /<\/?(?:table|tr|td|div|span)\b/i.test(String(h || ''))) s -= 300;
  if (/^[a-z]/.test(plain)) s -= 250; // 正文从半句开始 = 起始位置错了
  return s;
}

function extractBodiesFromText(textPayload) {

  const cleanLines = String(textPayload || '').split('\n').map(s => s.replace(/\s+$/, ''));

  // 标题兼容：Reading Passage 1 / READING PASSAGE 1 / Passage 1 / PASSAGE ONE / Reading Passage: 1

  const numWord = { one: 1, two: 2, three: 3 };

  const titleRe = /^(?:reading\s+)?passage\s*[:：]?\s*([123]|one|two|three)\b/i;

  const qRe = /^questions?\s+\d/i;

  const rpIdx = {}, heads = {}, qIdx = [], filePage1 = [];

  // 同一篇标题可能在页眉/目录里重复出现：记录全部候选，按「正文质量」选，而不是按长度选。
  const rpAll = { 1: [], 2: [], 3: [] }, headAt = {};

  cleanLines.forEach((l, i) => {

    const t = l.trim();

    // 标题可能不在行首（页眉/页码混在同一视觉行），用 search 定位

    const m = t.match(titleRe) || t.match(new RegExp(titleRe.source, 'i'));

    if (m) {

      const n = /^\d$/.test(m[1]) ? Number(m[1]) : numWord[m[1].toLowerCase()];

      if (n >= 1 && n <= 3) {

        // 标题之后的内容（文章标题/第一段）一并纳入正文

        const head = t.slice(m.index + m[0].length).replace(/^[\s:：–—\-]+/, '').trim();

        rpAll[n].push(i); headAt[i] = head;

        if (rpIdx[n] === undefined) { rpIdx[n] = i; heads[n] = head; }

      }

    }

    if (qRe.test(t)) qIdx.push(i);

    // 每份 PDF 的第 1 页起点（三份 PDF = 三篇文章的常见情形）

    const fp = t.match(/^===\s*(.+?)\s*\/\s*PDF Page\s*1\b/i);

    if (fp) filePage1.push(i);

  });

  const junk = s => {

    // OCR/AI 常把加粗要求写成 "*You should spend...*"：去掉星号再判断，避免被当成文章标题
    const t = s.trim().replace(/^\*+\s*|\s*\*+$/g, '');

    if (!t || /^===/.test(t) || titleRe.test(t) || qRe.test(t)) return true;

    if (/^reading$/i.test(t)) return true;                     // 黑底白字 "READING" 标签，不属于正文

    if (/^you should spend\b/i.test(t)) return true;           // 考试要求放进 header，不塞进正文

    if (/^\d+\s*$/.test(t)) return true;                       // 纯页码

    if (/^\d+[.)]\s+\S/.test(t)) return true;                  // 题号行 1. xxx

    if (/^(choose|write|match|complete|answer|mark|tick|use|classify|identify|select|label|locate|find)\b/i.test(t) && t.length < 200) return true; // 答题要求

    // OCR 偶尔把 HTML 标签当成正文文字原样输出（如 <table border=1>），整行剔除
    if (/<\/?[a-z][\w-]*(\s[^>]*)?>/i.test(t) || /&lt;\/?[a-z][^&]*&gt;/i.test(t)) return true;

    return false;

  };

  const build = (head, seg) => {

    const clean = [];

    if (head) clean.push(head);

    for (const s of seg) { const t = s.trim(); if (!junk(t)) clean.push(t); }

    if (!clean.length) return '';

    const paras = [];

    let cur = '';

    for (let li = 0; li < clean.length; li++) {

      const line = clean[li];

      // 文章标题：READING PASSAGE N / 考试要求之后、正文第一段之前的一行短标题。

      // 必须单独成块，否则会被合并进第一段，导致 "It is not easy to..." 跑不到段首。

      if (li === 0 && clean.length > 1 && line.length <= 100 && !/[.!?]["')\]]?$/.test(line) && /[A-Za-z]/.test(line)) {

        let title = line;

        let j = li + 1;

        // OCR 偶尔把标题拆成两行（如 "Attitudes to" / "language"），小写续行并入标题

        if (j < clean.length && clean[j].length < 40 && /^[a-z]/.test(clean[j])) {

          title += ' ' + clean[j]; j++;

        }

        // 用哨兵标记为已转义 HTML，避免下面统一 escHtml 时把标签转义掉

        paras.push('\u0000<h3 class="passage-article-title">' + escHtml(title) + '</h3>');

        li = j - 1;

        continue;

      }

      // 行首独立段落字母（A/B/C… 后跟空格和大写）视为新段落开始，避免和上一个无句号标题合并

      const paraMark = /^[A-H]\s+(?=[A-Z])/.test(line);

      if (paraMark && cur) { paras.push(cur); cur = ''; }

      cur += (cur ? ' ' : '') + line;

      // 句末标点（含引号/括号）视为段落结束

      if (/[.!?]["')\]]?$/.test(line)) { paras.push(cur); cur = ''; }

    }

    if (cur) paras.push(cur);

    // 段落字母突出：雅思阅读正文常以独立字母 A/B/C/D 标记段落（如 "A The bicycle is..."）。

    // 若某段以单个大写字母 + 空格 + 大写字母开头，把这个段落字母包进 <strong>，让段落开头醒目。

    return paras.map(p => {

      if (p.charAt(0) === '\u0000') return p.slice(1); // 已渲染的标题块

      const m = p.match(/^([A-Z])\s+(?=[A-Z])/);

      const body = m ? '<strong>' + escHtml(m[1]) + '</strong>' + escHtml(p.slice(1)) : escHtml(p);

      return '<p>' + body + '</p>';

    }).join('\n');

  };

  const bodyScore = scoreBodyHtml;

  const allTitleIdx = [...new Set([...rpAll[1], ...rpAll[2], ...rpAll[3]])].sort((a, b) => a - b);

  const out = [undefined, undefined, undefined];

  for (let n = 1; n <= 3; n++) {

    const starts = rpAll[n]?.length ? rpAll[n] : (rpIdx[n] !== undefined ? [rpIdx[n]] : []);

    let best = '', bestScore = -Infinity;

    for (const start of starts) {

      // 本篇正文 = 标题行之后、本篇第一个 "Questions" 标签（或下一篇标题）之前。
      // 标题在 OCR 中可能重复：逐个候选评分，选真正像正文的一段。
      const nextQ = qIdx.find(i => i > start);
      const nextT = allTitleIdx.find(i => i > start);
      const ends = [nextQ, nextT].filter(x => x !== undefined);
      const end = ends.length ? Math.min(...ends) : cleanLines.length;

      const html = build(headAt[start] || '', cleanLines.slice(start + 1, end));
      const score = bodyScore(html);

      if (score > bestScore) { bestScore = score; best = html; }

    }

    if (bestScore >= 150) out[n - 1] = best;

  }

  // 兜底 A：三份独立 PDF（每份第 1 页即一篇）——用每篇的首页标记切分，正文 = 该篇首页起始到本篇第一个题目组

  if (out.some(b => !b) && filePage1.length >= 2) {

    for (let k = 0; k < Math.min(3, filePage1.length); k++) {

      if (out[k]) continue;

      const start = filePage1[k];

      const end = qIdx.find(i => i > start) ?? (filePage1[k + 1] ?? cleanLines.length);

      const html = build('', cleanLines.slice(start, end));

      if (html.length >= 150) out[k] = html;

    }

  }

  // 兜底 B：标题不足时，按 "Questions" 组把文字层切成正文段（过滤掉题目行）

  if (out.some(b => !b) && qIdx.length >= 3) {

    for (let n = 1; n <= 3; n++) {

      if (out[n - 1]) continue;

      const from = n === 1 ? 0 : qIdx[n - 2];

      const to = qIdx[n - 1];

      const html = build('', cleanLines.slice(from, to));

      if (html.length >= 150) out[n - 1] = html;

    }

  }

  // 相对长度体检：第二篇被 OCR 截断时长度往往只有其他篇的一半，交给 AI 兜底重取。
  const plainLen = h => String(h || '').replace(/<[^>]*>/g, '').replace(/\s+/g, '').length;

  const lens = out.map(plainLen), maxLen = Math.max(0, ...lens);

  if (maxLen > 600) out.forEach((b, i) => {

    if (b && lens[i] < Math.max(300, maxLen * 0.45)) {

      console.log('[ieltsAI] 正文疑似截断，交由兜底重取: passage=' + (i + 1) + ' len=' + lens[i] + ' max=' + maxLen);

      out[i] = undefined;

    }

  });

  console.log('[ieltsAI] 正文提取:', JSON.stringify({

    titles: Object.keys(rpIdx).map(k => k + '@' + rpIdx[k]),

    qGroups: qIdx.length,

    filePage1: filePage1.length,

    lengths: out.map(b => b ? b.length : 0)

  }));

  return out;

}



// 逐篇逐字转录文章正文（AI 兜底）。

// 背景：主调用一次要输出「三篇长文 + 40 道题」，Qwen 会在接近输出上限时把正文概括掉，

// 但题目因为短仍能完整输出——这正是用户看到的「题全、文不全」。

// 主路径用 extractBodiesFromText 从文字层程序化提取（保真）；文字层无标题时才用这里逐篇调用 AI。

async function transcribePassageBodies(textPayload, pageImages = []) {

  const programmatic = extractBodiesFromText(textPayload);

  if (programmatic.every(b => b && b.length >= 200)) return programmatic; // 全部提取成功，零 AI 调用

  const aiBodies = await aiTranscribeBodies(textPayload);

  return programmatic.map((b, i) => (b && b.length >= 200 ? b : aiBodies[i]));

}



async function aiTranscribeBodies(textPayload, pageImages = []) {

  const text = String(textPayload || '').slice(0, 120000);

  if (!text.trim()) return [undefined, undefined, undefined];

  // 用题目组标签把文字层切成「正文区 / 题目区」交替的片段。

  // 每篇文章的正文区 = 本篇题目组标签之前、上一篇题目组结束之后的段落。

  const markers = [...text.matchAll(/Questions?\s*(\d+)\s*(?:[-–—]|to)\s*(\d+)/gi)]

    .filter(m => Number(m[1]) >= 1 && Number(m[2]) >= Number(m[1]))

    .map(m => ({ s: Number(m[1]), e: Number(m[2]), idx: m.index }))

    .sort((a, b) => a.idx - b.idx);

  // 三篇文章的题目组起点题号（IELTS 通常 1 / 14 / 27；也兼容其它分段）

  const groupStarts = markers.length ? markers.map(m => m.s) : [];

  const qStartOf = n => {

    if (n === 1) return groupStarts[0] ?? 1;

    const prevEnd = n === 2 ? 13 : 26;

    const found = groupStarts.find(s => s > prevEnd);

    return found ?? (groupStarts[n - 1] ?? prevEnd + 1);

  };

  // 正文区 slice：第 1 篇从开头到第一组题目；第 2/3 篇从上一篇最后一道题之后到本篇题目组之前

  const sliceFor = n => {

    const gi = markers.findIndex(m => m.s === qStartOf(n));

    if (gi < 0) return text;

    const end = markers[gi].idx;

    if (n === 1) return text.slice(0, end);

    const prev = markers[gi - 1];

    const start = prev ? prev.idx : 0;

    // 上一篇的题目组里通常夹着本篇正文，取「上一篇题目组末尾」之后的文字更聚焦

    return text.slice(start, end);

  };

  const cleanBody = raw => {

    let body = String(raw || '').trim()

      .replace(/^```(?:html)?\s*/i, '').replace(/\s*```$/, '').trim();

    // 模型偶尔会多包一层 section/div，去掉包装但保留段落

    body = body.replace(/<\/?section\b[^>]*>/gi, '').replace(/<div\b[^>]*>|<\/div>/gi, '');

    body = body.replace(/\[\[IMAGE:\d+\]\]/g, '');

    return body.trim();

  };

  const tasks = [1, 2, 3].map(async n => {

    const region = sliceFor(n);

    const qn = qStartOf(n);

    const raw = await callQwen([

      { role: 'system', content: '你是雅思阅读正文逐字转录专家。只输出正文段落的 HTML，不要解释、不要 Markdown、不要任何题目内容。' },

      { role: 'user', content: `下面是雅思阅读试卷 PDF 文字层的一个片段，其中 Reading Passage ${n} 的文章正文位于本片段内（本篇题目从第 ${qn} 题开始，题目组 "Questions" 之后的内容都不是正文）。请只逐字转录这篇文章的正文。



【绝对要求】

1. 逐字照抄原文每一个自然段、每一句话，一个段落都不能少。严禁概括、改写、删减、省略号、「略」、自行编写。

2. 只输出文章正文：从文章第一个字到本篇最后一个字。不要输出题号、题目、选项、答题要求（Choose…/Write…）、页眉页脚、页码，也不要输出其它文章。若片段开头残留上一篇的题目/选项，直接跳过。

3. 输出格式：每个自然段一个 <p>…</p>；原文标题用 <h3>…</h3>；加粗/斜体用 <strong>/<em>；列表用 <ul><li>。不要输出 div/section/JSON/Markdown。

4. 文字层里跨行断开的单词请还原成完整单词，跨行断开的句子请还原成完整句子，但不要添加原文没有的内容。

5. 如果正文里原本有插图，跳过图片，只保留文字。



【文字层片段（Passage ${n}）】

${region}` }

    ], { maxTokens: 12000, temperature: 0, jsonMode: false, timeoutMs: 18000 });

    const body = cleanBody(raw);

    if (!/<[ph34]\b/i.test(body) || body.length < 60) throw new Error(`passage ${n} 正文转录为空`);

    return body;

  });

  const settled = await Promise.allSettled(tasks);

  return settled.map(r => r.status === 'fulfilled' ? r.value : undefined);

}



// 千问专用 OCR：用 qwen3.5-ocr 把页面截图逐字识别成文本。

// 相比通用视觉模型：更快（实测 ~1.2s/页 vs ~3.7s）、专为文档/试卷/手写优化，且复用 QWEN_API_KEY 零额外配置。

// 输出的 === 页标记 === 格式与 textinOcrPages 一致，可直接喂给程序化正文提取。

async function qwenOcrPages(pages) {

  const model = process.env.DEEPSEEK_OCR_MODEL || 'deepseek-flash';

  const blocks = [];

  for (const pg of pages) {

    const dataUrl = String(pg.image || '');

    if (!dataUrl.startsWith('data:image/')) continue;

    const label = pg.file

      ? `${pg.file} / PDF Page ${pg.pdfPage || pg.page} / Global Page ${pg.page}`

      : `Page ${pg.page}`;

    try {

      const txt = await callQwen([

        { role: 'system', content: '你是文档逐字转录工具。把图片里的英文文字原样输出：保留原有段落、换行、题号、选项和大小写。严禁概括、翻译、改写、补充任何图片里不存在的文字。看不清的宁可跳过，也不要编造。只输出文字本身，不要任何解释、标题或 markdown 代码块。' },

        { role: 'user', content: [

          { type: 'text', text: '请逐字转录这张试卷页面上的全部文字，包括文章正文、题号、题目和选项。' },

          { type: 'image_url', image_url: { url: dataUrl.slice(0, 1500000) } }

        ] }

      ], { model, jsonMode: false, maxTokens: 8000, temperature: 0, timeoutMs: 35000 });

      const clean = String(txt || '').trim().replace(/^```(?:text|markdown)?\s*/i, '').replace(/\s*```$/, '').trim();

      if (!clean) continue;

      blocks.push(`=== ${label} ===\n${clean}`);

      console.log('[ieltsAI] qwen OCR page ' + pg.page + ' chars=' + clean.length);

    } catch (e) {

      console.log('[ieltsAI] qwen OCR page ' + pg.page + ' 失败: ' + (e && e.message ? e.message : String(e)));

    }

  }

  return blocks.length ? blocks.join('\n\n') : '';

}



// DeepSeek 专用 OCR：POST /v1/tools/ocr，multipart/form-data（file + purpose）。

// 相比让通用视觉模型"看图猜字"：逐字准确、更快、便宜（1.5 元/1000 页），

// 且直接复用 DEEPSEEK_API_KEY，零额外配置。输出 === 页标记 === 文本块，

// 与 qwenOcrPages / textinOcrPages 完全同构，可直接喂给 extractBodiesFromText。

function cleanDeepseekOcrText(t) {

  return String(t || '')

    .replace(/<｜box｜>[\s\S]*?<｜\/box｜>/g, '')   // 去掉坐标标记块

    .replace(/<｜\/?ref｜>/g, '')                     // 去引用标记，保留其中文字

    .replace(/<｜[^｜]*｜>/g, '')                     // 兜底：去掉其他 ｜xx｜ 标记

    .replace(/^\s{0,3}#{1,6}\s*/gm, '')              // markdown 标题符号转纯文本行

    .replace(/\*\*(.+?)\*\*/g, '$1')                 // 去加粗

    .replace(/^---+\s*$/gm, '')                      // 去分隔线

    .trim();

}



async function deepseekOcrPages(pages) {

  const apiKey = process.env.DEEPSEEK_API_KEY;

  if (!apiKey) throw new Error('云函数未配置 DEEPSEEK_API_KEY');

  const jobs = pages.filter(pg => String(pg.image || '').startsWith('data:image/'));

  const results = new Array(jobs.length);

  let cursor = 0;

  const worker = async () => {

    while (cursor < jobs.length) {

      const i = cursor++;

      const pg = jobs[i];

      const label = pg.file

        ? `${pg.file} / PDF Page ${pg.pdfPage || pg.page} / Global Page ${pg.page}`

        : `Page ${pg.page}`;

      const dataUrl = String(pg.image);

      try {

        const b64 = dataUrl.slice(dataUrl.indexOf(',') + 1);

        const buf = Buffer.from(b64, 'base64');

        const form = new FormData();

        form.append('purpose', 'text_recognition');

        form.append('file', new Blob([buf], { type: 'image/jpeg' }), 'page-' + (pg.page || 1) + '.jpg');

        const controller = new AbortController();

        const timer = setTimeout(() => controller.abort(), 170000);

        let resp, text;

        try {

          resp = await fetch('https://api.deepseek.com/v1/tools/ocr', {

            method: 'POST',

            headers: { Authorization: `Bearer ${apiKey}` },

            body: form,

            signal: controller.signal

          });

          text = await resp.text();

        } finally { clearTimeout(timer); }

        if (!resp.ok) throw new Error(`OCR HTTP ${resp.status}: ${text.slice(0, 200)}`);

        const json = JSON.parse(text.replace(/^\s+/, ''));

        const raw = (json.pages || []).map(p => String(p.text || '')).join('\n\n');

        const clean = cleanDeepseekOcrText(raw);

        if (!clean) continue;

        results[i] = `=== ${label} ===\n${clean}`;

        console.log('[ieltsAI] deepseek OCR page ' + pg.page + ' chars=' + clean.length);

      } catch (e) {

        console.log('[ieltsAI] deepseek OCR page ' + pg.page + ' 失败: ' + (e && e.message ? e.message : String(e)));

      }

    }

  };

  // 并发 5，远低于官方 15 路 OCR 限速，避免 429

  await Promise.all(Array.from({ length: Math.min(5, jobs.length) }, () => worker()));

  return results.filter(Boolean).join('\n\n');

}



// TextIn xParse OCR：把页面截图逐页送专业文档解析，拿到逐字 markdown。

// 用途：扫描版 PDF 没有 pdf.js 文字层，之前只能让视觉模型"看图猜字"（慢且易编造）。

// 现在先用 TextIn 把截图转成逐字文本，再伪装成文字版走已验证的"程序提取正文 + AI 只出题"路径。

// 凭证只在云函数环境变量；前端零改动。

async function textinOcrPages(pages) {

  const appId = process.env.TEXTIN_APP_ID;

  const secret = process.env.TEXTIN_SECRET_CODE;

  if (!appId || !secret) throw new Error('TextIn 凭证未配置');

  const endpoint = 'https://api.textin.com/api/v1/xparse/parse/sync';

  const blocks = [];

  for (const pg of pages) {

    const dataUrl = String(pg.image || '');

    const m = dataUrl.match(/^data:image\/[^;]+;base64,(.+)$/s);

    if (!m) continue;

    const buf = Buffer.from(m[1], 'base64');

    if (!buf.length) continue;

    const form = new FormData();

    form.append('file', new Blob([buf], { type: 'image/jpeg' }), `page-${pg.page || 1}.jpg`);

    form.append('config', JSON.stringify({ capabilities: {} }));

    const controller = new AbortController();

    const timer = setTimeout(() => controller.abort(), 45000);

    try {

      const resp = await fetch(endpoint, {

        method: 'POST',

        headers: { 'x-ti-app-id': appId, 'x-ti-secret-code': secret },

        body: form,

        signal: controller.signal

      });

      const d = await resp.json();

      if (d.code !== 200) throw new Error(`TextIn ${d.code}: ${d.msg || d.message || 'unknown'}`);

      const md = String((d.data && d.data.markdown) || '');

      if (!md.trim()) continue;

      const label = pg.file ? `${pg.file} / PDF Page ${pg.pdfPage || pg.page} / Global Page ${pg.page}` : `Page ${pg.page}`;

      blocks.push(`=== ${label} ===\n${md}`);

      console.log('[ieltsAI] TextIn OCR page ' + pg.page + ' chars=' + md.length);

    } finally { clearTimeout(timer); }

  }

  return blocks.length ? blocks.join('\n\n') : '';

}



// 整页 HTML 模式：不再要求模型输出结构化 JSON，而是原样转成 HTML，题目嵌在对应文章里

async function aiParsePdfHtml(pages, files = [], opts = {}) {

  const startedAt = Date.now();

  if (!Array.isArray(pages) || !pages.length) throw new Error('没有收到 PDF 页面');

  const fileInfo = Array.isArray(files) ? files : [];

  const imageDescriptors = pages.flatMap(pg => (pg.images || []).map((img, i) => ({

    marker: `[[IMAGE:${img.index || i + 1}]]`, file: pg.file || '', page: pg.page,

    pdfPage: pg.pdfPage || pg.page,

    nearText: img.nearText || '',

    anchorText: img.anchorText || img.nearText || '',   // 图片正上方的文字（marker 插在其后）

    nextText: img.nextText || '',                       // 图片正下方的文字（marker 插在其前）

    pageRatio: img.pageRatio ?? null                    // 图片在页面中的纵向位置 0(顶)~1(底)

  })));

  // 完整性优先：通常三篇文章+题目远小于 10 万字符，先全文送入；

  // 只有真的超限才按页截断，避免把页尾的题目/选项切掉。

  const MAX_TEXT = 100000;

  const pageTexts = pages.map(pg => {

    const label = pg.file ? `${pg.file} / PDF Page ${pg.pdfPage || pg.page} / Global Page ${pg.page}` : `Page ${pg.page}`;

    return { label, txt: String(pg.text || '') };

  });

  const fullPayload = pageTexts.map(p => `=== ${p.label} ===\n${p.txt}`).join('\n\n');

  let textPayload = fullPayload;

  if (fullPayload.length > MAX_TEXT) {

    const perPage = Math.max(4500, Math.floor(MAX_TEXT / pages.length));

    textPayload = pageTexts.map(p => `=== ${p.label} ===\n${p.txt.slice(0, perPage)}`).join('\n\n').slice(0, MAX_TEXT);

  }

  // === 前置 OCR ===

  // 文字层稀疏（扫描版/图片型 PDF）时，先把页面截图逐字识别成文本，

  // 再伪装成"文字版"走已验证的稳定路径：程序逐字提取正文 + AI 只从清晰文字出题。

  // 这样避免视觉模型看图猜字导致的慢、漏、编造。首选 DeepSeek 专用 OCR，

  // 失败时依次回退 TextIn、千问 OCR；全部失败再回退原视觉方案。

  const avgCharsRaw = pages.length ? fullPayload.length / pages.length : 0;

  let ocrUsed = false;

  let ocrEngine = '';

  if (avgCharsRaw < 1200) {

    // 首选：DeepSeek 专用 OCR API（复用 DEEPSEEK_API_KEY，零额外配置）

    if (process.env.DEEPSEEK_API_KEY) {

      try {

        const ocrText = await deepseekOcrPages(pages);

        if (ocrText && ocrText.replace(/^===/gm, '').replace(/\s/g, '').length >= 200) {

          textPayload = ocrText.slice(0, MAX_TEXT);

          ocrUsed = true;

          ocrEngine = 'deepseek-ocr';

          console.log('[ieltsAI] DeepSeek 专用 OCR 已启用, chars=' + textPayload.length);

        }

      } catch (e) {

        console.log('[ieltsAI] DeepSeek OCR 失败，尝试 TextIn: ' + (e && e.message ? e.message : String(e)));

      }

    }

    // 备选：千问 OCR（DeepSeek OCR 未产出足够文本时）

    if (!ocrUsed && process.env.DEEPSEEK_API_KEY) {

      try {

        const ocrText = await qwenOcrPages(pages);

        if (ocrText && ocrText.replace(/^===/gm, '').replace(/\s/g, '').length >= 200) {

          textPayload = ocrText.slice(0, MAX_TEXT);

          ocrUsed = true;

          ocrEngine = 'qwen3.5-ocr';

          console.log('[ieltsAI] 千问 OCR 已启用, chars=' + textPayload.length);

        }

      } catch (e) {

        console.log('[ieltsAI] 千问 OCR 失败，尝试 TextIn: ' + (e && e.message ? e.message : String(e)));

      }

    }

    // 备选：TextIn（若配置了专用凭证）

    if (!ocrUsed && process.env.TEXTIN_APP_ID && process.env.TEXTIN_SECRET_CODE) {

      try {

        const ocrText = await textinOcrPages(pages);

        if (ocrText && ocrText.replace(/^===/gm, '').replace(/\s/g, '').length >= 200) {

          textPayload = ocrText.slice(0, MAX_TEXT);

          ocrUsed = true;

          ocrEngine = 'textin';

          console.log('[ieltsAI] TextIn OCR 已启用, chars=' + textPayload.length);

        }

      } catch (e) {

        console.log('[ieltsAI] TextIn OCR 失败，回退视觉方案: ' + (e && e.message ? e.message : String(e)));

      }

    }

  }

  // 统一剔除水印/册次标签/页眉页脚等无关内容，避免它们混进文章、题目或选项

  textPayload = sanitizeSourceText(textPayload);

  const content = [

    { type: 'text', text: `请把下面的雅思阅读 PDF 转换成一份可直接用于"雅思机考阅读界面"的 HTML 片段。不要输出 JSON，不要输出 Markdown 说明，只输出 HTML。\n\n【绝对禁止编造——最高优先级】\n你只能输出在下面文字层或页面截图里真实存在的内容。严禁根据常识、已知的雅思真题、记忆中的范文自行编写或补全任何文章、题目、选项。如果某段文字看不清或不存在，宁可留空，也不要杜撰。输出的文章和题目必须能在这份 PDF 里逐字找到依据。\n\n【无关内容必须剔除】文字层或截图里的扫描 App 水印（如「CS 扫描全能王 3亿人都在用的扫描App」「扫描全能王」「CamScanner」）、剑桥雅思书的 branding / logo 文字与封面信息（如 CAMBRIDGE ENGLISH Language Assessment、Part of the University of Cambridge、Cambridge University Press、Cambridge English OFFICIAL PREPARATION MATERIAL、IELTS 13 ACADEMIC WITH ANSWERS、AUTHENTIC EXAMINATION PAPERS、British Council、IDP Education、www.ielts.org、© Cambridge）、试卷册次/封面标签（如 Test 1、IELTS Academic Reading Test）、Contents/Acknowledgements、页眉页脚、页码、网址、邮箱等，既不是文章正文、也不是答题要求、问题或选项，一律不要出现在 HTML 里；即使它们夹在题目之间也不要照抄。只有文章正文、每段题的答题要求、题干、选项/词库、Example 才输出。\n\n【完整性要求——最高优先级，违反即失败】\nA. 必须逐字转录每一个问题的全部内容：题目从第一题到最后一题（通常 1–40）一题都不能少，每题的选项、答题要求、Example、词库列表也必须完整照抄。文章正文由系统另行逐篇转录，你只需在 passage-body 里放该篇文章的第一段（1–2 句）作为占位，不要输出整篇正文，以便把输出预算全部留给题目。\nB. 绝对禁止概括、改写、删减、用省略号（…/...）或 etc. 代替原文，禁止写「以下略」「其余题目类似」，禁止只输出部分题目。若文字层某页内容被页眉页脚截断，请结合页面截图把完整句子和题目复原。\nC. 输出前在心里逐项核对：把原文出现的题号按顺序列一遍（1,2,3,…），确认 HTML 里 data-number 与 q-num 覆盖了每一个题号，没有跳号、漏号、乱序；三篇文章的段落数量与原文一致。\nD. 有些题目分散在多页、每组题前都有独立的答题要求，必须全部保留并放在对应题目组里，不要合并、不要省略。\n\n【结构要求】\n1. 严格按原文顺序输出 3 个 section，不要多也不要少：\n   <section class="passage" data-passage="p1">…</section>\n   <section class="passage" data-passage="p2">…</section>\n   <section class="passage" data-passage="p3">…</section>\n2. 每个 section 内部固定为三段：\n   <header class="passage-head"><h2 class="passage-title">READING PASSAGE 1</h2><p class="passage-instruction">You should spend about 20 minutes on Questions 1–13, which are based on Reading Passage 1 below.</p></header>\n   <div class="passage-body">…只放该篇文章第一段 1–2 句作占位，完整正文由系统补入…</div>\n   <div class="questions"><p class="questions-label">Questions 1–5</p><p class="q-instruction">…照抄原文这组题的答题要求…</p>…本题目的题目…</div>\n   文章与属于它的题目必须在同一个 section 内，题目紧跟文章，不要集中到最后，不要另开题目区域。\n   【篇首排版铁律】PDF 每篇开头的黑底白字 "READING" 标签不要输出；"READING PASSAGE N" 必须全大写，作为 h2.passage-title；紧跟一句完整的考试要求（如 You should spend about 20 minutes on Questions 1–13, which are based on Reading Passage 1 below.）放进 p.passage-instruction；再往下才是该篇文章标题，写成单独的 <h3 class="passage-article-title">Attitudes to language</h3>；正文第一段必须从原文第一句开始（例如 "It is not easy to..."），绝不能把文章标题和第一句挤进同一个 <p>，也不能把考试要求塞进正文。\n3. 每道题用 <div class="q" id="qN" data-number="N" data-type="题型">…</div> 包裹，N 用原文印刷的题号，严格按 1→40 升序排列，绝不允许把大题号（如 11）排到小题号（如 9）前面。data-type 从这些值里选：tfng、ynng、matching、mcq、multiple、completion、short-answer、diagram。\n\n【题号标注规则——极其重要】\n- 有独立题干的题（tfng / ynng / mcq / multiple / matching / short-answer）：题号写在题干开头 <span class="q-num">N.</span>，N 与 data-number 一致。\n- 空格填空题（completion / diagram / 笔记 / 摘要 / 流程 / 表格）：题干里不写 "N." 前缀；每个空格写成 <span class="q-blank" data-number="N">N</span>。多个空用各自连续题号。\n- 原文给出 Example 时写成 <div class="q q-example"><p><strong>Example:</strong> … <span class="q-given">A</span></p></div>，不给 data-number，不生成答题框。\n\n★★★★★【雅思题型机考呈现规范——必须逐题型严格遵守，这是本次转换质量的核心】★★★★★\n你要理解：这是"机考"，学生要在电脑上点选/输入答案，不是看纸面试卷。每种雅思题型的标准呈现和学生答题方式如下，必须按此输出语义 HTML（不要输出任何 input/select/button，控件由页面自动生成）：\n\n(1) True / False / Not Given、Yes / No / Not Given（判断题）\n    呈现：每条陈述是一道独立题，<div class="q" data-number="N" data-type="tfng"><p><span class="q-num">N.</span> 陈述句</p></div>，不要每题重复列出 TRUE/FALSE/NOT GIVEN 选项。\n    答题：页面自动在每题下方生成 TRUE / FALSE / NOT GIVEN（或 YES / NO / NOT GIVEN）三个单选圆点，学生点一个。\n\n(2) Multiple Choice 单选题（Choose the correct letter, A, B, C or D）\n    呈现：题干 + 简短选项，<div class="q" data-number="N" data-type="mcq"><p><span class="q-num">N.</span> 题干</p><ul class="q-options"><li>A 选项文字</li><li>B 选项文字</li>...</ul></div>。\n    答题：页面把选项转成单选圆点，学生点一个。选项必须是简短的词组/句子，绝不能是整段文章正文。\n    ⚠️即使 PDF 文字层把 A/B/C/D 四个选项挤在同一行，也必须拆成 4 个 <li>，字母和完整选项文字写在同一个 li 里（如 <li>A to argue in favour of a particular approach</li>）；绝不能只写 <li>A</li> 而把文字留在题干里，绝不能把选项当作普通文字塞进题干 <p>，也绝不能把单选题选项放进 option-bank。\n\n(3) Multiple Choice 多选题（Choose TWO/THREE letters）\n    呈现：同单选，但 data-type="multiple"，选项列在 <ul class="q-options"> 里，每个选项一行、字母和完整文字同一个 li、文字简短。\n    答题：页面自动生成方形复选框，学生可勾多个。务必用 data-type="multiple"，让页面知道要生成复选框而不是单选。\n\n(4) Matching Information / 段落信息匹配（Which paragraph contains the following information? / 陈述与 A–D 段落匹配）\n    ⚠️这是最容易出错的题型，必须这样做：\n    呈现：选项就是段落字母（A、B、C、D…）本身，绝不能把文章段落正文塞进选项！把字母列表放在本组 <p class="q-instruction"> 之后、第一道题之前的一个 <div class="option-bank"><ul class="bank-list"><li>A</li><li>B</li><li>C</li><li>D</li></ul></div> 里，整组只出现一次。每条陈述是一道独立题 <div class="q" data-number="N" data-type="matching"><p><span class="q-num">N.</span> 陈述句 <span class="q-blank" data-number="N">N</span></p></div>，句末放一个答题框让学生填字母。\n    答题：页面生成可输入字母的答题框（并可拖拽字母），学生在每条陈述后填 A/B/C/D。文章段落正文属于 passage-body，绝不在题目里重复出现。\n\n(5) Matching Headings / 段落标题匹配（List of Headings，i–xi 罗马数字）\n    呈现：标题列表放一个 <div class="option-bank"><ul class="bank-list"><li>i. 标题</li><li>ii. 标题</li>…</ul></div>，整组只出现一次，位置在本组 q-instruction 之后、第一道题之前。每段是一道独立题 <div class="q" data-number="N" data-type="matching"><p><span class="q-num">N.</span> Paragraph 1 <span class="q-blank" data-number="N">N</span></p></div>。\n    答题：页面生成答题框，学生填罗马数字。\n\n(6) Matching Names / 人名观点匹配（Match the statements with the people / names A–D）\n    呈现：人名列表放一个 option-bank（整组一次），每条陈述是一道 matching 题，句末放 q-blank 答题框。选项只写人名，不写观点正文。\n    答题：学生填人名字母。\n\n(7) Summary / Note / Table / Flowchart Completion（摘要/笔记/表格/流程图填空，含词库 A–F）\n    呈现：题干里每个空写成 <span class="q-blank" data-number="N">N</span>，笔记大标题用 <p class="notes-title">，小标题用 <p class="notes-sub">，要点用 <ul class="notes-list"><li>…</li></ul>，表格用 <table class="paper-table">。若有词库，放一个 option-bank（整组一次）。\n    答题：页面把每个空变成输入框，学生输入单词或拖入词库字母。\n\n(8) Short Answer Questions（Answer the questions below. Write NO MORE THAN THREE WORDS）\n    呈现：每问一道 <div class="q" data-number="N" data-type="short-answer"><p><span class="q-num">N.</span> 问题句 <span class="q-blank" data-number="N">N</span></p></div>。\n    答题：页面生成输入框，学生填单词。\n\n【以上所有题型的通用铁律】\n- 除单选/多选（mcq / multiple）外，选项/词库（option-bank）整组只出现一次，绝不在每道题里重复列出同一批选项；mcq / multiple 的选项必须放在该题自己的 ul.q-options 里，字母与完整选项文字写在同一 li，绝不放进 option-bank，也绝不在题里只留一个空白框。\n- 选项文字必须简短（词组或一句话），绝不能把文章段落正文复制成选项。段落正文只在 passage-body 里。\n- 学生要填字母/单词的地方一律用 <span class="q-blank" data-number="N">N</span>，页面会变成输入框。\n- 绝不使用 YES/NO 与 TRUE/FALSE 混用：Yes/No/Not Given→data-type="ynng"；True/False/Not Given→data-type="tfng"。\n\n【文章正文段落标题突出——重要】\n文章 passage-body 由系统逐篇补入，但如果你在文字层/截图里看到文章里有加粗的小标题、段落首词大写标题或段落字母标记（如 A/B/C/D 段落），要用 <p class="notes-sub">小标题</p> 或 <strong>小标题</strong> 明确标记出来，让段落开头醒目突出，不要让它和一整段正文混在一起看不出层次。\n\n【题目内部语义结构补充】\n- TRUE/FALSE/NOT GIVEN 与 YES/NO/NOT GIVEN 不需要在每题里输出 q-options，页面会自动生成；其它有选项的题（mcq/multiple）才输出 <ul class="q-options">。\n- 笔记 / 摘要排版：笔记大标题 <p class="notes-title">，小标题 <p class="notes-sub">，要点 <ul class="notes-list"><li>…</li></ul>。\n- 【必须保留题目要求】原文每组题的答题要求逐字照抄放进 <p class="q-instruction">，不要省略、不要翻译、不要改写。不同题型的一组题各有自己的要求，不要共用。\n\n5. 图片定位（非常重要）：图片清单里每张图都带 anchorText（图片正上方的原文）与 nextText（图片正下方的原文）。必须把 <p class="figure">[[IMAGE:n]]</p> 插在含 anchorText 那句话/那个段落之后、且含 nextText 那句话之前。每个 marker 在整份 HTML 中恰好出现一次，不可重复、不可遗漏、不可自造图片、不可输出 base64。\n6. 正文段落用 <p>，保留原文的加粗、斜体、列表、表格结构；不要输出 <input>/<select>/<textarea>/<button>/<script>/<style>，答题控件由页面自动生成。\n7. 只输出 HTML 片段，不要 <html>/<head>/<body>，不要解释。\n\n【输出前必须逐项自查】\n   a. 必须恰好 3 个 section.passage；Reading Passage 3 的文章正文和题目不能省略。\n   b. 题号严格 1→40 升序，没有把大题号排到前面，没有跳号漏号。\n   c. 每个 Heading / 词库 / 人名 / 段落字母选项库只出现一次，绝不在每题重复，绝不把文章正文塞进选项。\n   d. 多选题是 data-type="multiple"（页面生成复选框），单选是 mcq，判断题是 tfng/ynng，匹配题是 matching。\n   e. 原文 Example 保留为 div.q-example，不计题号。\n   f. 指令写 YES/NO/NOT GIVEN 用 ynng，写 TRUE/FALSE/NOT GIVEN 用 tfng，绝不混用。\n   g. 每组题的 p.q-instruction 紧贴该组题目，逐字照抄原文。\n\n【文件清单】\n${JSON.stringify(fileInfo)}\n\n【文字层】\n${textPayload}\n\n【图片清单】\n${JSON.stringify(imageDescriptors)}\n` }

  ];

  // 单个大 PDF 的前 8 页往往只有 Passage 1，所以截图改为均匀覆盖全文、最多 6 张；

  // 每张压到 25 万字符以内，避免多张大图把 65 秒函数超时耗光。

  const visionPages = [];

  const step = Math.max(1, Math.ceil(pages.length / 6));

  for (let i = 0; i < pages.length && visionPages.length < 6; i += step) visionPages.push(pages[i]);

  if (pages.length > 1 && visionPages[visionPages.length - 1] !== pages[pages.length - 1]) {

    visionPages[visionPages.length - 1] = pages[pages.length - 1];

  }

  // 文字层充足时直接用纯文字调用：视觉截图很慢（易触发 32s 超时 + 18s 重试），

  // 而正文已由独立转录保证完整、题目也在文字层里，跳过视觉可省 ~30 秒。

  const avgChars = pages.length ? fullPayload.length / pages.length : 0;

  const textLayerRich = ocrUsed || avgChars >= 1200;

  if (!textLayerRich && content[0] && content[0].type === 'text') {

    // 扫描版：文字层为空。此时必须（1）传截图（下方）、（2）让主模型从截图逐字读全文和题目。

    // 注意：之前"编造"的根因是截图根本没进 content，模型只看到空文字才凭记忆写范文。现在有截图+禁编造规则，可安全让它读正文。

    content[0].text = content[0].text

      .replace('文章正文由系统另行逐篇转录，你只需在 passage-body 里放该篇文章的第一段（1–2 句）作为占位，不要输出整篇正文，以便把输出预算全部留给题目。',

               '文章正文必须根据页面截图逐字完整转录：passage-body 里放该篇文章的完整正文（每一个自然段、每一句都要有），只能写截图里真实存在的文字，不得概括、不得凭记忆补全。')

      .replace('…只放该篇文章第一段 1–2 句作占位，完整正文由系统补入…', '…该篇文章的完整正文（从截图逐字转录）…');

  }

  // 关键：截图必须真正传给出题模型。扫描版 PDF 文字层为空，若不传截图，模型会凭记忆编造范文。

  if (!textLayerRich) {

    for (const pg of visionPages) {

      if (pg.image) content.push({ type: 'image_url', image_url: { url: String(pg.image).slice(0, 1500000), detail: 'high' } });

    }

  }

  console.log('[ieltsAI] 输入诊断:', JSON.stringify({

    pages: pages.length,

    avgChars: Math.round(avgChars),

    rich: textLayerRich,

    ocrUsed,

    ocrEngine,

    withScreenshot: content.filter(c => c.type === 'image_url').length

  }));

  // 双空保护：文字层没有内容、也没有页面截图时，没有任何原文依据，直接报错，绝不编造

  if (!textLayerRich && !content.some(c => c.type === 'image_url')) {

    throw new Error('这份 PDF 既没有可复制的文字层，也没有可用的页面截图，无法识别真实内容。请换用文字版 PDF 重新上传。');

  }

  const messageContent = content;

  const messages = [

    { role: 'system', content: '你是雅思阅读机考 HTML 转换专家。严格按雅思机考题型规范输出语义化 HTML：恰好 3 个 section，文章与题目内联。核心铁律：(0) 水印「CS 扫描全能王 / 3亿人都在用的扫描App」、剑桥出版社/联合体 branding（Cambridge University Press、Cambridge English、British Council、IDP Education 等）、Test 1 等册次标签、封面书名、Contents、页眉页脚页码一律剔除，绝不写进 HTML；(1) 题号严格 1→40 升序，不乱序不跳号；(2) 选项/词库/人名/段落字母列表整组只用一个 div.option-bank，绝不在每题重复，绝不把文章正文塞进选项；(3) 多选题 data-type=multiple 让页面生成复选框，单选 mcq，判断 tfng/ynng，匹配 matching；单选题选项必须逐行放在该题的 ul.q-options 里且字母与完整文字同一个 li，绝不塞进 option-bank；(4) 学生要填答案处一律用 span.q-blank，页面自动变输入框；(5) 判断题不要每题重复列选项；(6) Yes/No/Not Given 用 ynng，True/False/Not Given 用 tfng；(7) Example 用 div.q-example 不计题号；(8) 每组题要求用 p.q-instruction 逐字照抄；(9) 每篇开头固定为 h2.passage-title「READING PASSAGE N」全大写 + p.passage-instruction 一句考试要求 + h3.passage-article-title 文章标题，正文第一段从原文第一句开始，黑底白字 READING 标签不要输出；(10) 文章段落小标题/字母标记用 strong 或 p.notes-sub 突出。只输出 HTML，不要 JSON、Markdown 或解释。' },

    { role: 'user', content: messageContent }

  ];

  const cleanHtml = raw => String(raw || '').trim()

    .replace(/^```(?:html)?\s*/i, '').replace(/\s*```$/, '').trim();

  let html = '';

  if (!textLayerRich) {

    // 扫描版：文字层为空，唯一可信来源是截图。给视觉调用更长预算，且绝不降级到纯文字

    // （纯文字没有任何原文，模型必然凭记忆编造范文）。

    html = cleanHtml(await callQwen(messages, { maxTokens: 32000, temperature: 0, jsonMode: false, timeoutMs: 50000 }));

  } else {

    // 文字层充足（含 OCR 成功）的 PDF：用快速文本模型出题，预算放宽到 90s（云函数本身 900s）。

    // 原文都在文字层，不会编造；用纯文字消息即可，无需传截图。

    const textOnly = messages.map(m => ({

      role: m.role,

      content: Array.isArray(m.content) ? m.content.filter(c => c.type === 'text') : m.content

    }));

    try {

      html = cleanHtml(await callQwen(textOnly, { model: HTML_MODEL, maxTokens: 32000, temperature: 0, jsonMode: false, timeoutMs: 90000 }));

    } catch (e) {

      // 降级：换回默认视觉模型再试一次（例如 flash 临时不可用时）

      const firstError = e && e.message ? e.message : String(e);

      try {

        html = cleanHtml(await callQwen(textOnly, { model: DEFAULT_MODEL, maxTokens: 32000, temperature: 0, jsonMode: false, timeoutMs: 60000 }));

      } catch (e2) {

        throw new Error('AI 转换超时（快速模型：' + firstError + '；备用模型：' + (e2 && e2.message ? e2.message : String(e2)) + '）');

      }

    }

  }

  if (!/<section[\s>]/i.test(html)) throw new Error('AI 未返回 HTML 结构，请重试');

  // 常见失败：输出太长被截断，最后一篇文章（Passage 3）丢失。自动只补缺失的 section。

  const have = [...html.matchAll(/data-passage="p(\d+)"/gi)].map(m => Number(m[1]));

  const found = (html.match(/<section\b/gi) || []).length;

  const missing = [1, 2, 3].filter(n => have.indexOf(n) < 0);

  if (found < 3 && missing.length && textLayerRich && Date.now() - startedAt < 150000) {

    try {

      const repair = cleanHtml(await callQwen([

        { role: 'system', content: '你是雅思阅读 HTML 修复专家。只输出缺失的 section.passage 片段，必须是完整 HTML，不要解释，不要 Markdown。' },

        { role: 'user', content: `上一次转换只输出了 ${found} 个 section（data-passage: ${have.join(',') || '无'}）。请只输出缺失的 Reading Passage ${missing.join('、')} 的完整 <section class="passage" data-passage="pN">…</section>，正文只需第一段占位，必须包含属于它的全部题目，题型/题号/题号标注/答题要求规则与原提示一致。不要重复已有 section。` }

      ], { maxTokens: 30000, temperature: 0, jsonMode: false, timeoutMs: 12000 }));

      const sections = repair.match(/<section\b[\s\S]*?<\/section>/gi) || [];

      const add = sections.filter(sec => {

        const m = sec.match(/data-passage="p(\d+)"/i);

        return m && missing.indexOf(Number(m[1])) >= 0;

      });

      html = html + '\n' + add.join('\n');

    } catch (_) { /* 补 section 失败时后面还有正文/兜底逻辑，不影响主结果 */ }

  }

  // 完整性兜底：题号出现跳号时，让 AI 只补缺失题目并插回对应文章，避免整份重转

  const seenNums = [...html.matchAll(/data-number="(\d+)"/gi)].map(m => Number(m[1])).filter(n => n >= 1 && n <= 200);

  const maxSeen = Math.max(0, ...seenNums);

  const gaps = [];

  for (let n = 1; n <= maxSeen; n++) if (seenNums.indexOf(n) < 0) gaps.push(n);

  if (gaps.length && gaps.length <= 12 && textLayerRich && Date.now() - startedAt < 150000) {

    try {

      const fix = cleanHtml(await callQwen([

        { role: 'system', content: '你是雅思阅读题目补全专家。只输出缺失题目的 HTML 片段，不要解释，不要 Markdown，不要重复已有题目。' },

        { role: 'user', content: `已转换 HTML 中题号 ${gaps.join(',')} 缺失。请只输出这些题的完整 HTML（每题一个 <div class="q" id="qN" data-number="N" data-type="题型">…，按原文题型与题号标注规则，包含选项、答题要求、Example）。\n\n【PDF 文字层】\n${textPayload.slice(0, 60000)}\n\n【已转换 HTML】\n${html.slice(0, 60000)}` }

      ], { maxTokens: 12000, temperature: 0, jsonMode: false, timeoutMs: 12000 }));

      const blocks = extractQuestionBlocks(fix).filter(b => {

        const m = b.match(/data-number="(\d+)"/i);

        return m && gaps.indexOf(Number(m[1])) >= 0;

      });

      if (blocks.length) {

        const secs = [...html.matchAll(/<section\b[\s\S]*?<\/section>/gi)].map(m => m[0]);

        const ranges = secs.map(s => {

          const ns = [...s.matchAll(/data-number="(\d+)"/gi)].map(m => Number(m[1]));

          return { min: ns.length ? Math.min(...ns) : 0, max: ns.length ? Math.max(...ns) : 0 };

        });

        const bySec = secs.map(() => []);

        blocks.forEach(b => {

          const m = b.match(/data-number="(\d+)"/i), n = Number(m[1]);

          let idx = ranges.findIndex(r => n >= r.min && n <= r.max);

          if (idx < 0) idx = ranges.findIndex((r, i) => i === ranges.length - 1 || n < ranges[i + 1].min);

          if (idx < 0) idx = secs.length - 1;

          (bySec[idx] || bySec[secs.length - 1]).push(b);

        });

        for (let i = secs.length - 1; i >= 0; i--) {

          if (!bySec[i] || !bySec[i].length) continue;

          let sec = secs[i];

          const qm = /<div\b[^>]*\bclass\s*=\s*(["'])[^"']*\bquestions\b[^"']*\1[^>]*>/i.exec(sec);

          if (!qm) continue;

          const tagRe = /<\/?div\b[^>]*>/gi;

          tagRe.lastIndex = qm.index + qm[0].length;

          let depth = 1, t = null, end = -1;

          while ((t = tagRe.exec(sec))) {

            if (/^<div\b/i.test(t[0])) depth++;

            else { depth--; if (!depth) { end = t.index; break; } }

          }

          if (end < 0) continue;

          sec = sec.slice(0, end) + bySec[i].join('') + sec.slice(end);

          html = html.replace(secs[i], sec);

        }

      }

    } catch (_) { /* 补全失败时保留已有结果，不影响主流程 */ }

  }

  if ((html.match(/<section\b/gi) || []).length < 3) throw new Error('AI 未能输出完整 3 篇文章，请重试');

  // 正文完整性：主调用只放占位句，完整正文必须在这里写回。

  // 关键：程序化提取是同步、瞬时、100% 保真的，先立即写回；只有提取失败的篇目才尝试 AI 转录兜底。

  // 绝不能让 AI 兜底的超时把已成功提取的正文一起丢掉（那正是"只剩一句话"的原因）。

  const sectionCount = (html.match(/<section\b/gi) || []).length;

  const order = [...html.matchAll(/<section\b[^>]*data-passage="p(\d+)"[^>]*>/gi)].map(m => Number(m[1]));

  const orderFor = blocks => order.length === sectionCount

    ? order.map(n => (n >= 1 && n <= 3 ? blocks[n - 1] : undefined)) : blocks;

  let blocks = extractBodiesFromText(textPayload).map(b => (b && b.length >= 120 ? b : undefined));

  // 扫描版主调用也按截图转录正文。程序化提取与 AI 版本按「质量」择优：
  // 只更长不算数——把题目、选项、下一篇正文吞进来的长版本必须扣分淘汰。
  const cleanLen = s => String(s || '').replace(/<[^>]*>/g, '').replace(/\s+/g, '').length;

  const aiBodies = [...html.matchAll(/<div\b[^>]*\bpassage-body\b[^>]*>([\s\S]*?)<\/div>/gi)].map(m => m[1]);

  const keepAi = new Set();

  blocks = blocks.map((b, i) => {

    if (b && scoreBodyHtml(b) < 0) {
      console.log('[ieltsAI] 程序化正文混入题目/噪声，交兜底重取: passage=' + (i + 1));
      return undefined;
    }
    if (!b) return b;

    const ai = aiBodies[i] || '';

    if (cleanLen(ai) > 400 && scoreBodyHtml(ai) > scoreBodyHtml(b) + 120) {

      console.log('[ieltsAI] 保留 AI 正文（质量更高）: passage=' + (i + 1)
        + ' aiScore=' + scoreBodyHtml(ai) + ' programScore=' + scoreBodyHtml(b));

      keepAi.add(i); return undefined;

    }

    return b;

  });

  html = restorePassageBodies(html, orderFor(blocks)); // 同步写回：即使 AI 兜底失败，正文也已就位

  html = fixArticleTitles(html, orderFor(aiBodies.map(aiArticleTitle))); // 用 AI 的真实标题修正「要求被当标题」

  html = normalizePassageStructure(html, textPayload); // 头部版式固定：READING PASSAGE N / 要求 / 文章标题

  const missingIdx = blocks.map((b, i) => (b ? -1 : i)).filter(i => i >= 0 && !keepAi.has(i));

  // 有文字层或 OCR 文本足够多时才做 AI 转录兜底；扫描版正文已由主视觉调用从截图读取。

  if ((textLayerRich || cleanLen(textPayload) > 3000) && missingIdx.length && Date.now() - startedAt < 150000) {

    try {

      const aiBodies = await Promise.race([

        aiTranscribeBodies(textPayload),

        new Promise(resolve => setTimeout(() => resolve([undefined, undefined, undefined]), 20000))

      ]);

      let changed = false;

      missingIdx.forEach(i => {

        const b = aiBodies[i];

        if (b && b.length >= 120) { blocks[i] = b; changed = true; }

      });

      if (changed) {

        html = restorePassageBodies(html, orderFor(blocks));

        html = fixArticleTitles(html, orderFor(aiBodies.map(aiArticleTitle)));

        html = normalizePassageStructure(html, textPayload);

      }

    } catch (_) { /* AI 兜底失败不影响已写回的程序化正文 */ }

  }

  // 最终硬清洗：无论正文来自 PDF 文字层、OCR 还是视觉模型，都不允许中文/Test 标签留在正文。
  html = cleanPassageBodyNoiseHtml(html);

  if (opts && opts.returnSource) {
    return {
      html,
      sourceText: String(textPayload || '').slice(0, MAX_TEXT),
      sourceEngine: ocrUsed ? ocrEngine : (avgChars >= 1200 ? 'pdf-text-layer' : 'vision'),
      sourceChars: String(textPayload || '').replace(/\s+/g, '').length
    };
  }

  return html;

}



// AI 视觉定位：让 qwen-vl 看页面截图，输出每张插图/图表/地图的归一化 bbox（0-1000）。

// 用于 pdf.js 提取不到图片对象（矢量图 / 扫描图 / 图表由文字线条拼成）的情况。

async function aiLocateImages(pages) {

  if (!Array.isArray(pages) || !pages.length) throw new Error('没有收到页面截图');

  const limited = pages.slice(0, 12);

  const labels = limited.map((pg, i) => `图片 ${i + 1} 对应 Global Page ${pg.page || i + 1} / PDF Page ${pg.pdfPage || pg.page || i + 1}`);

  const content = [

    { type: 'text', text: `下面是雅思阅读试卷的页面截图，顺序与下列编号一致：\n${labels.join('\n')}\n\n请逐页找出页面上所有的"非文字图形区域"：照片、插图、图表、柱状图、地图、流程图、示意图、表格图形、带坐标轴的图等。\n要求：\n1. 不要框选正文文字段落、标题、题号、页眉页脚、纯文字列表。\n2. 每个区域输出 box 为 0-1000 的归一化坐标 [x1, y1, x2, y2]，x 从左到右、y 从上到下，x1<x2、y1<y2。\n3. caption 用一句话描述图形内容（中英文均可），便于核对。\n4. page 填写该图所在的 Global Page 数字。\n严格输出 JSON：{"regions":[{"page":1,"box":[100,200,900,500],"caption":"a diagram of ..."}]}；没有任何图形时输出 {"regions":[]}。` }

  ];

  for (const pg of limited) {

    if (pg.image) content.push({ type: 'image_url', image_url: { url: String(pg.image).slice(0, 1500000), detail: 'high' } });

  }

  const data = await callQwen([

    { role: 'system', content: '你是视觉定位专家。只输出 JSON，不要 Markdown，不要解释。坐标为 0-1000 归一化。' },

    { role: 'user', content }

  ], { maxTokens: 4000, temperature: 0, timeoutMs: 40000 });

  const regions = Array.isArray(data?.regions) ? data.regions : [];

  return regions.map((r, i) => {

    const box = (Array.isArray(r.box) ? r.box : []).map(Number);

    if (box.length < 4 || box.some(v => !Number.isFinite(v))) return null;

    const x1 = Math.max(0, Math.min(1000, box[0])), y1 = Math.max(0, Math.min(1000, box[1]));

    const x2 = Math.max(0, Math.min(1000, box[2])), y2 = Math.max(0, Math.min(1000, box[3]));

    if (x2 - x1 < 30 || y2 - y1 < 30) return null; // 过滤太小的误检

    const page = Number(r.page) || (limited[0]?.page || 1);

    return { index: i + 1, page, box: [x1, y1, x2, y2], caption: String(r.caption || '').slice(0, 200), source: 'vl' };

  }).filter(Boolean);

}



// 把「文章正文」和「题干原文」替换为占位符，只让 AI 修改骨架（题型、答题要求、标签、结构）。

// 千问无法逐字复述长正文；用占位符可保证正文零丢失，且 AI 只需处理很短的骨架。

function protectHtmlBlocks(html) {

  const blocks = [];

  const keep = body => {

    if (!body || !body.trim()) return body;

    const idx = blocks.length;

    blocks.push(body);

    return `[[BLOCK:${idx}]]`;

  };

  const src = String(html || '');

  let out = '', i = 0;

  const openRe = /<div\b[^>]*>/gi;

  let m;

  while ((m = openRe.exec(src))) {

    const open = m[0], start = m.index, after = openRe.lastIndex;

    const clsMatch = open.match(/\bclass\s*=\s*"([^"]*)"/i) || open.match(/\bclass\s*=\s*'([^']*)'/i);

    const cls = clsMatch ? clsMatch[1].split(/\s+/) : [];

    // 只保护文章正文：题目区需要允许 AI 按用户意见补题/改题型

    const protect = cls.indexOf('passage-body') >= 0;

    if (!protect) continue;

    // 深度匹配对应的 </div>，避免嵌套 div 提前截断

    const tagRe = /<\/?div\b[^>]*>/gi;

    tagRe.lastIndex = after;

    let depth = 1, t = null, end = -1;

    while ((t = tagRe.exec(src))) {

      if (/^<div\b/i.test(t[0])) depth++;

      else { depth--; if (depth === 0) { end = t.index; break; } }

    }

    if (end < 0) continue;

    const body = src.slice(after, end);

    out += src.slice(i, start) + open + keep(body) + '</div>';

    i = end + t[0].length;

    openRe.lastIndex = i;

  }

  out += src.slice(i);

  return { skeleton: out, blocks };

}

function restoreHtmlBlocks(skeleton, blocks) {

  return String(skeleton || '').replace(/\[\[BLOCK:(\d+)\]\]/g, (_, n) => {

    const v = blocks[Number(n)];

    return v === undefined ? '' : v;

  });

}



// 正文保真清洗：雅思文章正文不应出现中文，也不应出现 Test 1/2/3 等册次标签。
// 只在 passage-body 内操作；题目、选项和答题要求不动，避免误删真正的题干。
function cleanPassageBodyInner(inner) {
  let out = String(inner || '');

  // 整段/整行都是中文或册次标签时，直接删掉整个块。
  out = out.replace(/<(p|h[1-6]|li|blockquote|figcaption)\b[^>]*>([\s\S]*?)<\/\1>/gi, (all, _tag, content) => {
    const text = String(content || '')
      .replace(/<[^>]*>/g, ' ')
      .replace(/&[a-z]+;/gi, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    const zh = (text.match(/[\u3400-\u9fff]/g) || []).length;
    const en = (text.match(/[A-Za-z]/g) || []).length;
    if (zh && en < zh * 2) return ''; // 中文占多数的整块直接删；英文为主时只删中文碎片
    if (/^(?:IELTS\s+)?(?:Academic\s+)?Reading\s+Test\s*\d*\s*$/i.test(text)) return '';
    if (/^Test\s*\d+\s*$/i.test(text)) return '';
    return all;
  });

  // 英文段落里夹的中文注释/翻译：只删中文及中文标点，保留英文原句。
  out = out.replace(/[\u3400-\u9fff\u3000-\u303f\uff01-\uff65]+/g, ' ');

  // 行首或标签后的册次标签剥离；正文里正常的 test 动词/名词不受影响。
  out = out.replace(/(^|>|\n)\s*(?:IELTS\s+)?(?:Academic\s+)?Reading\s+Test\s*\d*\s*(?:[:：\-–—]\s*)?/gi, (all, prefix) => prefix);
  out = out.replace(/(^|>|\n)\s*Test\s*\d+\s*(?:[:：\-–—]\s*)?/gi, (all, prefix) => prefix);

  return out
    .replace(/\s+([.,;:!?])/g, '$1')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\n{3,}/g, '\n\n');
}

function cleanPassageBodyNoiseHtml(html) {
  let result = String(html || '');
  const bodyRe = /<div\b[^>]*\bclass\s*=\s*(["'])[^"']*\bpassage-body\b[^"']*\1[^>]*>/gi;
  const edits = [];
  let m;

  while ((m = bodyRe.exec(result))) {
    const start = m.index + m[0].length;
    const tagRe = /<\/?div\b[^>]*>/gi;
    tagRe.lastIndex = start;
    let depth = 1, t = null, end = -1;

    while ((t = tagRe.exec(result))) {
      if (/^<div\b/i.test(t[0])) depth++;
      else { depth--; if (!depth) { end = t.index; break; } }
    }
    if (end < 0) continue;
    edits.push({ start, end, inner: cleanPassageBodyInner(result.slice(start, end)) });
  }

  for (let i = edits.length - 1; i >= 0; i--) {
    const e = edits[i];
    result = result.slice(0, e.start) + e.inner + result.slice(e.end);
  }
  return result;
}

// 把各篇文章的正文原文强制写回 AI 返回的 HTML：即使 AI 改写/漏写占位符，正文也不会丢失

function restorePassageBodies(html, blocks) {

  let result = String(html || '');

  const opens = [];

  const openRe = /<section\b[^>]*>/gi;

  let m;

  while ((m = openRe.exec(result))) opens.push(m);

  for (let si = opens.length - 1; si >= 0; si--) {

    const open = opens[si];

    const start = open.index + open[0].length;

    const closeIdx = result.indexOf('</section>', start);

    if (closeIdx < 0) continue;

    const inner = result.slice(start, closeIdx);

    const block = blocks[si];

    if (block === undefined) continue;

    let newInner = inner;

    const bodyRe = /<div\b[^>]*\bclass\s*=\s*(["'])[^"']*\bpassage-body\b[^"']*\1[^>]*>/i;

    const bm = bodyRe.exec(inner);

    if (bm) {

      const tagRe = /<\/?div\b[^>]*>/gi;

      tagRe.lastIndex = bm.index + bm[0].length;

      let depth = 1, t = null, end = -1;

      while ((t = tagRe.exec(inner))) {

        if (/^<div\b/i.test(t[0])) depth++;

        else { depth--; if (!depth) { end = t.index; break; } }

      }

      if (end >= 0) newInner = inner.slice(0, bm.index) + bm[0] + block + '</div>' + inner.slice(end + t[0].length);

    } else {

      const hEnd = inner.search(/<\/header>/i);

      const at = hEnd >= 0 ? inner.indexOf('>', hEnd) + 1 : 0;

      newInner = inner.slice(0, at) + '<div class="passage-body">' + block + '</div>' + inner.slice(at);

    }

    result = result.slice(0, start) + newInner + result.slice(closeIdx);

  }

  if (blocks.length > opens.length && opens.length) {

    const extra = blocks.slice(opens.length).map(b => '<div class="passage-body">' + b + '</div>').join('');

    const lastClose = result.lastIndexOf('</section>');

    if (lastClose >= 0) result = result.slice(0, lastClose) + extra + result.slice(lastClose);

  }

  return result;

}



// 把每篇文章开头的版式固定成雅思真题样式：

//   READING PASSAGE N（全大写大标题） → 一句考试要求 → 文章标题 → 正文第一段

// AI 经常把这几项混在一起，或把黑底白字的 "READING" 标签塞进正文末尾，这里统一纠正。

// 从 AI 生成的正文里取真实文章标题（如 Endless Harvest），用于修正程序化提取把考试要求当标题的问题。
function aiArticleTitle(body) {
  const m = String(body || '').match(/<h3\b[^>]*class\s*=\s*(["'])[^"']*\bpassage-article-title\b[^"']*\1[^>]*>([\s\S]*?)<\/h3>/i);
  if (!m) return '';
  const t = String(m[2] || '').replace(/<[^>]*>/g, '').replace(/&[a-z]+;/gi, ' ').replace(/\*/g, '').replace(/\s+/g, ' ').trim();
  if (/you should spend|questions?\s*\d/i.test(t) || t.length < 3 || t.length > 100) return '';
  return t;
}

// 用 AI 的标题修正程序化正文：删掉误当标题的要求、把混在首段里的标题拆成 h3。
function fixArticleTitles(html, titles) {
  const clean = s => String(s || '').replace(/<[^>]*>/g, '').replace(/&amp;/g, '&').replace(/\*/g, '').replace(/\s+/g, ' ').trim();
  return String(html || '').replace(/<section\b([^>]*)>([\s\S]*?)<\/section>/gi, (full, attrs, inner) => {
    const pm = attrs.match(/data-passage=["']?p([123])\b/i);
    if (!pm) return full;
    const title = (titles && titles[Number(pm[1]) - 1]) || '';
    if (!title) return full;
    let out = inner;
    const hRe = /<h3\b[^>]*class\s*=\s*(["'])[^"']*\bpassage-article-title\b[^"']*\1[^>]*>([\s\S]*?)<\/h3>/i;
    // 先删掉「You should spend…/Questions N」这类被误当标题的考试要求
    out = out.replace(/<h3\b[^>]*class\s*=\s*(["'])[^"']*\bpassage-article-title\b[^"']*\1[^>]*>([\s\S]*?)<\/h3>/gi, (all, _q, txt) => {
      return /you should spend|questions?\s*\d/i.test(clean(txt)) ? '' : all;
    });
    if (hRe.test(out)) return full; // 剩下的视为正确标题
    const pRe = /<p\b[^>]*>([\s\S]*?)<\/p>/i;
    const m = pRe.exec(out);
    if (m) {
      const text = clean(m[1]);
      if (text.toLowerCase().indexOf(title.toLowerCase()) === 0 && text.length > title.length + 5) {
        const rest = text.slice(title.length).trim();
        out = out.replace(m[0], '<h3 class="passage-article-title">' + escHtml(title) + '</h3><p>' + escHtml(rest) + '</p>');
        return '<section' + attrs + '>' + out + '</section>';
      }
    }
    out = out.replace(/<div\b[^>]*\bpassage-body\b[^>]*>/i, x => x + '<h3 class="passage-article-title">' + escHtml(title) + '</h3>');
    return '<section' + attrs + '>' + out + '</section>';
  });
}

function normalizePassageStructure(html, textPayload) {

  let result = String(html || '');

  const lines = String(textPayload || '').split('\n');

  const numWord = { one: 1, two: 2, three: 3 };

  const titleRe = /^(?:reading\s+)?passage\s*[:：]?\s*([123]|one|two|three)\b/i;

  const instructions = {};

  const plainLine = s => String(s || '').trim().replace(/^\*+\s*|\s*\*+$/g, '');

  lines.forEach((line, i) => {

    const t = plainLine(line);

    const m = t.match(titleRe);

    if (!m) return;

    const n = /^\d$/.test(m[1]) ? Number(m[1]) : numWord[m[1].toLowerCase()];

    if (!n || n < 1 || n > 3 || instructions[n]) return;

    for (let k = i + 1; k < Math.min(i + 6, lines.length); k++) {

      const s = plainLine(lines[k]);

      if (/^you should spend\b/i.test(s)) { instructions[n] = s; break; }

      if (titleRe.test(s) || /^===/i.test(s)) break;

    }

  });

  const secRe = /<section\b([^>]*)>([\s\S]*?)<\/section>/gi;

  result = result.replace(secRe, (full, attrs, inner) => {

    const pm = attrs.match(/data-passage=["']?p([123])\b/i);

    if (!pm) return full;

    const n = Number(pm[1]);

    let out = inner;

    const headTitle = 'READING PASSAGE ' + n;

    const hRe = /(<h2\b[^>]*class\s*=\s*(["'])[^"']*\bpassage-title\b[^"']*\2[^>]*>)([\s\S]*?)(<\/h2>)/i;

    if (hRe.test(out)) out = out.replace(hRe, (all, open, _q, _text, close) => open + headTitle + close);

    else {

      const headOpen = /<header\b[^>]*class\s*=\s*(["'])[^"']*\bpassage-head\b[^"']*\1[^>]*>/i.exec(out);

      if (headOpen) {

        const at = headOpen.index + headOpen[0].length;

        out = out.slice(0, at) + '<h2 class="passage-title">' + headTitle + '</h2>' + out.slice(at);

      } else {

        out = '<header class="passage-head"><h2 class="passage-title">' + headTitle + '</h2></header>' + out;

      }

    }

    const instr = instructions[n];

    if (instr) {

      const instrHtml = '<p class="passage-instruction">' + escHtml(instr) + '</p>';

      // AI 可能已经照提示词输出了 passage-instruction：保留第一处并改成逐字原文，删掉重复项

      const instrRe = /<p\b[^>]*class\s*=\s*(["'])[^"']*\bpassage-instruction\b[^"']*\1[^>]*>[\s\S]*?<\/p>/gi;

      if (instrRe.test(out)) {

        instrRe.lastIndex = 0;

        let first = true;

        out = out.replace(instrRe, () => {

          if (first) { first = false; return instrHtml; }

          return '';

        });

      } else {

        const kickerRe = /<p\b[^>]*class\s*=\s*(["'])[^"']*\bpassage-kicker\b[^"']*\1[^>]*>[\s\S]*?<\/p>/i;

        if (kickerRe.test(out)) out = out.replace(kickerRe, instrHtml);

        else out = out.replace(/<\/h2>/i, '</h2>' + instrHtml);

      }

    }

    // 误把重复的考试要求当成文章标题：删掉这类 h3，真正标题由 fixArticleTitles 补回
    out = out.replace(/<h3\b[^>]*class\s*=\s*(["'])[^"']*\bpassage-article-title\b[^"']*\1[^>]*>([\s\S]*?)<\/h3>/gi, (all, _q, txt) => {
      const t = String(txt || '').replace(/<[^>]*>/g, '').replace(/&[a-z]+;/gi, ' ').replace(/\*/g, '').replace(/\s+/g, ' ').trim();
      return /you should spend|questions?\s*\d/i.test(t) ? '' : all;
    });

    // 保险：正文里若还残留 "READING" 标签行，直接去掉，避免出现在文末

    out = out.replace(/<p[^>]*>\s*READING\s*<\/p>/gi, '');

    return '<section' + attrs + '>' + out + '</section>';

  });

  return result;

}



// 从片段里提取完整的 div.q 块（支持内部嵌套 div，避免非贪婪正则截断）

function extractQuestionBlocks(fragment) {

  const out = [];

  const re = /<div\b[^>]*\bclass\s*=\s*(["'])[^"']*\bq\b[^"']*\1[^>]*>/gi;

  let m;

  while ((m = re.exec(String(fragment || '')))) {

    const tagRe = /<\/?div\b[^>]*>/gi;

    tagRe.lastIndex = re.lastIndex;

    let depth = 1, t = null, end = -1;

    while ((t = tagRe.exec(fragment))) {

      if (/^<div\b/i.test(t[0])) depth++;

      else { depth--; if (!depth) { end = t.index; break; } }

    }

    if (end < 0) continue;

    out.push(fragment.slice(m.index, end + t[0].length));

    re.lastIndex = end + t[0].length;

  }

  return out;

}



// 按用户修改意见调整已有 HTML（无需重新识别 PDF）

async function aiEditHtml(html, instruction) {

  const src = String(html || '').trim();

  const advice = String(instruction || '').trim();

  if (!src) throw new Error('没有可修改的 HTML');

  if (!advice) throw new Error('请填写修改意见');

  const { skeleton, blocks } = protectHtmlBlocks(src);

  const raw = await callQwen([

    { role: 'system', content: '你是雅思阅读 HTML 编辑专家。用户给出 HTML 骨架与修改意见，请按意见修改并输出完整 HTML。骨架中的 [[BLOCK:n]] 代表文章正文，会被系统自动还原，不要改写、删除或新增这些占位符。除正文外，题目 div.q、答题要求 p.q-instruction、题号标签 p.questions-label、选项 ul.q-options、填空 span.q-blank、Heading/词库 div.option-bank、示例 div.q-example 都可以按需修改。若用户指出题目缺失并提供了题目原文，请按提供内容补上对应的 div.q，题号保持连续、结构与原试卷一致；不要拆分或复制 option-bank。图片标记 [[IMAGE:n]] 原样保留且每个只用一次。不要输出表单控件、JSON、Markdown 或解释，只输出修改后的完整 HTML。' },

    { role: 'user', content: `【修改意见】\n${advice}\n\n【HTML 骨架（保留 [[BLOCK:n]] 占位符；题目区可增补）】\n${skeleton.slice(0, 120000)}` }

  ], { maxTokens: 20000, temperature: 0.2, jsonMode: false });

  let out = String(raw || '').trim();

  out = out.replace(/^```(?:html)?\s*/i, '').replace(/\s*```$/, '').trim();

  // 强制写回正文原文，并清掉 AI 可能遗留/重复的占位符——不再因占位符变化而报错

  out = restorePassageBodies(out, blocks).replace(/\[\[BLOCK:\d+\]\]/g, '');
  out = cleanPassageBodyNoiseHtml(out);

  if (!/<section[\s>]/i.test(out)) throw new Error('AI 未返回有效 HTML，请重试或换个说法');

  return out;

}



async function aiParseOnePdf(pages, fileInfo, fileIndex, totalFiles) {

  if (!Array.isArray(pages) || !pages.length) throw new Error(`第 ${fileIndex} 个 PDF 没有可识别的页面`);

  const name = fileInfo?.name || `PDF ${fileIndex}`;

  const imageDescriptors = pages.flatMap(pg => (pg.images || []).map((img, i) => ({

    marker: `[[IMAGE:${img.index || i + 1}]]`, page: pg.page,

    pdfPage: pg.pdfPage || pg.page, nearText: img.nearText || ''

  })));

  const textPayload = pages.map(pg => {

    const label = `PDF Page ${pg.pdfPage || pg.page} (Global Page ${pg.page})`;

    return `=== ${label} ===\n${pg.text || ''}`;

  }).join('\n\n').slice(0, 60000);

  const content = [

    { type: 'text', text: `请从这一个 PDF 中提取其中包含的雅思阅读文章和对应题目。\n\n这是第 ${fileIndex}/${totalFiles} 个 PDF，只处理这一个文件。它会和其他 PDF 合并成一套完整 IELTS Academic Reading Test。通常每个 PDF 含 1 篇文章及其题目；如果一个 PDF 中含多篇文章，请全部提取，不要遗漏。不要输出不属于这个 PDF 的内容，也不要输出答案页或解析。\n\n文件名：${name}\n\n文字层：\n${textPayload}\n\n图片清单（必须在对应文章 HTML 中用 marker 原样插入到正确位置，且每个 marker 只使用一次）：\n${JSON.stringify(imageDescriptors)}\n\n请严格输出 JSON：\n{\n  "title":"本文件试卷标题",\n  "passages":[{"title":"Reading Passage 1","html":"这篇文章的完整段落 HTML，插图处写 [[IMAGE:n]]"}],\n  "questions":[{"passageIndex":1,"number":1,"type":"mcq|multiple|tfng|ynng|matching|completion|short-answer|diagram","prompt":"题干","context":"","options":["A ...","B ..."],"wordLimit":2,"maxAnswers":2,"answer":[]}],\n  "images":[]\n}\nquestions 中的 passageIndex 必须是上面 passages 数组中对应文章的 1-based 序号；如果无法判断，填 1。题号在本文件内从 1 开始连续编号。\n题型规则：True/False/Not Given 用 tfng；Yes/No/Not Given 用 ynng；标题匹配、段落匹配、句子结尾匹配、人名匹配用 matching；摘要/笔记/图表/流程填空用 completion 或 diagram；简答题用 short-answer；单选 mcq；多选 multiple。每个空格/判断句/匹配项都必须是独立题目，不要遗漏任何题目。` }

  ];

  for (const pg of pages.slice(0, 12)) {

    if (pg.image) content.push({ type: 'image_url', image_url: { url: String(pg.image).slice(0, 4000000), detail: 'high' } });

  }

  return await callQwen([

    { role: 'system', content: '你是 OCR 与雅思试题结构化专家。一次只处理一份 PDF，可提取其中一篇或多篇文章；输出必须是可被 JSON.parse 解析的纯 JSON，不要 Markdown。' },

    { role: 'user', content }

  ], { maxTokens: 20000, temperature: 0 });

}



async function aiParsePdfBatch(groups) {

  if (!Array.isArray(groups) || !groups.length) throw new Error('没有收到 PDF 文件分组');

  const parts = [];

  for (let i = 0; i < groups.length; i++) {

    const g = groups[i];

    const pages = Array.isArray(g?.pages) ? g.pages : [];

    const parsed = await aiParseOnePdf(pages, g?.file || {}, i + 1, groups.length);

    parts.push({ pages, parsed });

  }

  const passages = [], questions = [], images = [];

  parts.forEach((part, i) => {

    const p = part.parsed || {};

    const localPassages = Array.isArray(p.passages) ? p.passages.slice() : (p.passage ? [p.passage] : []);

    if (!localPassages.length) localPassages.push({ title: `Reading Passage ${passages.length + 1}`, html: '' });

    const localMap = {};

    localPassages.forEach((lp, j) => {

      const globalId = `p${passages.length + 1}`;

      passages.push({

        id: globalId,

        title: lp.title || `Reading Passage ${passages.length + 1}`,

        page: lp.page || part.pages[0]?.page || j + 1,

        html: lp.html || ''

      });

      localMap[j + 1] = globalId;

      if (lp.id) localMap[String(lp.id)] = globalId;

    });

    const fallbackPid = localMap[1] || passages[0]?.id || 'p1';

    const qs = Array.isArray(p.questions) ? p.questions : [];

    qs.forEach(q => {

      const n = questions.length + 1;

      const rawPid = q.passageId || q.passageIndex || 1;

      let pid = localMap[rawPid] || localMap[String(rawPid)] || fallbackPid;

      if (!passages.some(x => x.id === pid)) pid = fallbackPid;

      questions.push({

        ...q,

        id: `q${n}`,

        number: n,

        passageId: pid,

        options: Array.isArray(q.options) ? q.options : [],

        answer: Array.isArray(q.answer) ? q.answer : (q.answer ? [q.answer] : [])

      });

    });

    images.push(...part.pages.flatMap(pg => (pg.images || [])));

  });

  while (passages.length < 3) {

    const n = passages.length + 1;

    passages.push({ id: `p${n}`, title: `Reading Passage ${n}`, page: n, html: '' });

  }

  const numberById = Object.fromEntries(questions.map(q => [q.id, q.number]));

  const sections = passages.map((p, i) => {

    const ids = questions.filter(q => q.passageId === p.id).map(q => q.id);

    if (!ids.length) return null;

    const nums = ids.map(id => numberById[id]);

    return {

      id: `s${i + 1}`, passageId: p.id,

      instruction: `Questions ${Math.min(...nums)}-${Math.max(...nums)}`,

      questionIds: ids

    };

  }).filter(Boolean);

  return {

    title: parts[0]?.parsed?.title || 'IELTS Academic Reading Test',

    instructions: 'You should spend about 20 minutes on each passage.',

    timeLimitMinutes: 60,

    passages, sections, questions, images

  };

}



async function aiGenerateAnswers(content) {

  if (!content || !Array.isArray(content.questions)) throw new Error('请先保存题目内容');

  const questions = content.questions.map(q => ({

    id: q.id, number: q.number, type: q.type, prompt: q.prompt,

    context: q.context || '', options: q.options || [], wordLimit: q.wordLimit || null

  }));

  const passages = (content.passages || []).map(x => ({ id: x.id, title: x.title, html: x.html }));

  const result = await callQwen([

    { role: 'system', content: '你是严谨的雅思阅读出题与答案审核专家。根据文章和题目给出每题正确答案。只输出 JSON。' },

    { role: 'user', content: `文章：\n${JSON.stringify(passages).slice(0, 40000)}\n\n题目：\n${JSON.stringify(questions).slice(0, 40000)}\n\n请输出 JSON：{"answers":{"题目ID":答案}}。单选题答案为字符串；多选题答案为字符串数组；填空题答案尽可能使用文章原文，多个可接受答案用 | 分隔。` }

  ], { maxTokens: 6000 });

  if (!result.answers || typeof result.answers !== 'object') throw new Error('AI 未返回 answers 字段');

  const answers = {};

  content.questions.forEach(q => {

    const value = result.answers[q.id];

    if (value !== undefined) answers[q.id] = Array.isArray(value) ? value : String(value);

  });

  return answers;

}



/* 从「整页 HTML 模式」保存的试卷中直接生成答案，按题号（而不是 qid）返回 */

/* ============ 联网获取剑桥雅思公开答案（多来源交叉核对） ============ */

// 目录里 Volume N = Cambridge IELTS N，Test n = 该书 Test n。
// 同一套题的答案由出版社公开，多个网站各自转录；两个独立来源一致时远比 AI 从 OCR 文本推算可靠。

// 归一化用于比对：大小写、冠词、斜杠/竖线可接受答案、括注统一
function normalizeAnswerKey(v) {
  return String(v == null ? '' : v)
    .toLowerCase()
    .replace(/\([^)]*\)/g, '')          // (wooden) pulleys → pulleys
    .replace(/\bthe\s+|\ba\s+|\ban\s+/g, '')
    .replace(/[^a-z0-9\u4e00-\u9fa5]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

// "echoes|obstacles" 与 "echoes" 视为一致：可接受答案集合有交集即算一致
function answerKeyMajority(a, b) {
  const parts = x => String(x == null ? '' : x).split(/[|/]/).map(normalizeAnswerKey).filter(Boolean);
  const pa = parts(a), pb = parts(b);
  if (!pa.length || !pb.length) return null;
  return pa.some(x => pb.includes(x)) ? (parts(a)[0] ? a : null) : null;
}

// 来源 1：langujet（答案表结构稳定：题号在 <th scope="row"><span>N</span>，答案在该行最后一个 <td>）
async function fetchLangujetAnswers(book, test) {
  const url = `https://langujet.com/cambridge-reading-analysis/cambridge-${Number(book)}/test-${Number(test)}/`;
  try {
    const res = await fetch(url, {
      headers: { 'User-Agent': 'Mozilla/5.0 (compatible; IELTS-Marker/1.0)' },
      signal: AbortSignal.timeout(20000)
    });
    if (!res.ok) return null;
    const html = await res.text();
    const idx = html.toLowerCase().indexOf('answer key (questions');
    if (idx < 0) return null;
    let section = html.slice(idx, idx + 160000);
    const tblEnd = section.indexOf('</table>');
    if (tblEnd > 0) section = section.slice(0, tblEnd);
    const answers = {};
    const rowRe = /<tr[^>]*>([\s\S]*?)<\/tr>/gi;
    let m;
    while ((m = rowRe.exec(section))) {
      const row = m[1];
      const numM = row.match(/<th[^>]*scope="row"[^>]*>[\s\S]*?<span[^>]*>\s*(\d+)\s*<\/span>/i);
      if (!numM) continue;
      const tds = [...row.matchAll(/<td[^>]*>([\s\S]*?)<\/td>/gi)];
      if (!tds.length) continue;
      let ans = tds[tds.length - 1][1]
        .replace(/<[^>]+>/g, ' ')
        .replace(/&nbsp;/g, ' ')
        .replace(/&amp;/g, '&')
        .replace(/&#(\d+);/g, (_, d) => String.fromCharCode(Number(d)))
        .replace(/\s+/g, ' ')
        .trim();
      // "echoes Also accepted: obstacles" → "echoes|obstacles"（阅卷时 | 表示可接受答案）
      ans = ans.replace(/\s*Also accepted:\s*(.+)$/i, (_, alt) => '|' + String(alt).trim());
      // "F (confidence)" 这类括注去掉，只留选项字母
      ans = ans.replace(/\s*\([^)]*\)\s*$/g, '').trim();
      if (ans) answers[numM[1]] = ans;
    }
    if (Object.keys(answers).length < 30) return null;
    return { answers, count: Object.keys(answers).length, name: 'langujet.com', url };
  } catch (e) {
    console.log('[ieltsApi2] langujet 答案获取失败: ' + (e && e.message ? e.message : String(e)));
    return null;
  }
}

// 来源 2：ieltsprogress（一页含全书 4 个 Test，按 Test 段落截取后解析 "1. B" 形式）
async function fetchIeltsProgressAnswers(book, test) {
  const url = `https://ieltsprogress.com/cambridge-${Number(book)}-reading-test-1-2-3-4-answers/`;
  try {
    const res = await fetch(url, {
      headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36' },
      signal: AbortSignal.timeout(25000)
    });
    if (!res.ok) return null;
    const html = await res.text();
    const startId = `id="Reading_Test_${Number(test)}_Answers"`;
    const at = html.indexOf(startId);
    if (at < 0) return null;
    let section = html.slice(at, at + 30000);
    // 截到下一个 Test 标题，避免把别的 Test 答案混进来
    const next = section.indexOf('id="Reading_Test_' + (Number(test) + 1) + '_Answers"');
    if (next > 0) section = section.slice(0, next);
    let plain = section.replace(/<[^>]+>/g, '\n').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&');
    plain = plain.replace(/\n\s*\n+/g, '\n');
    const answers = {};
    const re = /^\s*(\d{1,2})\.\s*(.+?)\s*$/gm;
    let m;
    while ((m = re.exec(plain))) {
      const n = Number(m[1]);
      if (n < 1 || n > 40) continue;
      let ans = String(m[2])
        .replace(/\(wooden\)\s*/i, '').replace(/\(accomplished\)\s*/i, '').replace(/\(modern\)\s*/i, '')
        .replace(/[\u2013\u2014-]/g, ' ')  // echoes-obstacles → echoes obstacles
        .replace(/\s+/g, ' ').trim();
      ans = ans.replace(/\s*\/\s*/g, '|').replace(/\s+or\s+/gi, '|');
      if (ans) answers[String(n)] = ans;
    }
    if (Object.keys(answers).length < 30) return null;
    return { answers, count: Object.keys(answers).length, name: 'ieltsprogress.com', url };
  } catch (e) {
    console.log('[ieltsApi2] ieltsprogress 答案获取失败: ' + (e && e.message ? e.message : String(e)));
    return null;
  }
}

// 抓两个来源并逐题交叉核对；两源一致的题最可靠，冲突题标记出来供老师人工确认
async function fetchOnlineAnswers(book, test) {
  const [a, b] = await Promise.all([
    fetchLangujetAnswers(book, test),
    fetchIeltsProgressAnswers(book, test)
  ]);

  if (!a && !b) return null;

  const conflicts = [];
  const agreed = {};

  if (a && b) {
    for (let n = 1; n <= 40; n++) {
      const k = String(n);
      if (a.answers[k] === undefined || b.answers[k] === undefined) continue;
      if (answerKeyMajority(a.answers[k], b.answers[k])) {
        agreed[k] = a.answers[k]; // 保留含 "Also accepted" 的更完整版本
      } else {
        conflicts.push({ number: n, a: a.answers[k], b: b.answers[k] });
      }
    }
  }

  const primary = a || b;
  const sources = [a, b].filter(Boolean).map(x => x.name);

  return {
    answers: primary.answers,               // 默认用主源；冲突题由调用方决定
    agreed,
    conflicts,
    crossChecked: !!(a && b),
    count: primary.count,
    agreeCount: Object.keys(agreed).length,
    source: 'Cambridge ' + Number(book) + ' Test ' + Number(test) + ' · ' + sources.join(' + '),
    sourceUrl: a ? a.url : b.url,
    url: a ? a.url : b.url
  };
}

/* ============ 联网查找相似剑桥原文 + DeepSeek 语义比对 ============ */
// 说明：DeepSeek 本身不联网。云函数先用公开搜索页/剑桥答案站找到候选网页并抓取正文，
// 再把「识别版 + 网页候选版」一起交给 DeepSeek，由它做语义相似度判断和结构化提取。

function decodeEntities(s) {
  const named = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ndash: '–', mdash: '—', lsquo: '‘', rsquo: '’', ldquo: '“', rdquo: '”', hellip: '…' };
  return String(s || '')
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&([a-z]+);/gi, (m, n) => named[n.toLowerCase()] !== undefined ? named[n.toLowerCase()] : m);
}

function normalizeSearchUrl(raw, base) {
  try {
    const u = new URL(String(raw), base || 'https://example.com');
    if (!/^https?:$/i.test(u.protocol)) return '';
    u.hash = '';
    for (const k of [...u.searchParams.keys()]) {
      if (/^(utm_|fbclid|gclid|msclkid|ref$|ref_src|spm$)/i.test(k)) u.searchParams.delete(k);
    }
    return u.toString();
  } catch (_) { return ''; }
}

function htmlPageToText(html) {
  let s = String(html || '')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(script|style|noscript|svg|nav|footer|header|aside|form|button|iframe)[^>]*>[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<\s*br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|h[1-6]|tr|table|section|article|blockquote|pre)>/gi, '\n');
  s = s.replace(/<[^>]+>/g, ' ');
  s = decodeEntities(s)
    .replace(/\u200b/g, '')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n[ \t]+/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return s.slice(0, 140000);
}

function tokenizeWords(s) {
  return String(s || '')
    .toLowerCase()
    .replace(/[‘’]/g, "'")
    .match(/[a-z0-9]+(?:['’-][a-z0-9]+)*|[\u4e00-\u9fff]+/g) || [];
}

function textSimilarity(a, b) {
  const A = tokenizeWords(a), B = tokenizeWords(b);
  if (!A.length || !B.length) return 0;
  const sa = new Set(A), sb = new Set(B);
  let inter = 0;
  sa.forEach(w => { if (sb.has(w)) inter++; });
  const union = new Set([...sa, ...sb]).size || 1;
  const jaccard = inter / union;
  const containment = inter / Math.min(sa.size, sb.size);
  return Math.round(Math.min(100, (jaccard * 0.58 + containment * 0.42) * 100));
}

function cleanPhrase(text, max = 96) {
  let s = String(text || '')
    .replace(/\[\[IMAGE:\d+\]\]/g, ' ')
    .replace(/READING PASSAGE\s*\d+/gi, ' ')
    .replace(/You should spend[\s\S]*?below\.?/i, ' ')
    .replace(/^\s*[A-D]\s+(?=[A-Z])/, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return s.slice(0, max);
}

function relevantWindow(text, target, maxChars = 22000) {
  const paras = String(text || '').split(/\n+/).map(x => x.trim()).filter(Boolean);
  if (!paras.length) return String(text || '').slice(0, maxChars);
  const keys = tokenizeWords(target).slice(0, 120);
  if (!keys.length) return paras.slice(0, 30).join('\n').slice(0, maxChars);
  let best = 0, bestScore = -1;
  paras.slice(0, 400).forEach((p, i) => {
    const low = p.toLowerCase();
    let hit = 0;
    keys.forEach(k => { if (low.includes(k)) hit++; });
    const score = hit / Math.sqrt(keys.length);
    if (score > bestScore) { bestScore = score; best = i; }
  });
  const start = Math.max(0, best - 2);
  let out = '';
  for (let i = start; i < paras.length && out.length < maxChars; i++) {
    out += paras[i] + '\n';
    if (i > best + 10 && out.length > maxChars * 0.4) break;
  }
  return out.trim();
}

function parseSearchAnchors(html, base) {
  const out = [];
  const re = /<a[^>]+href=["']([^"']+)["'][^>]*>([\s\S]{0,400}?)<\/a>/gi;
  let m;
  while ((m = re.exec(String(html || ''))) && out.length < 20) {
    const url = normalizeSearchUrl(decodeEntities(m[1]), base);
    const title = htmlPageToText(m[2]).replace(/\s+/g, ' ').trim();
    if (!url || title.length < 8) continue;
    if (/bing\.com|google\.|duckduckgo|brave\.com|ecosia|startpage|mojeek|yahoo\.com|baidu\.com|taobao|alipay|zhihu\.com|facebook|twitter|x\.com|instagram|youtube|pinterest/i.test(url)) continue;
    out.push({ url, title });
  }
  return out;
}

function parseBingRss(xml) {
  const out = [];
  const re = /<item>([\s\S]*?)<\/item>/gi;
  let m;
  while ((m = re.exec(String(xml || ''))) && out.length < 20) {
    const item = m[1];
    const title = htmlPageToText((item.match(/<title>([\s\S]*?)<\/title>/i) || [])[1] || '').trim();
    const url = normalizeSearchUrl(decodeEntities((item.match(/<link>([\s\S]*?)<\/link>/i) || [])[1] || ''), 'https://www.bing.com');
    if (url && title) out.push({ url, title });
  }
  return out;
}

async function fetchWebPage(url, timeoutMs = 16000) {
  const res = await fetch(url, {
    headers: {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0 Safari/537.36',
      'Accept-Language': 'en-US,en;q=0.9,zh-CN;q=0.6'
    },
    signal: AbortSignal.timeout(timeoutMs)
  });
  if (!res.ok) throw new Error('HTTP ' + res.status);
  return await res.text();
}

async function searchWeb(query) {
  const q = encodeURIComponent(query);
  const engines = [
    { name: 'Bing', url: 'https://www.bing.com/search?q=' + q + '&setlang=en-US&cc=us&count=10' },
    { name: 'DuckDuckGo', url: 'https://html.duckduckgo.com/html/?q=' + q },
    { name: 'Brave', url: 'https://search.brave.com/search?q=' + q + '&source=web' }
  ];
  const settled = await Promise.allSettled(engines.map(async e => {
    const html = await fetchWebPage(e.url, 13000);
    let results = /<rss/i.test(html) ? parseBingRss(html) : parseSearchAnchors(html, e.url);
    if (!results.length) {
      const rss = await fetchWebPage('https://www.bing.com/search?q=' + q + '&format=rss', 10000).catch(() => '');
      if (rss) results = parseBingRss(rss);
    }
    return { name: e.name, results };
  }));
  const used = [];
  const all = [];
  settled.forEach((r, i) => {
    if (r.status !== 'fulfilled') return;
    used.push(engines[i].name);
    all.push(...r.value.results);
  });
  return { results: all, engines: used };
}

function targetedCandidates(meta) {
  const book = Number(meta && meta.book), test = Number(meta && meta.test) || 1;
  if (!book || book < 1 || book > 25) return [];
  const list = [
    { url: `https://langujet.com/cambridge-reading-analysis/cambridge-${book}/test-${test}/`, title: `Langujet Cambridge ${book} Test ${test}` },
    { url: `https://ieltsextremes.com/cambridge-${book}-reading-test-${test}-answers/`, title: `IELTS Extremes Cambridge ${book} Test ${test}` },
    { url: `https://theieltsbridge.com/ielts-cambridge-${book}-test-${test}-academic-reading-answers/`, title: `IELTS Bridge Cambridge ${book} Test ${test}` },
    { url: `https://ieltsprogress.com/cambridge-${book}-reading-test-1-2-3-4-answers/`, title: `IELTS Progress Cambridge ${book} Reading` }
  ];
  if (book === 7 && test === 1) {
    list.push({ url: 'https://www.xz-edu.com/lang/content-3-15109.html', title: '剑桥雅思 7 Test 1 原文及解析' });
  }
  return list;
}

function buildMatchQueries(passage, meta) {
  const queries = [];
  const phrase = cleanPhrase(passage.text, 86);
  const title = String(passage.title || '').replace(/\s+/g, ' ').trim();
  const book = Number(meta && meta.book), test = Number(meta && meta.test);
  if (phrase.length >= 24) queries.push('"' + phrase + '" IELTS reading');
  if (title && title.length >= 4 && !/you should spend|questions?\s*\d|reading passage/i.test(title)) {
    queries.push('"' + title + '" Cambridge IELTS reading passage');
  }
  if (book && test) queries.push(`Cambridge IELTS ${book} Test ${test} reading passage ${passage.index || 1}`);
  return queries.slice(0, 3);
}

async function fetchCandidate(url, title, passage) {
  const html = await fetchWebPage(url, 16000);
  const text = htmlPageToText(html);
  if (text.length < 400) return null;
  const passageText = relevantWindow(text, passage.text, 24000);
  const questionsText = relevantWindow(text, passage.questionsText || '', 14000);
  const combined = passageText + '\n' + questionsText;
  if (combined.replace(/\s/g, '').length < 300) return null;
  const textPassageScore = textSimilarity(passage.text, passageText);
  const textQuestionScore = textSimilarity(passage.questionsText || '', questionsText);
  if (Math.max(textPassageScore, textQuestionScore) < 12) return null;
  try { const u = new URL(url); var domain = u.hostname.replace(/^www\./, ''); } catch (_) { var domain = ''; }
  return {
    url, domain, title: title || domain,
    passageText, questionsText,
    textPassageScore, textQuestionScore,
    combinedScore: Math.round(textPassageScore * 0.62 + textQuestionScore * 0.38)
  };
}

function clampScore(v, fallback) {
  const n = Number(v);
  if (!Number.isFinite(n)) return Number(fallback) || 0;
  return Math.max(0, Math.min(100, Math.round(n)));
}

async function aiAnalyzeCandidates(passage, candidates) {
  const briefs = candidates.map((c, i) => ({
    id: i, url: c.url, title: c.title,
    passageText: String(c.passageText || '').slice(0, 13000),
    questionsText: String(c.questionsText || '').slice(0, 9000),
    textPassageScore: c.textPassageScore, textQuestionScore: c.textQuestionScore
  }));
  const recognized = {
    title: passage.title || '',
    passage: String(passage.text || '').slice(0, 16000),
    questions: Array.isArray(passage.questions) ? passage.questions.slice(0, 45) : [],
    questionsText: String(passage.questionsText || '').slice(0, 10000)
  };
  const raw = await callQwen([
    { role: 'system', content: '你是严谨的雅思阅读原文核对专家。你会收到“当前识别版”和多个网页候选版，请判断哪些网页包含同一篇文章及同一组题目。只输出 JSON。' },
    { role: 'user', content: `【当前识别版】\n${JSON.stringify(recognized).slice(0, 34000)}\n\n【网页候选版（id 对应数组下标）】\n${JSON.stringify(briefs).slice(0, 70000)}\n\n请输出严格 JSON 对象：{"results":[{"id":0,"isMatch":true,"passageSimilarity":92,"questionSimilarity":88,"onlineTitle":"网页上的真实标题","passage":"从网页文本中提取的该篇文章正文；没有完整正文就提取最相关片段","questions":[{"number":"1","text":"题目原文","options":["A ...","B ..."]}],"questionsText":"网页上题目与选项的纯文本","notes":"简短说明差异/可信度"}]}。\n评分规则：同一篇文章、只是 OCR 错词/大小写/排版差异，给 85-100；内容大部分一致但有缺段或换词，给 65-84；主题相似但不是同一篇，给 30-64；无关，给 0-29。题目相似度只看题干与选项内容是否相同，不看答案。若网页没有题目，questionSimilarity 应低于 30。不要编造网页中不存在的正文或题目。` }
  ], { maxTokens: 16000, temperature: 0.1, jsonMode: true, timeoutMs: 45000 });

  const list = Array.isArray(raw && raw.results) ? raw.results
    : Array.isArray(raw && raw.candidates) ? raw.candidates
    : [];
  return candidates.map((c, i) => {
    const a = list.find(x => Number(x && x.id) === i) || {};
    const passageScore = clampScore(a.passageSimilarity, c.textPassageScore);
    const questionScore = clampScore(a.questionSimilarity, c.textQuestionScore);
    const questions = Array.isArray(a.questions) ? a.questions.slice(0, 45).map(q => ({
      number: String(q && q.number || ''),
      text: String(q && q.text || ''),
      options: Array.isArray(q && q.options) ? q.options.map(String).slice(0, 8) : []
    })) : [];
    return Object.assign({}, c, {
      title: String(a.onlineTitle || c.title || '').slice(0, 200),
      matched: a.isMatch !== false && passageScore >= 40,
      passageScore, questionScore,
      passage: String(a.passage || c.passageText || '').slice(0, 32000),
      questions,
      questionsText: String(a.questionsText || c.questionsText || '').slice(0, 18000),
      notes: String(a.notes || '').slice(0, 600)
    });
  }).sort((a, b) => (b.passageScore + b.questionScore) - (a.passageScore + a.questionScore)).slice(0, 3);
}

async function findOnlineMatches(passages, meta) {
  if (!Array.isArray(passages) || !passages.length) throw new Error('没有可比对的文章');
  const enginesUsed = new Set();
  const results = await Promise.all(passages.slice(0, 3).map(async p => {
    const queries = buildMatchQueries(p, meta);
    const searchSets = await Promise.all(queries.slice(0, 2).map(q => searchWeb(q).catch(() => ({ results: [], engines: [] }))));
    const found = [];
    const seen = new Set();
    // 已知剑桥答案站优先：搜索结果常被通用百科/无关页面挤占，定向页面更可能含原文或题目。
    targetedCandidates(meta).forEach(r => { if (!seen.has(r.url)) { seen.add(r.url); found.push(r); } });
    searchSets.forEach(s => {
      (s.engines || []).forEach(n => enginesUsed.add(n));
      (s.results || []).forEach(r => {
        if (!r.url || seen.has(r.url)) return;
        seen.add(r.url); found.push(r);
      });
    });

    const fetched = (await Promise.all(found.slice(0, 10).map(r => fetchCandidate(r.url, r.title, p).catch(() => null))))
      .filter(Boolean)
      .sort((a, b) => b.combinedScore - a.combinedScore)
      .slice(0, 3);

    const candidates = fetched.length
      ? await aiAnalyzeCandidates(p, fetched).catch(e => {
          console.log('[ieltsApi2] 语义比对失败，回退文字重合度: ' + (e && e.message ? e.message : String(e)));
          return fetched.map(c => Object.assign({}, c, {
            title: c.title, matched: c.combinedScore >= 40,
            passageScore: c.textPassageScore, questionScore: c.textQuestionScore,
            passage: c.passageText, questions: [], questionsText: c.questionsText,
            notes: 'DeepSeek 语义比对暂不可用，当前显示文字重合度。'
          }));
        })
      : [];

    return {
      index: Number(p.index) || 1,
      title: String(p.title || '').slice(0, 200),
      query: queries[0] || cleanPhrase(p.text, 80),
      text: String(p.text || '').slice(0, 24000),
      questionsText: String(p.questionsText || '').slice(0, 16000),
      candidates
    };
  }));

  return {
    passages: results,
    engines: [...enginesUsed].concat(enginesUsed.size ? ['常见剑桥答案站'] : []),
    searchedAt: new Date().toISOString(),
    note: 'DeepSeek 不直接联网；云函数先检索公开网页，再由 DeepSeek 做语义提取与相似度评分。'
  };
}

async function aiGenerateHtmlAnswers(html, questions = []) {

  if (!html || !String(html).trim()) throw new Error('请先保存试卷 HTML');

  const qBrief = Array.isArray(questions) && questions.length

    ? questions.map(q => ({ number: q.number, type: q.type, prompt: String(q.prompt || '').slice(0, 300), options: q.options || [] }))

    : [];

  const result = await callQwen([

    { role: 'system', content: '你是严谨的雅思阅读答案专家。根据文章和题目给出每题正确答案。只输出 JSON，不要 Markdown。' },

    { role: 'user', content: `下面是一套雅思阅读机考试卷的 HTML（含 3 篇文章及题目）：\n${String(html).slice(0, 120000)}\n\n题目清单（供核对题号，若与 HTML 冲突以 HTML 为准）：\n${JSON.stringify(qBrief).slice(0, 20000)}\n\n请输出 JSON：{"answers":{"1":"TRUE","2":"YES","14":"iv","15":"some word"}}。规则：键必须是题号数字字符串；判断题用原文要求对应的 TRUE/FALSE/NOT GIVEN 或 YES/NO/NOT GIVEN；Heading / 匹配 / 词库题只填选项字母或罗马数字（如 iv、A）；多选题用字符串数组；填空题尽量用文章原文单词，多个可接受答案用 | 分隔。只输出你能确定的题，不要编造。` }

  ], { maxTokens: 8000 });

  if (!result.answers || typeof result.answers !== 'object') throw new Error('AI 未返回 answers 字段');

  const answers = {};

  Object.entries(result.answers).forEach(([num, value]) => {

    if (!/^\d+$/.test(String(num).trim())) return;

    if (value === undefined || value === null || value === '') return;

    answers[String(Number(num))] = Array.isArray(value) ? value.map(v => String(v)) : String(value);

  });

  if (!Object.keys(answers).length) throw new Error('AI 没有识别出任何答案，请检查 HTML 是否包含题目');

  return answers;

}



async function aiGrade(questions, studentAnswers) {

  if (!questions.length) throw new Error('没有题目');

  const result = await callQwen([

    { role: 'system', content: '你是雅思阅读阅卷老师。请逐题判断学生答案是否正确，只输出 JSON。' },

    { role: 'user', content: `题目与标准答案：\n${JSON.stringify(questions).slice(0, 40000)}\n\n学生答案：\n${JSON.stringify(studentAnswers).slice(0, 20000)}\n\n输出格式：{"results":[{"questionId":"q1","correct":true,"note":""}]}。判断时允许同义表达、单复数和冠词差异；多选题必须完全匹配。` }

  ], { maxTokens: 6000 });

  if (!Array.isArray(result.results)) throw new Error('AI 未返回 results 字段');

  return questions.map(q => {

    const found = result.results.find(r => r.questionId === q.id);

    return { questionId: q.id, correct: !!found?.correct, decidedBy: 'ai' };

  });

}



const store = require('./db.js');



const dbGet = (table, where = {}) => store.list(table, where);

const dbGetById = (table, id) => store.byId(table, id);

const dbAdd = async (table, data) => { const row = await store.insert(table, data); return row?.id; };

const dbUpdate = (table, id, data) => store.update(table, id, data);

const dbRemove = (table, id) => store.remove(table, id);



// 网关对单次请求体有约 100KB 限制，大 PDF 页面先分片写入 settings，再在云函数内组装

function assertUploadId(uploadId) {

  const id = String(uploadId || '');

  if (!/^[a-zA-Z0-9_-]{1,64}$/.test(id)) throw new Error('uploadId 无效');

  return id;

}

async function saveSetting(key, value) {

  const rows = await dbGet('ielts_lab_settings', { key });

  if (rows.length) await store.updateBy('ielts_lab_settings', { key }, { value: String(value) });

  else await dbAdd('ielts_lab_settings', { key, value: String(value) });

}

async function readUpload(uploadId) {

  const id = assertUploadId(uploadId);

  const metaKey = `upload:${id}:meta`;

  const metaRows = await dbGet('ielts_lab_settings', { key: metaKey });

  if (!metaRows.length) throw new Error('上传会话不存在或已过期，请重新识别');

  const meta = JSON.parse(metaRows[0].value || '{}');

  const total = Number(meta.total) || 0;

  if (!total || total > 600) throw new Error('上传分片数量异常');

  // 一次前缀查询取回全部分片，避免逐片串行查询把 65 秒函数超时耗光

  const rows = await store.listPrefix('ielts_lab_settings', 'key', `upload:${id}:`);

  const byIndex = new Map();

  for (const r of rows) {

    const m = /^upload:[^:]+:(\d+)$/.exec(String(r.key || ''));

    if (m) byIndex.set(Number(m[1]), r.value || '');

  }

  const chunks = [];

  for (let i = 0; i < total; i++) {

    if (!byIndex.has(i)) throw new Error(`缺少上传分片 ${i + 1}/${total}，请重新识别`);

    chunks.push(byIndex.get(i));

  }

  try { return JSON.parse(chunks.join('')); }

  catch { throw new Error('上传内容组装失败，请重新识别'); }

}

async function clearUpload(uploadId) {

  const id = assertUploadId(uploadId);

  await store.removePrefix('ielts_lab_settings', 'key', `upload:${id}:`).catch(() => {});

}



/* ============ 整页 HTML 考试：设置表承载答案、考试、答卷 ============ */

async function getSettingValue(key) {

  const rows = await dbGet('ielts_lab_settings', { key });

  return rows.length ? rows[0].value : null;

}

async function setSettingJson(key, value) {

  const text = JSON.stringify(value);

  const rows = await dbGet('ielts_lab_settings', { key });

  if (rows.length) await store.updateBy('ielts_lab_settings', { key }, { value: text });

  else await dbAdd('ielts_lab_settings', { key, value: text });

}

async function listSettings(prefix) {

  const rows = await store.listPrefix('ielts_lab_settings', 'key', prefix);

  return rows.map(r => ({ key: r.key, value: r.value }));

}

async function getExam(token) {

  const raw = await getSettingValue('exam:' + token);

  if (!raw) throw new Error('试卷链接无效或已过期');

  try { return JSON.parse(raw); } catch (_) { throw new Error('试卷链接数据损坏'); }

}

function cleanAnswerKey(v) {

  if (!v || typeof v !== 'object' || Array.isArray(v)) return {};

  const out = {};

  Object.entries(v).forEach(([k, val]) => {

    if (!/^\d+$/.test(String(k).trim())) return;

    if (val === undefined || val === null || val === '') return;

    out[String(Number(k))] = Array.isArray(val) ? val.map(x => String(x)) : String(val);

  });

  return out;

}

async function getAnswerKey(testId) {

  const raw = await getSettingValue('answer:' + testId);

  if (raw) {

    try { return cleanAnswerKey(JSON.parse(raw)); } catch (_) {}

  }

  // 老数据或老师把答案保存在题库表里时，settings 里没有 answer:<id>，这里兜底读取
  for (const table of ['ielts_catalog_tests', 'ielts_lab_tests']) {

    try {

      const test = await dbGetById(table, testId);

      if (test && test.answers && typeof test.answers === 'object') {

        const key = cleanAnswerKey(test.answers);

        if (Object.keys(key).length) return key;

      }

    } catch (_) {}

  }

  return {};

}

async function getSession(sessionToken) {

  const raw = await getSettingValue('session:' + sessionToken);

  if (!raw) throw new Error('登录已过期，请重新登录');

  try { return JSON.parse(raw); } catch (_) { throw new Error('登录状态损坏，请重新登录'); }

}

async function findAttempt(examToken, studentId) {

  const rows = await listSettings('attempt:');

  for (const r of rows) {

    try {

      const a = JSON.parse(r.value);

      if (a.examToken === examToken && Number(a.studentId) === Number(studentId)) return a;

    } catch (_) {}

  }

  return null;

}

async function saveAttempt(attempt) { await setSettingJson('attempt:' + attempt.id, attempt); }

// 学生高亮：只保留结构合法的少量记录，避免脏数据撑大答卷

function sanitizeHighlights(list) {

  if (!Array.isArray(list)) return [];

  return list.slice(0, 500).filter(h => h && ['left', 'right'].includes(h.part)

    && Number.isFinite(Number(h.start)) && Number.isFinite(Number(h.end)) && Number(h.end) > Number(h.start))

    .map(h => ({

      id: String(h.id || '').slice(0, 40),

      page: Math.max(0, Math.floor(Number(h.page) || 0)),

      part: h.part === 'right' ? 'right' : 'left',

      start: Math.max(0, Math.floor(Number(h.start))),

      end: Math.max(0, Math.floor(Number(h.end))),

      text: String(h.text || '').slice(0, 120)

    }));

}

function scoreByKey(answerKey, answers, total) {

  const report = [];

  let correct = 0;

  Object.keys(answerKey).forEach(num => {

    const ok = answersEqual({}, answers[num], answerKey[num]);

    if (ok) correct++;

    report.push({ number: num, studentAnswer: answers[num] ?? '', correctAnswer: answerKey[num], correct: ok, decidedBy: 'auto' });

  });

  const n = Number(total) || Object.keys(answerKey).length;

  return { score: correct, total: n, band: bandFor(correct, n), report };

}

// 答案键更新后，把该 Test 已提交的答卷全部按新答案键重新批改
async function regradeSubmittedAttempts(testId, answerKey) {

  const rows = await listSettings('attempt:');

  let count = 0;

  for (const r of rows) {

    let attempt;

    try { attempt = JSON.parse(r.value); } catch (_) { continue; }

    if (!attempt || !attempt.submittedAt || String(attempt.testId) !== String(testId)) continue;

    const scored = scoreByKey(answerKey, attempt.answers || {}, attempt.total || 40);

    attempt.score = scored.score;

    attempt.total = scored.total;

    attempt.band = scored.band;

    attempt.report = scored.report;

    attempt.published = true;

    await saveAttempt(attempt);

    count++;

  }

  return count;

}



async function handleApi(action, e) {

  // 数据库集合：settings / volumes / tests / students / sessions / attempts

  if (TEACHER_ONLY_ACTIONS.has(action)) await verifyTeacherSession(e.teacherToken);

  if (action === 'ping') return { ok: true, model: process.env.DEEPSEEK_MODEL || DEFAULT_MODEL, htmlModel: HTML_MODEL, keySet: !!process.env.DEEPSEEK_API_KEY, ocrModel: 'deepseek-ocr (/v1/tools/ocr)', ocrEnabled: !!process.env.DEEPSEEK_API_KEY, textin: !!(process.env.TEXTIN_APP_ID && process.env.TEXTIN_SECRET_CODE), onlineAnswers: 'langujet.com + ieltsprogress.com (dual-source cross-check)', onlineMatch: 'web search + deepseek semantic scoring' };

  if (action === 'paper.save') {
    // 老师服务端写入 paper：绕过客户端 RLS（公开角色只有 SELECT 权限）
    const id = String(e.id || '').trim();
    if (!/^[A-Za-z0-9_-]{1,120}$/.test(id)) throw new Error('paper id 无效');
    const title = String(e.title || 'IELTS Test Paper').slice(0, 300);
    const sectionIds = Array.isArray(e.section_ids) ? e.section_ids.map(String).slice(0, 200) : [];
    const snapshot = Array.isArray(e.sections_snapshot) ? e.sections_snapshot.slice(0, 200) : [];
    if (!sectionIds.length) throw new Error('试卷至少需要一个 section');
    const assignedIds = Array.isArray(e.assigned_student_ids)
      ? [...new Set(e.assigned_student_ids.map(v => String(v).trim()).filter(Boolean))].slice(0, 500)
      : [];
    const assignedNames = Array.isArray(e.assigned_student_names)
      ? [...new Set(e.assigned_student_names.map(v => String(v).trim()).filter(Boolean))].slice(0, 500)
      : [];
    const row = {
      id,
      title,
      section_ids: JSON.stringify(sectionIds),
      sections_snapshot: JSON.stringify(snapshot),
      created_at: String(e.created_at || new Date().toISOString()).slice(0, 40)
    };
    // 旧 paper 没有这两列，查看页会把它们当作“分发给所有学生”。
    if (assignedIds.length) {
      row.assigned_student_ids = JSON.stringify(assignedIds);
      row.assigned_student_names = JSON.stringify(assignedNames);
    }
    await dbAdd('ielts_papers', row);
    return { ok: true, paper: {
      id, title, section_ids: sectionIds, sections_snapshot: snapshot,
      assigned_student_ids: assignedIds, assigned_student_names: assignedNames,
      created_at: row.created_at
    } };
  }

  if (action === 'paper.update') {
    // 老师修改已有 paper：更新 sections 与分发名单，保留原 id / created_at。
    const id = String(e.id || '').trim();
    if (!/^[A-Za-z0-9_-]{1,120}$/.test(id)) throw new Error('paper id 无效');
    const existing = await store.byId('ielts_papers', id);
    if (!existing) throw new Error('paper 不存在');
    const title = String(e.title || 'IELTS Test Paper').slice(0, 300);
    const sectionIds = Array.isArray(e.section_ids) ? e.section_ids.map(String).slice(0, 200) : [];
    const snapshot = Array.isArray(e.sections_snapshot) ? e.sections_snapshot.slice(0, 200) : [];
    if (!sectionIds.length) throw new Error('试卷至少需要一个 section');
    const assignedIds = Array.isArray(e.assigned_student_ids)
      ? [...new Set(e.assigned_student_ids.map(v => String(v).trim()).filter(Boolean))].slice(0, 500)
      : [];
    const assignedNames = Array.isArray(e.assigned_student_names)
      ? [...new Set(e.assigned_student_names.map(v => String(v).trim()).filter(Boolean))].slice(0, 500)
      : [];
    if (!assignedIds.length) throw new Error('请至少选择一名分发学生');
    await dbUpdate('ielts_papers', id, {
      title,
      section_ids: JSON.stringify(sectionIds),
      sections_snapshot: JSON.stringify(snapshot),
      assigned_student_ids: JSON.stringify(assignedIds),
      assigned_student_names: JSON.stringify(assignedNames)
    });
    return { ok: true, paper: {
      id, title, section_ids: sectionIds, sections_snapshot: snapshot,
      assigned_student_ids: assignedIds, assigned_student_names: assignedNames,
      created_at: existing.created_at
    } };
  }

  if (action === 'paper.delete') {
    const id = String(e.id || '').trim();
    if (!/^[A-Za-z0-9_-]{1,120}$/.test(id)) throw new Error('paper id 无效');
    const existing = await store.byId('ielts_papers', id);
    if (!existing) throw new Error('paper 不存在');
    await store.remove('ielts_papers', id);
    await store.removeBy('ielts_reading_submissions', { paper_id: id });
    await store.removeBy('ielts_submission_times', { paper_id: id });
    await store.removeBy('ielts_reading_answer_key', { paper_id: id });
    return { ok: true, deleted: id };
  }

  // 题目录入页的结构/内容写入：浏览器只有匿名只读权限，必须由老师云函数代写。
  if (action === 'structure.save' || action === 'structure.delete' || action === 'structure.saveQuestions') {
    const STRUCTURE_TABLES = {
      category: 'ielts_categories', volume: 'ielts_volumes', test: 'ielts_tests',
      section: 'ielts_sections', question: 'ielts_questions'
    };
    const kind = String(e.kind || e.table || '').replace(/^ielts_/, '');
    const table = STRUCTURE_TABLES[kind];
    if (!table) throw new Error('structure kind 无效');
    const UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

    if (action === 'structure.saveQuestions') {
      const sectionId = String(e.sectionId || '').trim();
      if (!UUID_RE.test(sectionId)) throw new Error('section id 无效');
      const list = Array.isArray(e.questions) ? e.questions : [];
      if (list.length > 300) throw new Error('题目数量过多');
      const rows = list.map((q, i) => {
        const number = Number(q && q.number);
        if (!Number.isInteger(number) || number < 1) throw new Error('第 ' + (i + 1) + ' 题编号无效');
        const qtype = String((q && q.qtype) || '').trim();
        if (!/^[a-z0-9_]{1,40}$/.test(qtype)) throw new Error('第 ' + (i + 1) + ' 题题型无效');
        return {
          section_id: sectionId,
          number,
          qtype,
          prompt: String((q && q.prompt) || '').slice(0, 100000),
          options: Array.isArray(q && q.options) ? q.options.slice(0, 100).map(x => String(x).slice(0, 1000)) : [],
          answer: String((q && q.answer) || '').slice(0, 20000),
          explanation: String((q && q.explanation) || '').slice(0, 20000)
        };
      });
      await store.removeBy('ielts_questions', { section_id: sectionId });
      for (const row of rows) await store.insert('ielts_questions', row);
      return { ok: true, saved: rows.length };
    }

    const id = String(e.id || '').trim();
    if (action === 'structure.delete') {
      if (!UUID_RE.test(id)) throw new Error('id 无效');
      await store.remove(table, id);
      return { ok: true, deleted: id };
    }

    const ALLOWED = {
      ielts_categories: ['name'],
      ielts_volumes: ['name', 'category_id'],
      ielts_tests: ['name', 'volume_id'],
      ielts_sections: ['name', 'test_id', 'type', 'q_from', 'q_to', 'audio_url', 'passage', 'task1_text', 'task1_images', 'task2_text'],
      ielts_questions: ['section_id', 'number', 'qtype', 'prompt', 'options', 'answer', 'explanation']
    };
    const REQUIRED = {
      ielts_categories: ['name'], ielts_volumes: ['name', 'category_id'],
      ielts_tests: ['name', 'volume_id'], ielts_sections: ['name', 'test_id', 'type'],
      ielts_questions: ['section_id', 'number', 'qtype']
    };
    const raw = e.values && typeof e.values === 'object' && !Array.isArray(e.values) ? e.values : {};
    const values = {};
    for (const k of Object.keys(raw)) {
      if (!ALLOWED[table].includes(k)) continue;
      let v = raw[k];
      if (k === 'category_id' || k === 'volume_id' || k === 'test_id' || k === 'section_id') {
        v = String(v || '').trim();
        if (!UUID_RE.test(v)) throw new Error(k + ' 无效');
      } else if (k === 'number' || k === 'q_from' || k === 'q_to') {
        v = v === '' || v == null ? null : Number(v);
        if (v != null && (!Number.isInteger(v) || v < 0)) throw new Error(k + ' 无效');
      } else if (k === 'task1_images' || k === 'options') {
        v = Array.isArray(v) ? v : [];
      } else {
        v = v == null ? '' : String(v).slice(0, 200000);
      }
      values[k] = v;
    }
    if (!id) {
      for (const k of REQUIRED[table]) if (!values[k]) throw new Error(k + ' 不能为空');
      const row = await store.insert(table, values);
      return { ok: true, id: String((row && row.id) || '') };
    }
    if (!UUID_RE.test(id)) throw new Error('id 无效');
    if (Object.keys(values).length) await store.update(table, id, values);
    return { ok: true, id };
  }

  if (action === 'submission.save') {
    // 老师代填/修改学生作答：直接写入数据库，绕过客户端 RLS。
    const paperId = String(e.paper_id || '').trim();
    if (!/^[A-Za-z0-9_-]{1,120}$/.test(paperId)) throw new Error('paper id 无效');
    const paper = await store.byId('ielts_papers', paperId);
    if (!paper) throw new Error('paper 不存在');
    const studentId = String(e.student_id || '').trim();
    const studentName = String(e.student_name || '').trim();
    if (!studentId && !studentName) throw new Error('请指定学生');

    const src = e.answers && typeof e.answers === 'object' && !Array.isArray(e.answers) ? e.answers : {};
    const answers = {};
    Object.keys(src).forEach(k => {
      // 写作题 key 形如 writing_task1_<uuid>（含连字符），不能只放行下划线。
      // key 只写进 JSON，不拼进 SQL，放行安全字符集即可。
      if (!/^[A-Za-z0-9_.:-]{1,200}$/.test(String(k))) return;
      const v = src[k];
      answers[k] = typeof v === 'string' ? v.slice(0, 200000) : v;
    });
    answers.__student_name = studentName || answers.__student_name || studentId;
    if (studentId) answers.__student_id = studentId;

    const norm = v => String(v || '').trim().toLowerCase().replace(/[\s_.-]+/g, '');
    const parseAns = r => {
      const a = r && r.answers;
      if (typeof a === 'string') { try { return JSON.parse(a); } catch (_) { return {}; } }
      return a && typeof a === 'object' ? a : {};
    };
    const rows = await store.list('ielts_reading_submissions', { paper_id: paperId });
    let existing = rows.find(r => {
      const a = parseAns(r);
      const n = norm(a.__student_name);
      return n && n === norm(studentName);
    });
    if (!existing && studentId) {
      existing = rows.find(r => {
        const a = parseAns(r);
        const id = norm(a.__student_id);
        return id && id === norm(studentId);
      });
    }
    if (!existing) {
      const times = await store.list('ielts_submission_times', { paper_id: paperId });
      const trow = times.find(t => norm(t.student_name) && norm(t.student_name) === norm(studentName));
      if (trow) existing = rows.find(r => String(r.submitted_at) === String(trow.submitted_at));
    }

    const submittedAt = String(e.submitted_at || (existing && existing.submitted_at) || new Date().toISOString()).slice(0, 40);
    let submission;
    if (existing) {
      submission = await store.update('ielts_reading_submissions', existing.id, { answers: JSON.stringify(answers) });
    } else {
      submission = await store.insert('ielts_reading_submissions', {
        paper_id: paperId,
        submitted_at: submittedAt,
        answers: JSON.stringify(answers)
      });
    }
    // 无论新建还是更新，都确保有对应的计时/状态行（历史失败保存可能只留下 submission）。
    const times = await store.list('ielts_submission_times', { paper_id: paperId });
    const trow = times.find(t => norm(t.student_name) && norm(t.student_name) === norm(studentName));
    if (!trow) {
      try {
        // ielts_submission_times 的 started_at / submitted_at / time_spent_seconds /
        // time_spent_formatted / end_reason 全部是 NOT NULL，教师代填没有真实计时，
        // 用提交时刻作为起止时间、0 用时和 teacher-entered 标记补齐。
        await store.insert('ielts_submission_times', {
          paper_id: paperId,
          student_name: studentName || studentId,
          started_at: submittedAt,
          submitted_at: submittedAt,
          time_spent_seconds: 0,
          time_spent_formatted: '00:00',
          end_reason: 'teacher-entered'
        });
      } catch (timeErr) {
        // 计时记录失败不能阻断作答本身保存；答案里仍保留 __end_reason 标记。
        console.warn('submission.save: failed to insert submission time', timeErr && timeErr.message);
      }
    }
    return { ok: true, submission, created: !existing };
  }

  if (action === 'seed.demo') {

    const seed = require('./seed.js');

    await dbUpdate('ielts_lab_tests', 1, { content: seed.content, answers: seed.answers, updated_at: new Date().toISOString() });

    return { ok: true, questionCount: seed.content.questions.length };

  }

  if (action === 'bootstrap') {

    // 首次启动时自动写入 V1T1 示例题

    try {

      const sample = await dbGetById('ielts_lab_tests', 1);

      if (sample && !sample.content) {

        const seed = require('./seed.js');

        await dbUpdate('ielts_lab_tests', 1, { content: seed.content, answers: seed.answers, updated_at: new Date().toISOString() });

      }

    } catch (_) {}

    const volumes = await dbGet('ielts_lab_volumes', {});

    const tests = await dbGet('ielts_lab_tests', {});

    return {

      volumes: volumes.sort((a,b)=>a.number-b.number).map(v => ({

        id: String(v.number), number: v.number, title: v.title,

        tests: tests.filter(t => t.volume_number === v.number).sort((a,b)=>a.number-b.number).map(t => ({

          id: String(t.id), volumeId: String(v.number), number: t.number, title: t.title,

          hasContent: !!t.content, questionCount: t.content?.questions?.length || 0,

          hasAnswers: !!t.answers, updatedAt: t.updated_at

        }))

      })),

      defaultStudent: { username: 'student1', password: 'study123' }

    };

  }

  if (action === 'settings.get') {

    const rows = await dbGet('ielts_lab_settings', {});

    return Object.fromEntries(rows.map(r => [r.key, r.value]));

  }

  if (action === 'settings.set') {

    if (/^admin_/.test(String(e.key || ''))) {

      const pwdRows = await dbGet('ielts_lab_settings', { key: 'admin_password_hash' });

      if (!pwdRows.length || !verifyPassword(e.currentPassword || '', pwdRows[0].value)) throw new Error('当前管理员密码错误');

    }

    const rows = await dbGet('ielts_lab_settings', { key: e.key });

    if (rows.length) await store.updateBy('ielts_lab_settings', { key: e.key }, { value: e.value });

    else await dbAdd('ielts_lab_settings', { key: e.key, value: e.value });

    return { ok: true };

  }

  if (action === 'admin.login') {

    const userRows = await dbGet('ielts_lab_settings', { key: 'admin_username' });

    const rows = await dbGet('ielts_lab_settings', { key: 'admin_password_hash' });

    if (!userRows.length || !rows.length) return { ok: false };

    const expectedUser = userRows[0].value;

    const stored = rows[0].value;

    const userOk = String(e.username || '').trim() === expectedUser;

    return { ok: userOk && verifyPassword(e.password || '', stored) };

  }

  if (action === 'teacher.login') {

    const userRows = await dbGet('ielts_lab_settings', { key: 'admin_username' });

    const pwdRows = await dbGet('ielts_lab_settings', { key: 'admin_password_hash' });

    if (!userRows.length || !pwdRows.length) throw new Error('老师账号尚未初始化');

    const username = String(e.username || '').trim();

    if (username !== userRows[0].value || !verifyPassword(e.password || '', pwdRows[0].value)) {

      throw new Error('用户名或密码错误');

    }

    return await createTeacherSession(username);

  }

  if (action === 'teacher.verify') {

    const username = await verifyTeacherSession(e.token);

    return { ok: true, username };

  }

  if (action === 'teacher.logout') {

    await store.removeBy('ielts_lab_settings', { key: 'teacher_session:' + String(e.token || '') });

    return { ok: true };

  }

  /* ============ Writing 学生登录（与阅读共用 ielts_lab_students） ============ */

  if (action === 'writing.login') {

    const rows = await dbGet('ielts_lab_students', { username: String(e.username || '').trim() });

    const student = rows[0];

    if (!student || !verifyPassword(e.password || '', student.password_hash)) {

      throw new Error('账号或密码错误');

    }

    const token = newToken();

    const expiresAt = new Date(Date.now() + TEACHER_TOKEN_TTL_MS).toISOString();

    await setSettingJson('writing_session:' + token, {

      studentId: String(student.id), username: student.username,

      name: student.name || student.username, expiresAt,

      createdAt: new Date().toISOString()

    });

    return { token, username: student.username, name: student.name || student.username };

  }

  if (action === 'writing.verify') {

    const raw = await getSettingValue('writing_session:' + String(e.token || ''));

    if (!raw) throw new Error('请先登录');

    let session;

    try { session = JSON.parse(raw); } catch (_) { throw new Error('登录状态损坏，请重新登录'); }

    if (session.expiresAt && new Date(session.expiresAt).getTime() < Date.now()) throw new Error('登录已过期，请重新登录');

    return { ok: true, username: session.username, name: session.name };

  }

  if (action === 'writing.logout') {

    await store.removeBy('ielts_lab_settings', { key: 'writing_session:' + String(e.token || '') });

    return { ok: true };

  }

  if (action === 'admin.username') {

    const value = String(e.username || '').trim();

    if (!value) throw new Error('用户名不能为空');

    const pwdRows = await dbGet('ielts_lab_settings', { key: 'admin_password_hash' });

    if (!pwdRows.length || !verifyPassword(e.currentPassword || '', pwdRows[0].value)) throw new Error('当前管理员密码错误');

    const rows = await dbGet('ielts_lab_settings', { key: 'admin_username' });

    if (rows.length) await store.updateBy('ielts_lab_settings', { key: 'admin_username' }, { value });

    else await dbAdd('ielts_lab_settings', { key: 'admin_username', value });

    return { ok: true };

  }

  if (action === 'admin.password') {

    const rows = await dbGet('ielts_lab_settings', { key: 'admin_password_hash' });

    if (!rows.length || !verifyPassword(e.currentPassword || '', rows[0].value)) throw new Error('当前管理员密码错误');

    const value = hashPassword(e.newPassword);

    await store.updateBy('ielts_lab_settings', { key: 'admin_password_hash' }, { value });

    return { ok: true };

  }

  if (action === 'students.list') {

    const rows = await dbGet('ielts_lab_students', {});

    return { students: rows.map(s => ({

      id: String(s.id), username: s.username, name: s.name,

      password: s.password_plain || '', created_at: s.created_at

    })) };

  }

  if (action === 'students.add') {

    const username = String(e.username || '').trim();

    const password = String(e.password || '');

    const existing = await dbGet('ielts_lab_students', { username });

    if (existing.length) throw new Error('账号已存在');

    const id = await dbAdd('ielts_lab_students', {

      username, name: String(e.name || '').trim(),

      password_hash: hashPassword(password), password_plain: password,

      created_at: new Date().toISOString()

    });

    return { id: String(id) };

  }

  if (action === 'students.update') {

    const student = await dbGetById('ielts_lab_students', e.id);

    if (!student) throw new Error('学生不存在');

    const patch = { username: String(e.username || student.username).trim(), name: String(e.name || student.name).trim() };

    if (e.password) {

      patch.password_hash = hashPassword(e.password);

      patch.password_plain = String(e.password);

    }

    await dbUpdate('ielts_lab_students', e.id, patch);

    return { ok: true };

  }

  if (action === 'students.delete') {

    await dbRemove('ielts_lab_students', e.id);

    return { ok: true };

  }

  /* ========== 目录结构：category > volume > test ========== */

  if (action === 'catalog.get') {

    const cats = await dbGet('ielts_catalog_categories', {});

    const volumes = await dbGet('ielts_catalog_volumes', {});

    const tests = await dbGet('ielts_catalog_tests', {});

    return {

      categories: cats.sort((a,b)=>a.sort_order-b.sort_order || a.id-b.id).map(c => ({

        id: String(c.id), name: c.name,

        volumes: volumes.filter(v => String(v.category_id) === String(c.id)).sort((a,b)=>a.number-b.number).map(v => ({

          id: String(v.id), number: v.number, title: v.title, categoryId: String(c.id),

          tests: tests.filter(t => String(t.category_id) === String(c.id) && Number(t.volume_number) === Number(v.number)).sort((a,b)=>a.number-b.number).map(t => ({

            id: String(t.id), number: t.number, title: t.title,

            volumeId: String(v.id), categoryId: String(c.id),

            hasHtml: !!t.html, updatedAt: t.updated_at

          }))

        }))

      }))

    };

  }

  if (action === 'catalog.init') {

    // 初始化默认 category = Cambridge，volume 1-21，每个 volume 下 test 1-4

    let cats = await dbGet('ielts_catalog_categories', {});

    if (!cats.length) {

      const id = await dbAdd('ielts_catalog_categories', { name: 'Cambridge', sort_order: 1, created_at: new Date().toISOString() });

      cats = await dbGet('ielts_catalog_categories', {});

    }

    const cat = cats[0];

    const cid = cat.id;

    const existingVolumes = await dbGet('ielts_catalog_volumes', { category_id: cid });

    for (let n = 1; n <= 21; n++) {

      let vol = existingVolumes.find(v => Number(v.number) === n);

      if (!vol) {

        const vid = await dbAdd('ielts_catalog_volumes', { category_id: cid, number: n, title: 'Volume ' + n, created_at: new Date().toISOString() });

        vol = { id: vid, number: n };

      }

      const existingTests = await dbGet('ielts_catalog_tests', { category_id: cid, volume_number: n });

      for (let t = 1; t <= 4; t++) {

        if (!existingTests.some(x => Number(x.number) === t)) {

          await dbAdd('ielts_catalog_tests', { category_id: cid, volume_number: n, number: t, title: 'Test ' + t, content: null, html: null, created_at: new Date().toISOString() });

        }

      }

    }

    return { ok: true, categoryId: String(cid) };

  }

  if (action === 'category.add') {

    const name = String(e.name || '').trim();

    if (!name) throw new Error('分类名称不能为空');

    const id = await dbAdd('ielts_catalog_categories', { name, sort_order: Number(e.sortOrder) || 99, created_at: new Date().toISOString() });

    return { id: String(id) };

  }

  if (action === 'category.rename') {

    const name = String(e.name || '').trim();

    if (!name) throw new Error('分类名称不能为空');

    await dbUpdate('ielts_catalog_categories', e.id, { name });

    return { ok: true };

  }

  if (action === 'category.delete') {

    const vols = await dbGet('ielts_catalog_volumes', { category_id: e.categoryId });

    for (const v of vols) await store.removeBy('ielts_catalog_tests', { category_id: e.categoryId, volume_number: v.number });

    await store.removeBy('ielts_catalog_volumes', { category_id: e.categoryId });

    await dbRemove('ielts_catalog_categories', e.categoryId);

    return { ok: true };

  }

  if (action === 'volume.add') {

    const number = Number(e.number);

    if (!Number.isInteger(number) || number < 1) throw new Error('Volume 编号无效');

    const dup = await dbGet('ielts_catalog_volumes', { category_id: e.categoryId, number });

    if (dup.length) throw new Error('该 Volume 已存在');

    const id = await dbAdd('ielts_catalog_volumes', { category_id: e.categoryId, number, title: String(e.title || ('Volume ' + number)), created_at: new Date().toISOString() });

    return { id: String(id) };

  }

  if (action === 'volume.rename') {

    const patch = {};

    if (e.title !== undefined) patch.title = String(e.title);

    if (e.number !== undefined) {

      const number = Number(e.number);

      if (!Number.isInteger(number) || number < 1) throw new Error('Volume 编号无效');

      patch.number = number;

    }

    await dbUpdate('ielts_catalog_volumes', e.id, patch);

    return { ok: true };

  }

  if (action === 'volume.delete') {

    const vol = await dbGetById('ielts_catalog_volumes', e.id);

    if (!vol) throw new Error('Volume 不存在');

    await store.removeBy('ielts_catalog_tests', { category_id: vol.category_id, volume_number: vol.number });

    await dbRemove('ielts_catalog_volumes', e.id);

    return { ok: true };

  }

  if (action === 'test.add') {

    const number = Number(e.number);

    if (!Number.isInteger(number) || number < 1) throw new Error('Test 编号无效');

    const vol = await dbGetById('ielts_catalog_volumes', e.volumeId);

    if (!vol) throw new Error('Volume 不存在');

    const dup = await dbGet('ielts_catalog_tests', { category_id: vol.category_id, volume_number: vol.number, number });

    if (dup.length) throw new Error('该 Test 已存在');

    const id = await dbAdd('ielts_catalog_tests', { category_id: vol.category_id, volume_number: vol.number, number, title: String(e.title || ('Test ' + number)), content: null, html: null, created_at: new Date().toISOString() });

    return { id: String(id) };

  }

  if (action === 'test.rename') {

    const patch = {};

    if (e.title !== undefined) patch.title = String(e.title);

    if (e.number !== undefined) {

      const number = Number(e.number);

      if (!Number.isInteger(number) || number < 1) throw new Error('Test 编号无效');

      patch.number = number;

    }

    await dbUpdate('ielts_catalog_tests', e.id, patch);

    return { ok: true };

  }

  if (action === 'test.delete') {

    await dbRemove('ielts_catalog_tests', e.id);

    return { ok: true };

  }

  if (action === 'html.get') {

    const test = await dbGetById('ielts_catalog_tests', e.testId);

    if (!test) throw new Error('Test 不存在');

    return { html: test.html || '', title: test.title, updatedAt: test.updated_at };

  }

  if (action === 'html.save') {

    const test = await dbGetById('ielts_catalog_tests', e.testId);

    if (!test) throw new Error('Test 不存在');

    const html = String(e.html || '');

    if (!html) throw new Error('HTML 内容为空');

    await dbUpdate('ielts_catalog_tests', e.testId, { html, updated_at: new Date().toISOString() });

    return { ok: true, testId: String(e.testId) };

  }

  if (action === 'html.clear') {

    const test = await dbGetById('ielts_catalog_tests', e.testId);

    if (!test) throw new Error('Test 不存在');

    await dbUpdate('ielts_catalog_tests', e.testId, { html: null, updated_at: new Date().toISOString() });

    return { ok: true };

  }

  if (action === 'ai.editHtml') return { html: await aiEditHtml(e.html, e.instruction) };

  if (action === 'ai.findOnlineMatches') return await findOnlineMatches(e.passages, e.meta);



  if (action === 'test.get') {

    const test = await dbGetById('ielts_lab_tests', e.id);

    if (!test) throw new Error('Test 不存在');

    return { content: test.content || null, answers: test.answers || {}, title: test.title };

  }

  if (action === 'test.save') {

    const content = validateContent(e.content);

    const answers = e.answers || Object.fromEntries(content.questions.map(q => [q.id, q.answer]));

    await dbUpdate('ielts_lab_tests', e.id, { content, answers, updated_at: new Date().toISOString() });

    return { ok: true };

  }

  if (action === 'ai.generateAnswers') {

    const test = await dbGetById('ielts_lab_tests', e.id);

    return { answers: await aiGenerateAnswers(test?.content) };

  }

  if (action === 'ai.uploadChunk') {

    const id = assertUploadId(e.uploadId);

    const index = Number(e.index), total = Number(e.total);

    const chunk = String(e.chunk ?? '');

    if (!Number.isInteger(index) || index < 0 || !Number.isInteger(total) || total < 1 || total > 600 || index >= total) throw new Error('上传分片参数无效');

    if (chunk.length > 90000) throw new Error('单个分片过大');

    await saveSetting(`upload:${id}:meta`, JSON.stringify({ total, createdAt: Date.now() }));

    await saveSetting(`upload:${id}:${index}`, chunk);

    return { ok: true, index, total };

  }

  if (action === 'ai.runUploaded') {

    const id = assertUploadId(e.uploadId);

    try {

      const payload = await readUpload(id);

      const target = e.target || 'ai.parsePdfBatch';

      if (target === 'test.save') {

        const content = validateContent(payload.content);

        const answers = payload.answers || Object.fromEntries(content.questions.map(q => [q.id, q.answer]));

        await dbUpdate('ielts_lab_tests', payload.id, { content, answers, updated_at: new Date().toISOString() });

        return { ok: true };

      }

      if (target === 'ai.parsePdfHtml') {
        const parsed = await aiParsePdfHtml(payload.pages, payload.files, { returnSource: !!payload.returnSource });
        return typeof parsed === 'string' ? { html: parsed } : parsed;
      }

      if (target === 'ai.locateImages') return { regions: await aiLocateImages(payload.pages) };

      if (target === 'ai.editHtml') return { html: await aiEditHtml(payload.html, payload.instruction) };

      if (target === 'ai.findOnlineMatches') return await findOnlineMatches(payload.passages, payload.meta);

      const content = target === 'ai.parsePdf'

        ? await aiParsePdf(payload.pages, payload.files)

        : await aiParsePdfBatch(payload.groups);

      return { content };

    } finally {

      await clearUpload(id).catch(() => {});

    }

  }

  if (action === 'ai.parsePdf') return { content: await aiParsePdf(e.pages, e.files) };

  if (action === 'ai.parsePdfBatch') return { content: await aiParsePdfBatch(e.groups) };

  if (action === 'ai.parsePdfHtml') {
    const parsed = await aiParsePdfHtml(e.pages, e.files, { returnSource: !!e.returnSource });
    return typeof parsed === 'string' ? { html: parsed } : parsed;
  }

  if (action === 'ai.locateImages') return { regions: await aiLocateImages(e.pages) };

  if (action === 'ai.grade') {

    const test = await dbGetById('ielts_lab_tests', e.testId);

    const questions = (test?.content?.questions || []).map(q => ({

      id: q.id, number: q.number, type: q.type, prompt: q.prompt, options: q.options || [], correctAnswer: q.answer, wordLimit: q.wordLimit || null

    }));

    return { results: await aiGrade(questions, e.answers || {}) };

  }

  if (action === 'exam.login') {

    const students = await dbGet('ielts_lab_students', { username: String(e.username || '').trim() });

    const student = students[0];

    if (!student || !verifyPassword(e.password || '', student.password_hash)) throw new Error('账号或密码错误');

    const token = newToken();

    await dbAdd('ielts_lab_sessions', { token, role: 'student', ref_id: Number(student.id), test_id: Number(e.testId), created_at: new Date().toISOString() });

    return { token, name: student.name };

  }

  if (action === 'exam.me') {

    const sessions = await dbGet('ielts_lab_sessions', { token: e.token, role: 'student' });

    if (!sessions.length) throw new Error('请先登录');

    const s = sessions[0];

    const student = await dbGetById('ielts_lab_students', s.ref_id);

    const attempts = (await dbGet('ielts_lab_attempts', {})).filter(a => Number(a.student_id) === Number(s.ref_id) && Number(a.test_id) === Number(s.test_id));

    const attempt = attempts.sort((a,b) => (a.submitted_at?1:0)-(b.submitted_at?1:0) || new Date(b.started_at)-new Date(a.started_at))[0];

    if (!attempt) return { attempt: null, name: student?.name || '' };

    return { attempt: {

      id: String(attempt.id), status: attempt.submitted_at ? 'submitted' : 'in_progress',

      deadlineAt: attempt.deadline_at, submittedAt: attempt.submitted_at,

      answers: attempt.answers || {}, published: !!attempt.published

    }, name: student?.name || '' };

  }

  if (action === 'exam.start') {

    const sessions = await dbGet('ielts_lab_sessions', { token: e.token, role: 'student' });

    if (!sessions.length) throw new Error('请先登录');

    const s = sessions[0];

    const attempts = (await dbGet('ielts_lab_attempts', {})).filter(a => Number(a.student_id) === Number(s.ref_id) && Number(a.test_id) === Number(s.test_id) && !a.submitted_at);

    if (attempts.length) return { attemptId: String(attempts[0].id), deadlineAt: attempts[0].deadline_at, resumed: true };

    const started = new Date().toISOString();

    const deadline = new Date(Date.now() + 60 * 60 * 1000).toISOString();

    const id = await dbAdd('ielts_lab_attempts', {

      test_id: Number(s.test_id), student_id: Number(s.ref_id), answers: {},

      started_at: started, deadline_at: deadline, submitted_at: null,

      score: null, band: null, published: false, report: null

    });

    return { attemptId: String(id), deadlineAt: deadline, resumed: false };

  }

  if (action === 'exam.save') {

    const attempt = await dbGetById('ielts_lab_attempts', e.attemptId);

    if (!attempt) throw new Error('没有进行中的答卷');

    if (new Date(attempt.deadline_at).getTime() < Date.now()) throw new Error('考试时间已结束');

    await dbUpdate('ielts_lab_attempts', e.attemptId, { answers: e.answers || {} });

    return { ok: true };

  }

  if (action === 'exam.submit') {

    const attempt = await dbGetById('ielts_lab_attempts', e.attemptId);

    if (!attempt || attempt.submitted_at) throw new Error('没有进行中的答卷');

    const test = await dbGetById('ielts_lab_tests', String(attempt.test_id));

    const questions = test?.content?.questions || [];

    const answers = e.answers || {};

    let correct = 0;

    const report = questions.map(q => {

      const choiceTypes = ['mcq','multiple','matching','tfng','ynng'];

      const correctValue = !choiceTypes.includes(q.type) && Array.isArray(q.answer) && q.answer.length === 1 ? q.answer[0] : q.answer;

      const ok = answersEqual(q, answers[q.id], correctValue);

      if (ok) correct++;

      return { questionId: q.id, studentAnswer: answers[q.id] ?? '', correctAnswer: q.answer ?? [], correct: ok, decidedBy: 'auto' };

    });

    const submittedAt = new Date().toISOString();

    await dbUpdate('ielts_lab_attempts', e.attemptId, {

      answers, submitted_at: submittedAt, score: correct,

      band: bandFor(correct, questions.length), report

    });

    return { ok: true, submittedAt };

  }

  if (action === 'exam.result') {

    const name = String(e.name || '').trim();

    if (!name) throw new Error('请输入姓名');

    const students = await dbGet('ielts_lab_students', { name });

    const ids = new Set(students.map(s => Number(s.id)));

    const attempts = (await dbGet('ielts_lab_attempts', {})).filter(a => ids.has(a.student_id) && a.published && a.submitted_at);

    const tests = await dbGet('ielts_lab_tests', {});

    const results = attempts.sort((a,b)=>new Date(b.submitted_at)-new Date(a.submitted_at)).map(a => {

      const test = tests.find(t => String(t.id) === String(a.test_id));

      const questions = test?.content?.questions || [];

      const reportMap = new Map((a.report || []).map(r => [r.questionId, r]));

      return {

        id: String(a.id), volume: test?.volume_number || 0, test: test?.number || 0,

        submittedAt: a.submitted_at, score: a.score, band: a.band, total: questions.length,

        questions: questions.map(q => {

          const item = reportMap.get(q.id);

          return { number: q.number, prompt: q.prompt, studentAnswer: item?.studentAnswer ?? '', correctAnswer: item?.correctAnswer ?? q.answer ?? [], correct: !!item?.correct };

        })

      };

    });

    return { name, results };

  }

  if (action === 'student.history') {

    const name = String(e.name || '').trim();

    if (!name) return { history: [] };

    const students = await dbGet('ielts_lab_students', { name });

    const ids = new Set(students.map(s => Number(s.id)));

    const attempts = (await dbGet('ielts_lab_attempts', {})).filter(a => ids.has(a.student_id) && a.submitted_at);

    const tests = await dbGet('ielts_lab_tests', {});

    return { history: attempts.sort((a,b)=>new Date(a.submitted_at)-new Date(b.submitted_at)).map(a => {

      const test = tests.find(t => String(t.id) === String(a.test_id));

      return { id: String(a.id), volume: test?.volume_number || 0, test: test?.number || 0, submittedAt: a.submitted_at, score: a.score, band: a.band, published: !!a.published };

    }) };

  }

  if (action === 'grading.attempts') {

    const attempts = (await dbGet('ielts_lab_attempts', {})).filter(a => a.submitted_at);

    const students = await dbGet('ielts_lab_students', {});

    const tests = await dbGet('ielts_lab_tests', {});

    return { attempts: attempts.sort((a,b)=>new Date(b.submitted_at)-new Date(a.submitted_at)).slice(0,200).map(a => {

      const st = students.find(s => String(s.id) === String(a.student_id));

      const test = tests.find(t => String(t.id) === String(a.test_id));

      return { id: String(a.id), studentName: st?.name || '', username: st?.username || '', volume: test?.volume_number || 0, test: test?.number || 0,

        submittedAt: a.submitted_at, score: a.score, band: a.band, published: !!a.published, total: test?.content?.questions?.length || 0 };

    }) };

  }

  if (action === 'grading.detail') {

    const attempt = await dbGetById('ielts_lab_attempts', e.id);

    if (!attempt) throw new Error('答卷不存在');

    const student = await dbGetById('ielts_lab_students', String(attempt.student_id));

    const test = await dbGetById('ielts_lab_tests', String(attempt.test_id));

    return {

      attempt: { id: String(attempt.id), testId: String(attempt.test_id), studentName: student?.name || '', volume: test?.volume_number || 0, test: test?.number || 0,

        submittedAt: attempt.submitted_at, published: !!attempt.published, answers: attempt.answers || {},

        report: attempt.report || [], score: attempt.score, band: attempt.band },

      content: test?.content || null, answers: test?.answers || {}

    };

  }

  if (action === 'grading.save') {

    const attempt = await dbGetById('ielts_lab_attempts', e.id);

    if (!attempt) throw new Error('答卷不存在');

    const test = await dbGetById('ielts_lab_tests', String(attempt.test_id));

    const questions = test?.content?.questions || [];

    const report = Array.isArray(e.report) ? e.report : [];

    const correctMap = new Map(report.map(r => [r.questionId, !!r.correct]));

    let score = 0;

    const finalReport = questions.map(q => {

      const correct = correctMap.has(q.id) ? correctMap.get(q.id) : false;

      if (correct) score++;

      const source = report.find(r => r.questionId === q.id) || {};

      return { questionId: q.id, studentAnswer: source.studentAnswer ?? (attempt.answers || {})[q.id] ?? '', correctAnswer: q.answer ?? [],

        correct, decidedBy: source.decidedBy || 'teacher' };

    });

    const band = bandFor(score, questions.length);

    await dbUpdate('ielts_lab_attempts', e.id, { score, band, report: finalReport, published: !!e.publish });

    return { ok: true, score, band, total: questions.length, published: !!e.publish };

  }

  /* ============ 答案库：按 catalog test 保存，键为题号 ============ */

  if (action === 'answers.get') {

    return { answers: await getAnswerKey(e.testId) };

  }

  if (action === 'answers.save') {

    const test = await dbGetById('ielts_catalog_tests', e.testId);

    if (!test) throw new Error('Test 不存在');

    const clean = cleanAnswerKey(e.answers);

    await setSettingJson('answer:' + e.testId, clean);

    // 答案键一旦更新，立即把该 Test 下所有已提交答卷重新判分，避免仍显示旧的 0 分
    const regraded = await regradeSubmittedAttempts(e.testId, clean);

    return { ok: true, count: Object.keys(clean).length, regraded };

  }

  if (action === 'ai.generateHtmlAnswers') {

    const test = await dbGetById('ielts_catalog_tests', e.testId);

    if (!test || !test.html) throw new Error('该 Test 还没有保存 HTML');

    // 优先用多来源交叉核对后的公开答案（远比 AI 从 OCR 文本推算可靠），AI 仅作兜底/补全
    const online = await fetchOnlineAnswers(test.volume_number, test.number);

    if (online && online.count >= 38) {

      const checkNote = online.crossChecked
        ? '；双来源核对 ' + online.agreeCount + ' 题一致' + (online.conflicts.length ? '，' + online.conflicts.length + ' 题有分歧需人工确认' : '')
        : '；单来源';

      return {
        answers: online.answers,
        source: online.source + checkNote,
        sourceUrl: online.sourceUrl,
        via: 'online',
        crossChecked: online.crossChecked,
        agreeCount: online.agreeCount,
        conflicts: online.conflicts
      };

    }

    const aiAnswers = await aiGenerateHtmlAnswers(test.html, e.questions || []);

    // 联网只抓到部分题时，用 AI 结果补全缺口
    const merged = Object.assign({}, aiAnswers, online ? online.answers : {});

    return {
      answers: merged,
      source: online ? (online.source + '（' + online.count + ' 题）+ AI 补全' + (Object.keys(aiAnswers).length - Object.keys(online.answers).length) + ' 题') : 'AI 根据文章与题目生成',
      sourceUrl: online ? online.sourceUrl : '',
      via: online ? 'mixed' : 'ai',
      crossChecked: !!(online && online.crossChecked),
      conflicts: online ? online.conflicts : []
    };

  }



  /* ============ 生成考试链接 ============ */

  if (action === 'exam.create') {

    const test = await dbGetById('ielts_catalog_tests', e.testId);

    if (!test) throw new Error('Test 不存在');

    if (!test.html) throw new Error('该 Test 还没有保存 HTML');

    const ids = Array.isArray(e.studentIds) ? [...new Set(e.studentIds.map(String))] : [];

    if (!ids.length) throw new Error('请至少选择一名学生');

    const students = await dbGet('ielts_lab_students', {});

    const chosen = students.filter(s => ids.indexOf(String(s.id)) >= 0);

    if (chosen.length !== ids.length) throw new Error('部分学生不存在');

    const cat = await dbGetById('ielts_catalog_categories', test.category_id);

    const volRows = await dbGet('ielts_catalog_volumes', { category_id: test.category_id, number: test.volume_number });

    const exam = {

      token: newToken(), testId: String(test.id),

      categoryName: cat?.name || '—',

      volumeTitle: volRows[0]?.title || ('Volume ' + test.volume_number),

      testTitle: test.title || ('Test ' + test.number),

      studentIds: ids, studentNames: chosen.map(s => s.name || s.username),

      questionCount: Number(e.questionCount) || 40,

      createdAt: new Date().toISOString()

    };

    await setSettingJson('exam:' + exam.token, exam);

    return { exam: {

      token: exam.token, categoryName: exam.categoryName, volumeTitle: exam.volumeTitle,

      testTitle: exam.testTitle, studentNames: exam.studentNames, questionCount: exam.questionCount, createdAt: exam.createdAt

    } };

  }

  if (action === 'exam.info') {

    const exam = await getExam(e.token);

    return { exam: {

      token: exam.token, categoryName: exam.categoryName, volumeTitle: exam.volumeTitle,

      testTitle: exam.testTitle, students: exam.studentNames || [], questionCount: exam.questionCount, createdAt: exam.createdAt

    } };

  }

  if (action === 'exam.html') {

    const session = await getSession(e.sessionToken);

    if (session.examToken !== e.token) throw new Error('登录与试卷不匹配');

    const exam = await getExam(e.token);

    const test = await dbGetById('ielts_catalog_tests', exam.testId);

    if (!test || !test.html) throw new Error('试卷内容不存在');

    return { html: test.html };

  }



  /* ============ 学生端：登录、计时、作答、查看结果 ============ */

  if (action === 'exam.loginToken') {

    const exam = await getExam(e.token);

    const rows = await dbGet('ielts_lab_students', { username: String(e.username || '').trim() });

    const student = rows[0];

    if (!student || !verifyPassword(e.password || '', student.password_hash) || exam.studentIds.indexOf(String(student.id)) < 0) {

      throw new Error('账号或密码错误，或该学生未被邀请参加本套试卷');

    }

    const sessionToken = newToken();

    await setSettingJson('session:' + sessionToken, { examToken: exam.token, studentId: String(student.id), createdAt: new Date().toISOString() });

    return { sessionToken, name: student.name || student.username, exam: {

      categoryName: exam.categoryName, volumeTitle: exam.volumeTitle, testTitle: exam.testTitle, questionCount: exam.questionCount

    } };

  }

  if (action === 'exam.meToken') {

    const session = await getSession(e.sessionToken);

    if (session.examToken !== e.token) throw new Error('登录与试卷不匹配');

    const exam = await getExam(e.token);

    const attempt = await findAttempt(e.token, session.studentId);

    const student = await dbGetById('ielts_lab_students', session.studentId);

    const examInfo = { categoryName: exam.categoryName, volumeTitle: exam.volumeTitle, testTitle: exam.testTitle, questionCount: exam.questionCount };

    if (!attempt) return { attempt: null, name: student?.name || student?.username || '', exam: examInfo };

    // 提交即出分：有答案键的已提交答卷都视为已发布；没有答案键时先等老师保存答案，避免显示虚假的 0 分
    const answerKey = await getAnswerKey(exam.testId);

    const published = !!attempt.published || (!!attempt.submittedAt && Object.keys(answerKey).length > 0);

    const view = { id: attempt.id, status: attempt.submittedAt ? 'submitted' : 'in_progress', deadlineAt: attempt.deadlineAt, submittedAt: attempt.submittedAt, published, highlights: Array.isArray(attempt.highlights) ? attempt.highlights : [] };

    // 已提交也回传学生自己的答案：学生可随时用原链接只读查看答案；
    // 但在老师发布成绩之前，绝不返回得分、批改报告和正确答案。
    view.answers = attempt.answers || {};

    if (attempt.submittedAt) {

      view.report = attempt.report || [];

      view.score = attempt.score; view.band = attempt.band; view.answerKey = answerKey;

    }

    return { attempt: view, name: student?.name || student?.username || '', exam: examInfo };

  }

  if (action === 'exam.startToken') {

    const session = await getSession(e.sessionToken);

    if (session.examToken !== e.token) throw new Error('登录与试卷不匹配');

    const exam = await getExam(e.token);

    let attempt = await findAttempt(e.token, session.studentId);

    if (attempt && !attempt.submittedAt) return { attempt: { id: attempt.id, deadlineAt: attempt.deadlineAt, answers: attempt.answers || {}, highlights: attempt.highlights || [] } };

    if (attempt && attempt.submittedAt) throw new Error('该试卷已提交，不能重新开始');

    attempt = {

      id: 'a' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8),

      examToken: e.token, testId: exam.testId, studentId: session.studentId,

      answers: {}, highlights: [], startedAt: new Date().toISOString(), deadlineAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),

      submittedAt: null, score: null, band: null, report: [], published: false

    };

    await saveAttempt(attempt);

    return { attempt: { id: attempt.id, deadlineAt: attempt.deadlineAt, answers: {}, highlights: [] } };

  }

  if (action === 'exam.saveToken' || action === 'exam.submitToken') {

    const session = await getSession(e.sessionToken);

    if (session.examToken !== e.token) throw new Error('登录与试卷不匹配');

    const exam = await getExam(e.token);

    const attempt = await findAttempt(e.token, session.studentId);

    if (!attempt || attempt.id !== String(e.attemptId)) throw new Error('没有找到进行中的答卷');

    if (attempt.submittedAt) throw new Error('该试卷已提交');

    if (action === 'exam.saveToken' && new Date(attempt.deadlineAt).getTime() < Date.now()) throw new Error('考试时间已结束');

    attempt.answers = e.answers && typeof e.answers === 'object' ? e.answers : {};

    if (e.highlights !== undefined) attempt.highlights = sanitizeHighlights(e.highlights);

    else if (!Array.isArray(attempt.highlights)) attempt.highlights = [];

    if (action === 'exam.submitToken') {

      const answerKey = await getAnswerKey(exam.testId);

      attempt.submittedAt = new Date().toISOString();

      // 有答案键就立即出分；没有答案键时不能给 0 分，等老师保存答案后自动重批
      if (Object.keys(answerKey).length) {

        const scored = scoreByKey(answerKey, attempt.answers, exam.questionCount);

        attempt.score = scored.score; attempt.total = scored.total; attempt.band = scored.band; attempt.report = scored.report;

        attempt.published = true;

      } else {

        attempt.score = null; attempt.band = null; attempt.report = []; attempt.total = exam.questionCount || 40;

        attempt.published = false;

      }

    }

    await saveAttempt(attempt);

    return { ok: true, submittedAt: attempt.submittedAt || null };

  }



  /* ============ 老师端：试卷列表、批改、保存 ============ */

  if (action === 'grading.exams') {

    const rows = await listSettings('exam:');

    const attempts = await listSettings('attempt:');

    const exams = rows.map(r => {

      let exam; try { exam = JSON.parse(r.value); } catch (_) { return null; }

      if (!exam || !exam.token) return null;

      const list = attempts.map(a => { try { return JSON.parse(a.value); } catch (_) { return null; } }).filter(a => a && a.examToken === exam.token);

      return {

        token: exam.token, categoryName: exam.categoryName, volumeTitle: exam.volumeTitle,

        testTitle: exam.testTitle, createdAt: exam.createdAt, questionCount: exam.questionCount,

        studentNames: exam.studentNames || [], submittedCount: list.filter(a => a.submittedAt).length,

        studentCount: (exam.studentIds || []).length

      };

    }).filter(Boolean).sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));

    return { exams };

  }

  if (action === 'grading.examDetail') {

    const exam = await getExam(e.token);

    const students = await dbGet('ielts_lab_students', {});

    const attempts = (await listSettings('attempt:')).map(r => { try { return JSON.parse(r.value); } catch (_) { return null; } })

      .filter(a => a && a.examToken === exam.token);

    return {

      exam: { token: exam.token, categoryName: exam.categoryName, volumeTitle: exam.volumeTitle, testTitle: exam.testTitle, questionCount: exam.questionCount, createdAt: exam.createdAt },

      students: (exam.studentIds || []).map(id => {

        const st = students.find(s => String(s.id) === String(id));

        const a = attempts.find(x => String(x.studentId) === String(id)) || null;

        return { id: String(id), name: st?.name || st?.username || id, username: st?.username || '',

          submittedAt: a?.submittedAt || null, attemptId: a?.id || null, score: a?.score ?? null, band: a?.band ?? null, published: !!a?.published };

      })

    };

  }

  if (action === 'grading.attemptDetail') {

    const exam = await getExam(e.token);

    const attempt = (await listSettings('attempt:')).map(r => { try { return JSON.parse(r.value); } catch (_) { return null; } })

      .find(a => a && a.examToken === e.token && a.id === String(e.attemptId));

    if (!attempt) throw new Error('答卷不存在');

    const test = await dbGetById('ielts_catalog_tests', exam.testId);

    const student = await dbGetById('ielts_lab_students', attempt.studentId);

    return {

      exam: { token: exam.token, categoryName: exam.categoryName, volumeTitle: exam.volumeTitle, testTitle: exam.testTitle, questionCount: exam.questionCount },

      student: { name: student?.name || student?.username || '', username: student?.username || '' },

      attempt: { id: attempt.id, answers: attempt.answers || {}, report: attempt.report || [], submittedAt: attempt.submittedAt, score: attempt.score, band: attempt.band, published: !!attempt.published },

      html: test?.html || '', answerKey: await getAnswerKey(exam.testId)

    };

  }

  if (action === 'grading.saveToken') {

    const exam = await getExam(e.token);

    const rows = await listSettings('attempt:');

    const attempts = rows.map(r => { try { return JSON.parse(r.value); } catch (_) { return null; } }).filter(Boolean);

    const attempt = attempts.find(a => a.examToken === e.token && a.id === String(e.attemptId));

    if (!attempt) throw new Error('答卷不存在');

    const report = Array.isArray(e.report) ? e.report : [];

    const map = new Map(report.map(r => [String(r.number), !!r.correct]));

    const answerKey = await getAnswerKey(exam.testId);

    let score = 0;

    const finalReport = Object.keys(attempt.answers || {}).map(num => {

      const correct = map.has(String(num)) ? map.get(String(num)) : false;

      if (correct) score++;

      return { number: String(num), studentAnswer: attempt.answers[num], correctAnswer: answerKey[num], correct, decidedBy: 'teacher' };

    });

    const total = Number(exam.questionCount) || finalReport.length;

    attempt.score = score; attempt.total = total; attempt.band = bandFor(score, total);

    attempt.report = finalReport; attempt.published = !!e.publish;

    await saveAttempt(attempt);

    return { ok: true, score, total, band: attempt.band, published: attempt.published };

  }

  if (action === 'grading.reactivate') {

    // 老师重新激活：清空提交/成绩状态并重新计时，学生用原链接即可继续考试

    const exam = await getExam(e.token);

    const rows = await listSettings('attempt:');

    const attempt = rows.map(r => { try { return JSON.parse(r.value); } catch (_) { return null; } })

      .find(a => a && a.examToken === e.token && a.id === String(e.attemptId));

    if (!attempt) throw new Error('答卷不存在');

    if (e.studentId && String(e.studentId) !== String(attempt.studentId)) throw new Error('学生与答卷不匹配');

    const clearAnswers = e.clearAnswers === true;

    attempt.submittedAt = null;

    attempt.score = null;

    attempt.total = null;

    attempt.band = null;

    attempt.report = [];

    attempt.published = false;

    attempt.deadlineAt = new Date(Date.now() + 60 * 60 * 1000).toISOString();

    attempt.reactivatedAt = new Date().toISOString();

    attempt.reactivations = (Number(attempt.reactivations) || 0) + 1;

    if (clearAnswers) { attempt.answers = {}; attempt.highlights = []; }

    await saveAttempt(attempt);

    return { ok: true, deadlineAt: attempt.deadlineAt, keptAnswers: !clearAnswers };

  }

  /* ============ 完成情况管理 ============ */

  if (action === 'progress.data') {

    const students = await dbGet('ielts_lab_students', {});

    const examsRaw = (await listSettings('exam:')).map(r => { try { return JSON.parse(r.value); } catch (_) { return null; } })

      .filter(x => x && x.token).map(x => ({

        token: x.token, testId: String(x.testId || ''),

        studentIds: (x.studentIds || []).map(String), createdAt: x.createdAt || null,

        questionCount: Number(x.questionCount) || 40,

        categoryName: x.categoryName || '', volumeTitle: x.volumeTitle || '', testTitle: x.testTitle || ''

      }));

    const attemptsRaw = (await listSettings('attempt:')).map(r => { try { return JSON.parse(r.value); } catch (_) { return null; } })

      .filter(a => a && a.submittedAt).map(a => ({

        examToken: a.examToken || '', studentId: String(a.studentId || ''), submittedAt: a.submittedAt,

        score: a.score ?? null, total: a.total ?? null, band: a.band ?? null

      }));

    const legacy = await dbGet('ielts_lab_attempts', {});

    const legacyAttempts = legacy.filter(a => a.submitted_at).map(a => ({

      testId: String(a.test_id || ''), studentId: String(a.student_id || ''),

      submittedAt: a.submitted_at, score: a.score ?? null, band: a.band ?? null

    }));

    const manual = (await listSettings('progress:')).map(r => { try { return JSON.parse(r.value); } catch (_) { return null; } })

      .filter(m => m && m.studentId && m.testId).map(m => ({

        studentId: String(m.studentId), testId: String(m.testId), completed: !!m.completed,

        score: m.score ?? null, band: m.band ?? null, submittedAt: m.submittedAt || null, updatedAt: m.updatedAt || null

      }));

    const answerCounts = {};

    (await listSettings('answer:')).forEach(r => {

      try {

        const v = JSON.parse(r.value);

        answerCounts[String(r.key).slice('answer:'.length)] = v && typeof v === 'object' ? Object.keys(v).length : 0;

      } catch (_) {}

    });

    return {

      students: students.map(s => ({ id: String(s.id), name: s.name || s.username || '', username: s.username || '' })),

      exams: examsRaw, attempts: attemptsRaw, legacyAttempts, manual, answerCounts

    };

  }

  if (action === 'progress.save') {

    const studentId = String(e.studentId || ''), testId = String(e.testId || '');

    if (!studentId || !testId) throw new Error('缺少学生或 Test');

    const numOrNull = v => (v === '' || v === null || v === undefined ? null : Number(v));

    const row = {

      studentId, testId, completed: !!e.completed,

      score: numOrNull(e.score), band: numOrNull(e.band),

      submittedAt: e.submittedAt || new Date().toISOString(),

      updatedAt: new Date().toISOString(), manual: true

    };

    await setSettingJson('progress:' + studentId + ':' + testId, row);

    return { ok: true, row };

  }

  throw new Error('未知 action: ' + action);

}



function unwrapEvent(event) {

  if (!event || typeof event !== 'object') return {};

  if (event.action) return event;

  // HTTP 网关会把请求包装成 { httpMethod, headers, body, ... }

  const raw = event.body ?? event.requestBody ?? event.payload;

  if (raw !== undefined) {

    try {

      let text = typeof raw === 'string' ? raw : JSON.stringify(raw);

      if (event.isBase64Encoded) text = Buffer.from(text, 'base64').toString('utf8');

      const parsed = JSON.parse(text);

      if (parsed && typeof parsed === 'object') return parsed;

    } catch (_) {}

  }

  return event;

}



const CORS_HEADERS = {

  'Access-Control-Allow-Origin': '*',

  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',

  'Access-Control-Allow-Headers': 'Content-Type',

  'Access-Control-Max-Age': '0',

  'Vary': 'Origin'

};



const httpResponse = (statusCode, payload) => ({

  statusCode,

  headers: CORS_HEADERS,

  body: typeof payload === 'string' ? payload : JSON.stringify(payload)

});



exports.main = async (event = {}) => {

  if (String(event.httpMethod || '').toUpperCase() === 'OPTIONS') {

    return httpResponse(204, '');

  }

  try {

    const e = unwrapEvent(event);

    const action = e.action || 'ping';

    const result = await handleApi(action, e);

    return httpResponse(200, { ok: true, data: result });

  } catch (error) {

    return httpResponse(200, { ok: false, error: error.message || '云函数执行失败' });

  }

};


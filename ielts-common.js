/* IELTS Reading/Writing 公共导航 + 老师登录会话（同域名页面共享） */
(function () {
  'use strict';

  const VERSION = '20261129e';
  const DEFAULT_API_URL = 'https://civil-prawn-d0gflguvzee35fad8-1395372774.ap-shanghai.app.tcloudbase.com/ielts-api';
  const TOKEN_KEY = 'ielts_teacher_session';
  const LEGACY_ADMIN_KEY = 'ielts_admin';

  const params = new URLSearchParams(location.search);
  const storedApi = localStorage.getItem('ielts_api');
  const API_URL = params.get('api') || (storedApi && storedApi !== '/ielts-api' ? storedApi : DEFAULT_API_URL);
  if (params.get('api')) localStorage.setItem('ielts_api', API_URL);

  const pageId = document.body.dataset.ieltsPage || '';
  const navGroup = document.body.dataset.ieltsGroup || 'reading';
  const isWritingStudentUrl = pageId === 'writing-test' && params.has('paper');
  const teacherMode = isWritingStudentUrl ? false : document.body.dataset.ieltsMode !== 'student';
  const authFetch = window.fetch.bind(window);
  let session = readSession();
  let ready = !teacherMode;
  let pending = [];
  let gate = null;
  let booting = false;

  function readSession() {
    try {
      const raw = localStorage.getItem(TOKEN_KEY);
      if (!raw) return null;
      if (raw.charAt(0) === '{') {
        const obj = JSON.parse(raw);
        if (!obj || !obj.token) return null;
        return obj;
      }
      return { token: raw, expiresAt: null };
    } catch (_) { return null; }
  }

  function saveSession(obj) {
    session = obj;
    localStorage.setItem(TOKEN_KEY, JSON.stringify(obj));
    localStorage.setItem(LEGACY_ADMIN_KEY, '1');
  }

  function clearSession() {
    session = null;
    localStorage.removeItem(TOKEN_KEY);
    localStorage.removeItem(LEGACY_ADMIN_KEY);
  }

  function currentToken() {
    if (!session || !session.token) return '';
    if (session.expiresAt && Date.now() >= Number(session.expiresAt)) return '';
    return session.token;
  }

  async function call(action, payload) {
    const body = Object.assign({ action }, payload || {});
    const url = API_URL + (API_URL.includes('?') ? '&' : '?') + '_t=' + Date.now();
    let res;
    try {
      res = await authFetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body)
      });
    } catch (e) {
      throw new Error('无法连接云函数：' + e.message);
    }
    const text = await res.text();
    let json;
    try { json = JSON.parse(text); } catch (_) { throw new Error('云函数返回格式错误：' + text.slice(0, 160)); }
    if (!res.ok || json.ok === false) throw new Error(json.error || '请求失败 (' + res.status + ')');
    return json.data;
  }

  if (teacherMode) {
    window.fetch = function (input, init) {
      const token = currentToken();
      const url = typeof input === 'string' ? input : (input && input.url) || '';
      if (token && String(url).includes('/ielts-api') && init && String(init.method || '').toUpperCase() === 'POST' && typeof init.body === 'string') {
        try {
          const body = JSON.parse(init.body);
          if (body && body.action && !body.teacherToken) {
            body.teacherToken = token;
            init = Object.assign({}, init, { body: JSON.stringify(body) });
          }
        } catch (_) {}
      }
      return authFetch(input, init);
    };
  }

  const READING_NAV_ITEMS = [
    { id: 'convert', href: 'reading convert.html', label: 'PDF 转 HTML' },
    { id: 'manage', href: 'reading manage.html', label: '学生 / 答案 / 链接' },
    { id: 'grading', href: 'reading grading.html', label: '批改与发布' },
    { id: 'exam', href: 'reading exam.html', label: '学生考试' }
  ];
  const WRITING_NAV_ITEMS = [
    { id: 'writing-input', href: 'writing input.html', label: 'Writing 题目录入' },
    { id: 'writing-test', href: 'writing test.html', label: 'Writing 试卷 / 学生账号' },
    { id: 'writing-viewer', href: 'writing viewer.html', label: 'Writing 批改查看' }
  ];
  const NAV_ITEMS = navGroup === 'writing' ? WRITING_NAV_ITEMS : READING_NAV_ITEMS;

  function renderNav() {
    const host = document.getElementById('ieltsNav');
    if (!host) return;
    if (!teacherMode && navGroup === 'writing') {
      host.style.display = 'none';
      return;
    }
    const showTeacherLinks = teacherMode || !!currentToken();
    const links = showTeacherLinks ? NAV_ITEMS : [
      { id: 'exam', href: 'reading exam.html', label: '学生考试' },
      { id: 'teacher-entry', href: 'reading manage.html', label: '老师入口' }
    ];
    const navHtml = links.map(item => '<a href="' + item.href + '"' + (item.id === pageId ? ' class="active"' : '') + '>' + item.label + '</a>').join('');
    const stateHtml = teacherMode
      ? '<span class="auth-state"><span id="ieltsAuthName">老师</span><button type="button" id="ieltsLogoutBtn">退出登录</button></span>'
      : (currentToken() ? '<span class="auth-state"><span>老师已登录</span><button type="button" id="ieltsLogoutBtn">退出</button></span>' : '');
    host.className = 'ielts-nav';
    const brand = navGroup === 'writing' ? 'IELTS Writing' : 'IELTS Reading';
    host.innerHTML = '<div class="brand">' + brand + '</div>'
      + '<div class="sub" id="ieltsNavSub"></div>'
      + '<nav>' + navHtml + '</nav>' + stateHtml;
    const logoutBtn = document.getElementById('ieltsLogoutBtn');
    if (logoutBtn) logoutBtn.onclick = logout;
    const sub = document.getElementById('ieltsNavSub');
    if (sub && document.title) sub.textContent = document.title.replace(brand, '').replace(/^[\s·:]+/, '');
  }

  function unlock() {
    ready = true;
    if (gate && gate.parentNode) gate.parentNode.removeChild(gate);
    gate = null;
    const queued = pending.slice();
    pending = [];
    queued.forEach(fn => { try { fn(); } catch (err) { console.error('IELTS init error', err); } });
  }

  function showGate(message) {
    if (gate && gate.parentNode) gate.parentNode.removeChild(gate);
    gate = document.createElement('div');
    gate.className = 'ielts-auth-gate';
    gate.id = 'ieltsAuthGate';
    gate.innerHTML = '<form class="ielts-auth-card" id="ieltsAuthForm">'
      + '<h2>老师登录</h2>'
      + '<p>请使用老师账号登录，登录后可在各页面间自由切换。</p>'
      + '<label>用户名<input id="ieltsAuthUser" type="text" autocomplete="username" required></label>'
      + '<label>密码<input id="ieltsAuthPwd" type="password" autocomplete="current-password" required></label>'
      + '<div class="ielts-auth-error" id="ieltsAuthError"></div>'
      + '<button type="submit" id="ieltsAuthSubmit">登录</button>'
      + '</form>';
    document.body.appendChild(gate);
    if (message) document.getElementById('ieltsAuthError').textContent = message;
    gate.querySelector('form').onsubmit = async function (ev) {
      ev.preventDefault();
      const err = document.getElementById('ieltsAuthError');
      const btn = document.getElementById('ieltsAuthSubmit');
      err.textContent = '';
      btn.disabled = true;
      btn.textContent = '登录中…';
      try {
        const username = document.getElementById('ieltsAuthUser').value.trim();
        const password = document.getElementById('ieltsAuthPwd').value;
        const data = await call('teacher.login', { username, password });
        saveSession({ token: data.token, username: data.username, expiresAt: Date.parse(data.expiresAt) || null });
        document.getElementById('ieltsAuthPwd').value = '';
        renderNav();
        unlock();
      } catch (e) {
        err.textContent = e.message || '登录失败';
      } finally {
        btn.disabled = false;
        btn.textContent = '登录';
      }
    };
  }

  async function logout() {
    const token = currentToken();
    if (token) { try { await call('teacher.logout', { token }); } catch (_) {} }
    clearSession();
    location.reload();
  }

  function requireAuth(fn) {
    if (typeof fn !== 'function') return;
    if (ready) fn(); else pending.push(fn);
  }

  async function boot() {
    if (booting) return;
    booting = true;
    renderNav();
    if (!teacherMode) return;
    const token = currentToken();
    if (token) {
      try {
        const data = await call('teacher.verify', { token });
        if (data && data.username) {
          const name = document.getElementById('ieltsAuthName');
          if (name) name.textContent = data.username;
          localStorage.setItem(LEGACY_ADMIN_KEY, '1');
          unlock();
          return;
        }
      } catch (_) { clearSession(); }
    }
    showGate('');
  }

  window.IELTSAuth = {
    api: call,
    require: requireAuth,
    logout: logout,
    API_URL: API_URL,
    get token() { return currentToken(); }
  };

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
})();

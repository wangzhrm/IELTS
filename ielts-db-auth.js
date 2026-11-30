/* CloudBase short-lived anonymous token helper.
 * Replaces the long-lived JWT that used to be hard-coded in page source.
 * Token is issued at runtime by CloudBase and expires in ~2 hours.
 */
(function () {
  'use strict';

  var ENV = 'civil-prawn-d0gflguvzee35fad8';
  var AUTH_URL = 'https://' + ENV + '.api.tcloudbasegateway.com/auth/v1/signin/anonymously';
  var LS_DEVICE = 'ielts_anon_device_id';
  var LS_TOKEN = 'ielts_anon_token_cache';
  var cached = null;

  function deviceId() {
    var id = '';
    try { id = localStorage.getItem(LS_DEVICE) || ''; } catch (_) {}
    if (!id) {
      id = (window.crypto && crypto.randomUUID)
        ? crypto.randomUUID()
        : ('d-' + Math.random().toString(36).slice(2) + '-' + Date.now().toString(36));
      try { localStorage.setItem(LS_DEVICE, id); } catch (_) {}
    }
    return id;
  }

  function readCache() {
    if (cached && cached.expiresAt > Date.now() + 60000) return cached.access_token;
    try {
      var raw = localStorage.getItem(LS_TOKEN);
      if (raw) {
        var obj = JSON.parse(raw);
        if (obj && obj.access_token && obj.expiresAt > Date.now() + 60000) {
          cached = obj;
          return obj.access_token;
        }
      }
    } catch (_) {}
    return '';
  }

  async function getToken(force) {
    if (!force) {
      var hit = readCache();
      if (hit) return hit;
    }
    try {
      var res = await fetch(AUTH_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-device-id': deviceId() },
        body: '{}'
      });
      var text = await res.text();
      var data = null;
      try { data = text ? JSON.parse(text) : null; } catch (_) {}
      if (!res.ok || !data || !data.access_token) {
        throw new Error((data && (data.error_description || data.error)) || ('匿名登录失败 HTTP ' + res.status));
      }
      cached = {
        access_token: data.access_token,
        expiresAt: Date.now() + (Number(data.expires_in) || 7200) * 1000
      };
      try { localStorage.setItem(LS_TOKEN, JSON.stringify(cached)); } catch (_) {}
      return cached.access_token;
    } catch (e) {
      var stale = '';
      try {
        var old = JSON.parse(localStorage.getItem(LS_TOKEN) || '{}');
        if (old && old.access_token && old.expiresAt > Date.now()) stale = old.access_token;
      } catch (_) {}
      if (stale) return stale;
      throw e;
    }
  }

  async function authHeader() {
    return { 'Authorization': 'Bearer ' + await getToken() };
  }

  window.IELTSDBAuth = {
    ENV: ENV,
    getToken: getToken,
    authHeader: authHeader
  };
})();

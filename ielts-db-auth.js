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
  // CloudBase tokens are issued for ~2h. Never trust a cached token for longer
  // than 100 minutes: if expires_in is returned in milliseconds or a token is
  // revoked early, the old code kept sending it and every RDB request got 401.
  var MAX_TOKEN_AGE_MS = 100 * 60 * 1000;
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

  function fresh(obj) {
    if (!obj || !obj.access_token) return false;
    var now = Date.now();
    if (!(obj.expiresAt > now + 60000)) return false;
    // Old cache entries do not have issuedAt; treat them as stale.
    if (!obj.issuedAt || now - obj.issuedAt > MAX_TOKEN_AGE_MS) return false;
    return true;
  }

  function readCache() {
    if (fresh(cached)) return cached.access_token;
    try {
      var raw = localStorage.getItem(LS_TOKEN);
      if (raw) {
        var obj = JSON.parse(raw);
        if (fresh(obj)) {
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
      var ttl = Number(data.expires_in) || 7200;
      // Defensive clamp: some gateways return milliseconds; cap at 2 hours.
      if (ttl > 7200) ttl = 7200;
      cached = {
        access_token: data.access_token,
        issuedAt: Date.now(),
        expiresAt: Date.now() + ttl * 1000
      };
      try { localStorage.setItem(LS_TOKEN, JSON.stringify(cached)); } catch (_) {}
      return cached.access_token;
    } catch (e) {
      var stale = '';
      try {
        var old = JSON.parse(localStorage.getItem(LS_TOKEN) || '{}');
        if (fresh(old)) stale = old.access_token;
      } catch (_) {}
      if (stale) return stale;
      throw e;
    }
  }

  async function authHeader() {
    return { 'Authorization': 'Bearer ' + await getToken() };
  }

  // Wrapper for RDB REST calls: if the gateway rejects the token with 401,
  // drop the cached token, sign in again and retry once. This makes an expired
  // or revoked anonymous token self-healing instead of leaving toast errors.
  async function fetchWithAuth(url, opts, retried) {
    var options = Object.assign({}, opts || {});
    options.headers = Object.assign({}, options.headers || {}, await authHeader());
    var res = await fetch(url, options);
    if (res.status === 401 && !retried) {
      cached = null;
      try { localStorage.removeItem(LS_TOKEN); } catch (_) {}
      return fetchWithAuth(url, opts, true);
    }
    return res;
  }

  window.IELTSDBAuth = {
    ENV: ENV,
    getToken: getToken,
    authHeader: authHeader,
    fetchWithAuth: fetchWithAuth
  };
})();

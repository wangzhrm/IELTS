'use strict';

/* Server-side PostgreSQL access for ieltsAI.
 * Uses only Node built-ins. Event cloud functions receive temporary Tencent Cloud
 * credentials (TENCENTCLOUD_SECRETID / SECRETKEY / SESSIONTOKEN), which are used to
 * sign a TC3 request to tcb.ExecutePGSql. That API runs as the admin role and is
 * therefore not constrained by client-side RLS policies.
 */

const crypto = require('crypto');
const https = require('https');

const ENV_ID = 'civil-prawn-d0gflguvzee35fad8';
const HOST = 'tcb.tencentcloudapi.com';
const REGION = process.env.TENCENTCLOUD_REGION || 'ap-shanghai';
const VERSION = '2018-06-08';
const SERVICE = 'tcb';

function sha256(message) {
  return crypto.createHash('sha256').update(message).digest();
}

function hmac(key, message) {
  return crypto.createHmac('sha256', key).update(message).digest();
}

async function callTcb(action, params) {
  const secretId = process.env.TENCENTCLOUD_SECRETID;
  const secretKey = process.env.TENCENTCLOUD_SECRETKEY;
  const token = process.env.TENCENTCLOUD_SESSIONTOKEN;
  if (!secretId || !secretKey) throw new Error('云函数缺少临时访问凭证');

  const timestamp = Math.floor(Date.now() / 1000);
  const date = new Date(timestamp * 1000).toISOString().slice(0, 10);
  const payload = JSON.stringify(params);

  const contentType = 'application/json; charset=utf-8';
  const canonicalHeaders = 'content-type:' + contentType + '\nhost:' + HOST + '\n';
  const signedHeaders = 'content-type;host';
  const canonicalRequest = [
    'POST', '/', '', canonicalHeaders, signedHeaders, sha256(payload).toString('hex')
  ].join('\n');
  const stringToSign = [
    'TC3-HMAC-SHA256', String(timestamp), date + '/' + SERVICE + '/tc3_request',
    sha256(canonicalRequest).toString('hex')
  ].join('\n');

  const secretDate = hmac('TC3' + secretKey, date);
  const secretService = hmac(secretDate, SERVICE);
  const secretSigning = hmac(secretService, 'tc3_request');
  const signature = hmac(secretSigning, stringToSign).toString('hex');
  const authorization = 'TC3-HMAC-SHA256 Credential=' + secretId + '/' + date + '/' + SERVICE + '/tc3_request'
    + ', SignedHeaders=' + signedHeaders + ', Signature=' + signature;

  const headers = {
    'Authorization': authorization,
    'Content-Type': contentType,
    'Host': HOST,
    'X-TC-Action': action,
    'X-TC-Version': VERSION,
    'X-TC-Timestamp': String(timestamp),
    'X-TC-Region': REGION
  };
  if (token) headers['X-TC-Token'] = token;

  return new Promise((resolve, reject) => {
    const req = https.request({ hostname: HOST, method: 'POST', path: '/', headers }, res => {
      let body = '';
      res.on('data', chunk => { body += chunk; });
      res.on('end', () => {
        try {
          const parsed = JSON.parse(body);
          if (parsed.Response && parsed.Response.Error) {
            const e = parsed.Response.Error;
            reject(new Error(e.Code + ': ' + e.Message + ' | ' + JSON.stringify(parsed.Response).slice(0, 500)));
          } else {
            resolve(parsed.Response || {});
          }
        } catch (e) { reject(new Error('CloudBase API 返回无法解析: ' + body.slice(0, 200))); }
      });
    });
    req.on('error', reject);
    req.write(payload);
    req.end();
  });
}

function qid(name) {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(String(name))) throw new Error('非法字段名: ' + name);
  return '"' + name + '"';
}

function lit(value) {
  if (value === null || value === undefined) return 'NULL';
  if (typeof value === 'number') return String(value);
  if (typeof value === 'boolean') return value ? 'TRUE' : 'FALSE';
  // jsonb columns (e.g. ielts_sections.task1_images, ielts_questions.options)
  // require a valid JSON literal. String(['a','b']) yields 'a,b' which Postgres
  // cannot parse as json (SQLSTATE 22P02), so serialize arrays/objects to JSON.
  if (typeof value === 'object') value = JSON.stringify(value);
  return "'" + String(value).replace(/'/g, "''") + "'";
}

function whereSql(where) {
  const parts = Object.keys(where || {}).map(k => {
    const v = where[k];
    if (v === null || v === undefined) return qid(k) + ' IS NULL';
    return qid(k) + ' = ' + lit(v);
  });
  return parts.length ? ' WHERE ' + parts.join(' AND ') : '';
}

async function sql(text) {
  const res = await callTcb('ExecutePGSql', { EnvId: ENV_ID, Sql: text });
  if (res.AffectedRows !== undefined && res.AffectedRows >= 0 && (!res.Rows || !res.Rows.length)) {
    return { rows: [], affected: res.AffectedRows };
  }
  const rows = (res.Rows || []).map(r => {
    let cell = r;
    while (Array.isArray(cell) && cell.length === 1) cell = cell[0];
    if (typeof cell !== 'string') cell = JSON.stringify(cell);
    try { return JSON.parse(cell); } catch (_) { return null; }
  }).filter(Boolean);
  return { rows, affected: res.AffectedRows || 0 };
}

function selectJson(table, where) {
  return 'SELECT row_to_json(t)::text AS row FROM public.' + qid(table) + ' t' + whereSql(where);
}

function normalizeRow(row) {
  let x = row;
  while (Array.isArray(x) && x.length === 1) x = x[0];
  if (typeof x === 'string') {
    try { return JSON.parse(x); } catch (_) { return x; }
  }
  return x;
}

async function list(table, where = {}) {
  const result = await sql(selectJson(table, where));
  return result.rows.map(normalizeRow);
}

async function byId(table, id) {
  const rows = await list(table, { id });
  return rows[0] || null;
}

async function insert(table, data) {
  const keys = Object.keys(data);
  const cols = keys.map(qid).join(', ');
  const vals = keys.map(k => lit(data[k])).join(', ');
  const statement = 'WITH ins AS (INSERT INTO public.' + qid(table) + ' (' + cols + ') VALUES (' + vals + ') RETURNING *) '
    + 'SELECT row_to_json(t)::text AS row FROM ins t';
  const rows = (await sql(statement)).rows.map(normalizeRow);
  return rows[0] || null;
}

function assignments(data) {
  return Object.keys(data).map(k => qid(k) + ' = ' + lit(data[k])).join(', ');
}

async function update(table, id, data) {
  const statement = 'WITH upd AS (UPDATE public.' + qid(table) + ' SET ' + assignments(data)
    + ' WHERE ' + qid('id') + ' = ' + lit(id) + ' RETURNING *) '
    + 'SELECT row_to_json(t)::text AS row FROM upd t';
  const rows = (await sql(statement)).rows.map(normalizeRow);
  return rows[0] || null;
}

async function remove(table, id) {
  await sql('DELETE FROM public.' + qid(table) + ' WHERE ' + qid('id') + ' = ' + lit(id));
  return true;
}

async function updateBy(table, where, data) {
  await sql('UPDATE public.' + qid(table) + ' SET ' + assignments(data) + whereSql(where));
  return true;
}

async function removeBy(table, where) {
  await sql('DELETE FROM public.' + qid(table) + whereSql(where));
  return true;
}

async function listPrefix(table, key, prefix) {
  const clause = ' WHERE ' + qid(key) + ' LIKE ' + lit(String(prefix) + '%');
  return (await sql('SELECT row_to_json(t)::text AS row FROM public.' + qid(table) + ' t' + clause)).rows.map(normalizeRow);
}

async function removePrefix(table, key, prefix) {
  await sql('DELETE FROM public.' + qid(table) + ' WHERE ' + qid(key) + ' LIKE ' + lit(String(prefix) + '%'));
  return true;
}

module.exports = {
  list,
  byId,
  insert,
  update,
  remove,
  updateBy,
  removeBy,
  listPrefix,
  removePrefix
};

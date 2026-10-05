const crypto = require('node:crypto');
const { TYPES, normalize, hash, attachment, message } = require('./lib/form-mail');
const ORIGINS = new Set(['https://worldoflandmark.com', 'https://www.worldoflandmark.com', 'https://gc-cross-border.netlify.app']);

// 不使用通用 send-mail 的公開權限；這裡只接受三種固定表單及固定範本。
exports.handler = async function (event) {
  // 同步函式有執行上限；預留回填及回應時間，不能把整個 60 秒都留給 GAS。
  const deadline = Date.now() + 52000;
  const timeout = (max, reserve = 0) => AbortSignal.timeout(Math.max(1, Math.min(max, deadline - Date.now() - reserve)));
  const h = event.headers || {}, origin = h.origin || h.Origin;
  const cors = { 'Access-Control-Allow-Origin': ORIGINS.has(origin) ? origin : 'https://worldoflandmark.com',
    'Access-Control-Allow-Methods': 'POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type', Vary: 'Origin' };
  const reply = (statusCode, data) => ({ statusCode, headers: { ...cors, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }, body: JSON.stringify(data) });
  if (!ORIGINS.has(origin)) return reply(403, { ok: false, error: '請從 GC 官網送出表單。' });
  if (event.httpMethod === 'OPTIONS') return { statusCode: 204, headers: cors, body: '' };
  if (event.httpMethod !== 'POST') return reply(405, { ok: false, error: 'method_not_allowed' });
  const url = (process.env.SUPABASE_URL || '').replace(/\/$/, ''), key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key || !process.env.GAS_MAIL_URL || !process.env.GAS_MAIL_TOKEN) {
    return reply(503, { ok: false, error: '表單服務設定尚未完成，請聯絡 support@worldoflandmark.com。' });
  }
  if (event.isBase64Encoded || Buffer.byteLength(event.body || '') > 2500000) return reply(413, { ok: false, error: '表單內容過大。' });
  let req, data;
  try { req = JSON.parse(event.body || '{}'); data = normalize(req); }
  catch (e) { return reply(400, { ok: false, error: e.message }); }
  // Netlify 產生的連線資訊，不信任瀏覽器送來的 X-Forwarded-For。
  const ip = h['x-nf-client-connection-ip'];
  if (!ip) return reply(503, { ok: false, error: '無法驗證連線，請稍後再試。' });
  const ipHash = crypto.createHmac('sha256', process.env.GAS_MAIL_TOKEN).update(ip).digest('hex');
  const dbHeaders = { apikey: key, Authorization: 'Bearer ' + key, 'Content-Type': 'application/json', Prefer: 'return=representation' };
  async function db(route, method = 'GET', body) {
    const res = await fetch(url + '/rest/v1/' + route, { method, headers: dbHeaders,
      body: body === undefined ? undefined : JSON.stringify(body), signal: timeout(12000) });
    const content = await res.text();
    let result; try { result = content ? JSON.parse(content) : null; } catch { result = null; }
    if (!res.ok) { const err = new Error('database_error'); err.code = result?.code; err.reason = result?.message; throw err; }
    return result;
  }
  const ledgerRoute = 'web_form_deliveries?request_id=eq.' + req.request_id;
  const patch = changes => db(ledgerRoute, 'PATCH', { ...changes, updated_at: new Date().toISOString() });
  let delivery;
  try {
    delivery = await db('rpc/web_submit_form', 'POST', { p_request_id: req.request_id, p_kind: req.kind, p_data: data,
      p_hash: hash({ kind: req.kind, data }), p_ip_hash: ipHash });
  } catch (e) {
    if (e.reason === 'form_rate_limit') return reply(429, { ok: false, error: '送出次數較多，請稍後再試或聯絡客服。' });
    if (e.reason === 'request_conflict') return reply(409, { ok: false, error: '此送出識別碼已使用，請重新整理後重試。' });
    console.error('form database stage failed', req.kind, req.request_id, e.code || e.name);
    return reply(502, { ok: false, error: '目前無法確認資料是否收到。請保留內容，稍後按送出重試；系統會避免重複建立。' });
  }
  const success = status => reply(200, { ok: true, stored: true, request_id: req.request_id, mail_status: status });
  // 即使逾時或重複點擊，也不自動重寄，以免客戶收到兩封。
  if (delivery.mail_status !== 'prepared') return success(delivery.mail_status);
  let claimed;
  try { claimed = await db(ledgerRoute + '&mail_status=eq.prepared', 'PATCH', { mail_status: 'sending', updated_at: new Date().toISOString() }); }
  catch { return success('prepared'); }
  if (!claimed?.length) return success('sending');
  let file;
  try { file = await attachment(req.kind, data); }
  catch (e) {
    await patch({ mail_status: 'failed', mail_error: '附件產生失敗', attachment_error: '附件產生失敗' }).catch(() => {});
    return success('failed');
  }
  if (file?.buffer.toString('base64').length > 4 * 1024 * 1024) {
    await patch({ mail_status: 'failed', mail_error: '附件超過寄信安全上限' }).catch(() => {});
    return success('failed');
  }
  // PDF 不公開個資：私有 Storage，後台透過需登入的 form-file 下載。
  if (file && req.kind === 'diagnostic') {
    try {
      const objectKey = req.request_id + '/diagnostic.pdf';
      const uploaded = await fetch(url + '/storage/v1/object/web-form-files/' + objectKey, { method: 'POST',
        headers: { apikey: key, Authorization: 'Bearer ' + key, 'Content-Type': file.mimeType, 'x-upsert': 'false' },
        body: file.buffer, signal: timeout(15000, 5000) });
      if (!uploaded.ok) throw new Error('storage_error');
      await patch({ attachment_key: objectKey });
      await db(TYPES[req.kind].table + '?id=eq.' + delivery.form_id, 'PATCH', {
        pdf_url: 'https://admin-worlfoflandmark.netlify.app/.netlify/functions/form-file?request_id=' + req.request_id
      });
    } catch { await patch({ attachment_error: 'PDF 私有儲存或回填失敗；郵件附件仍會寄送' }).catch(() => {}); }
  }
  let status = 'unknown', error = '寄信服務回應不確定，請人工確認，不自動重寄';
  if (deadline - Date.now() < 5000) {
    await patch({ mail_status: 'failed', mail_error: '附件準備耗時過長；尚未呼叫寄信服務' }).catch(() => {});
    return success('failed');
  }
  try {
    const res = await fetch(process.env.GAS_MAIL_URL, { method: 'POST', redirect: 'follow',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify({ token: process.env.GAS_MAIL_TOKEN, ...message(req.kind, data, file, req.locale) }),
      signal: timeout(40000, 4000) });
    const raw = await res.text();
    let result; try { result = JSON.parse(raw); } catch { result = null; }
    if (res.ok && result?.ok === true) { status = 'sent'; error = null; }
    else if (result?.ok === false) { status = 'failed'; error = '寄信服務明確回報失敗，請檢查 Apps Script 執行紀錄'; }
  } catch { /* 逾時不代表沒寄出。 */ }
  try { await patch({ mail_status: status, mail_error: error, sent_at: status === 'sent' ? new Date().toISOString() : null }); }
  catch { console.error('form mail result persistence failed', req.kind, req.request_id, status); return success('unknown'); }
  return success(status);
};

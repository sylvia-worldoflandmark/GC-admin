const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
exports.handler = async event => {
  const reply = (statusCode, error) => ({ statusCode, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'Access-Control-Allow-Origin': 'https://admin-worlfoflandmark.netlify.app' }, body: JSON.stringify({ error }) });
  if (event.httpMethod !== 'GET') return reply(405, 'method_not_allowed');
  const id = event.queryStringParameters?.request_id;
  if (!UUID.test(id || '')) return reply(400, 'invalid_id');
  const url = (process.env.SUPABASE_URL || '').replace(/\/$/, ''), anon = process.env.SUPABASE_ANON_KEY, key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !anon || !key) return reply(503, 'service_not_configured');
  const jwt = String(event.headers?.authorization || '').replace(/^Bearer\s+/i, '').trim();
  if (!jwt) return reply(401, '請登入後台後下載');
  try {
    const authHeaders = { apikey: anon, Authorization: 'Bearer ' + jwt, 'Content-Type': 'application/json' };
    const who = await fetch(url + '/auth/v1/user', { headers: authHeaders, signal: AbortSignal.timeout(8000) });
    if (!who.ok) return reply(401, '登入已過期');
    const staff = await fetch(url + '/rest/v1/rpc/gc_is_staff', { method: 'POST', headers: authHeaders, body: '{}', signal: AbortSignal.timeout(8000) });
    if (!staff.ok || await staff.json() !== true) return reply(403, '需要後台人員權限');
    const headers = { apikey: key, Authorization: 'Bearer ' + key };
    const record = await fetch(url + '/rest/v1/web_form_deliveries?request_id=eq.' + id + '&select=attachment_key', { headers, signal: AbortSignal.timeout(8000) });
    if (!record.ok) return reply(502, '無法取得附件紀錄');
    const rows = await record.json(), object = rows[0]?.attachment_key;
    if (object !== id + '/diagnostic.pdf') return reply(404, '附件尚未產生');
    const res = await fetch(url + '/storage/v1/object/authenticated/web-form-files/' + object, { headers, signal: AbortSignal.timeout(15000) });
    if (!res.ok) return reply(404, '附件不存在');
    return { statusCode: 200, isBase64Encoded: true, headers: { 'Content-Type': 'application/pdf', 'Content-Disposition': 'attachment; filename="GC-diagnostic.pdf"', 'Cache-Control': 'private, no-store' }, body: Buffer.from(await res.arrayBuffer()).toString('base64') };
  } catch { return reply(502, '附件下載失敗，請稍後再試'); }
};

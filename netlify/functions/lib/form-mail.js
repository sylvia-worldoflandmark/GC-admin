const crypto = require('node:crypto');
const path = require('node:path');
const fs = require('node:fs');

const TYPES = {
  diagnostic: { table: 'form_submissions', title: '需求診斷表', subject: '已收到您的需求診斷表' },
  partner: { table: 'partner_applications', title: '服務商申請', subject: '已收到您的服務商申請' },
  inquiry: { table: 'inquiries', title: '商品詢價', subject: '已收到您的商品詢價' }
};
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const EMAIL = /^[^\s@<>\r\n]+@[^\s@<>\r\n]+\.[^\s@<>\r\n]+$/;
function clean(v, max = 500) {
  if (v == null) return '';
  if (typeof v !== 'string') throw new Error('欄位格式不正確');
  const s = v.trim();
  if (s.length > max) throw new Error('欄位內容過長');
  return s;
}
function normalize(req) {
  if (!req || !Object.hasOwn(TYPES, req.kind) || !UUID.test(req.request_id || '')) throw new Error('表單類型或識別碼不正確');
  const d = req.data;
  if (!d || typeof d !== 'object' || Array.isArray(d)) throw new Error('表單資料格式不正確');
  const company = clean(d.company_name), contact = clean(d.contact_name), email = clean(d.email, 254).toLowerCase();
  if (!company || !contact || !EMAIL.test(email)) throw new Error('請填寫公司名稱、聯絡人與有效的電子信箱');
  const result = { company_name: company, contact_name: contact, email };
  if (req.kind === 'diagnostic') {
    result.brand_name = clean(d.brand_name);
    const data = d.data;
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('診斷資料格式不正確');
    result.data = {};
    if (Object.keys(data).length > 60) throw new Error('診斷資料欄位過多');
    for (const k of Object.keys(data).sort()) {
      if (!k || ['__proto__', 'constructor', 'prototype'].includes(k) || k.length > 100 || /[<>\u0000-\u001f]/.test(k)) throw new Error('診斷欄位名稱不正確');
      result.data[k] = clean(data[k], 8000);
    }
    result.data['公司名稱'] = company;
    result.data['聯絡人'] = contact;
    result.data['電子信箱'] = email;
    result.submission_id = req.request_id;
  } else if (req.kind === 'partner') {
    for (const k of ['owner_name', 'phone', 'other_contact', 'services_provided']) result[k] = clean(d[k], k === 'services_provided' ? 8000 : 500);
    if (!result.owner_name || !result.services_provided) throw new Error('請填寫負責人與可提供的服務');
    result.raw = Object.assign({}, result);
  } else {
    result.other_contact = clean(d.other_contact);
    result.message = clean(d.message, 8000);
    if (!Array.isArray(d.products) || !d.products.length || d.products.length > 2500) throw new Error('請選擇詢價商品（最多 2500 項）');
    result.products = d.products.map(p => {
      if (!p || typeof p !== 'object') throw new Error('商品資料格式不正確');
      const row = {};
      for (const k of ['sku', 'name', 'name_en', 'brand', 'category', 'origin']) row[k] = clean(p[k], 1000);
      if (!row.sku || (!row.name && !row.name_en)) throw new Error('商品編號或名稱不可空白');
      row.stock_regions = Array.isArray(p.stock_regions) ? p.stock_regions.map(v => clean(v, 100)).slice(0, 30) : [];
      return row;
    });
    result.item_count = result.products.length;
    result.submission_id = req.request_id;
  }
  // 不接受任意收件人、主旨、HTML、附件或前端指定的郵件狀態。
  result.suspect_reason = clean(d.referral_code, 500) ? 'honeypot' : null;
  return result;
}
function hash(v) { return crypto.createHash('sha256').update(JSON.stringify(v)).digest('hex'); }
function escape(v) { return String(v || '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]); }
function rows(kind, data) {
  if (kind === 'diagnostic') return Object.entries(data.data);
  return Object.entries(kind === 'partner' ? {
    '公司名稱': data.company_name, '負責人': data.owner_name, '聯絡人': data.contact_name,
    '電子信箱': data.email, '電話': data.phone, '其他聯絡方式': data.other_contact, '可提供服務': data.services_provided
  } : { '公司名稱': data.company_name, '聯絡人': data.contact_name, '電子信箱': data.email,
    '其他聯絡方式': data.other_contact, '品項數': String(data.item_count), '備註': data.message });
}
async function attachment(kind, data) {
  const filename = ('GC' + TYPES[kind].title + '_' + data.company_name).replace(/[\\/:*?"<>|\r\n]/g, '_').slice(0, 100);
  if (kind === 'partner') return null;
  if (kind === 'inquiry') {
    const ExcelJS = require('exceljs');
    const book = new ExcelJS.Workbook();
    book.creator = 'GC 跨境服務';
    const sheet = book.addWorksheet('詢價清單');
    sheet.columns = [
      { header: 'SKU', key: 'sku', width: 24 }, { header: '商品名稱', key: 'name', width: 48 },
      { header: '品牌', key: 'brand', width: 30 }, { header: '分類', key: 'category', width: 20 },
      { header: '原產地', key: 'origin', width: 16 }, { header: '存貨地', key: 'stock', width: 24 }
    ];
    for (const p of data.products) sheet.addRow({ ...p, name: p.name || p.name_en, stock: p.stock_regions.join('、') });
    sheet.getRow(1).font = { bold: true, color: { argb: 'FFFFFFFF' } };
    sheet.getRow(1).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF102A43' } };
    sheet.views = [{ state: 'frozen', ySplit: 1 }];
    sheet.autoFilter = 'A1:F1';
    sheet.eachRow(row => { row.alignment = { vertical: 'top', wrapText: true }; });
    return { filename: filename + '.xlsx', mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', buffer: Buffer.from(await book.xlsx.writeBuffer()) };
  }
  const PDFDocument = require('pdfkit');
  const doc = new PDFDocument({ size: 'A4', margin: 48, bufferPages: true, info: { Title: 'GC 需求診斷表', Author: 'GC 跨境服務' } });
  const chunks = [];
  const done = new Promise((resolve, reject) => { doc.on('data', c => chunks.push(c)); doc.on('end', () => resolve(Buffer.concat(chunks))); doc.on('error', reject); });
  const fontName = 'NotoSansCJKtc-Regular.otf';
  const font = [path.join(__dirname, 'fonts', fontName), path.join(__dirname, 'lib', 'fonts', fontName),
    path.join(process.cwd(), 'netlify', 'functions', 'lib', 'fonts', fontName)].find(p => fs.existsSync(p));
  if (!font) throw new Error('PDF Chinese font missing');
  doc.font(font);
  doc.fontSize(22).fillColor('#102A43').text('GC 需求診斷表');
  doc.moveDown().fontSize(10).fillColor('#52657A').text('世界之地標有限公司 | support@worldoflandmark.com');
  doc.moveDown();
  for (const [label, value] of rows(kind, data)) {
    if (!value) continue;
    if (doc.y > doc.page.height - 140) doc.addPage();
    doc.fontSize(10).fillColor('#52657A').text(label);
    doc.fontSize(11).fillColor('#102A43').text(String(value), { lineGap: 4 });
    doc.moveDown(0.8);
  }
  const range = doc.bufferedPageRange();
  for (let i = range.start; i < range.start + range.count; i++) {
    doc.switchToPage(i); doc.fontSize(8).fillColor('#52657A').text(String(i + 1) + ' / ' + range.count, 48, doc.page.height - 34, { lineBreak: false });
  }
  doc.end();
  return { filename: filename + '.pdf', mimeType: 'application/pdf', buffer: await done };
}
function message(kind, data, file, locale) {
  const title = TYPES[kind].title;
  const lead = locale === 'en' ? 'We have received your submission. Our GC team will contact you within 3 business days.' : locale === 'ja' ? 'お申し込みを受け付けました。GC担当者より3営業日以内にご連絡いたします。' : '我們已收到您的' + title + '，GC 團隊將於 3 個工作天內與您聯繫。';
  const detail = rows(kind, data).filter(([, v]) => v).map(([k, v]) => '<tr><th style="text-align:left;padding:10px;border-bottom:1px solid #e4eaf0;width:30%">' + escape(k) + '</th><td style="padding:10px;border-bottom:1px solid #e4eaf0;white-space:pre-wrap">' + escape(v) + '</td></tr>').join('');
  return {
    to: data.email, bcc: 'support@worldoflandmark.com', replyTo: 'support@worldoflandmark.com',
    fromName: 'GC 跨境服務', subject: '【GC 跨境服務】' + TYPES[kind].subject,
    text: data.contact_name + ' 您好，\n\n' + lead + '\n\n' + rows(kind, data).filter(([, v]) => v).map(([k, v]) => k + '：' + v).join('\n') + '\n\nGC 跨境服務\nsupport@worldoflandmark.com',
    html: '<div style="font-family:Arial,sans-serif;color:#102a43;max-width:680px;margin:auto;line-height:1.8"><h2>GC 跨境服務</h2><p>' + escape(data.contact_name) + ' 您好，</p><p>' + escape(lead) + '</p>' + (file ? '<p>附件為您的填寫內容／詢價清單副本，供您留存。</p>' : '') + '<table style="width:100%;border-collapse:collapse;font-size:14px">' + detail + '</table><p>如需補充資料，請直接回覆此信。<br>GC 跨境服務｜世界之地標有限公司</p></div>',
    attachments: file ? [{ filename: file.filename, mimeType: file.mimeType, base64: file.buffer.toString('base64') }] : [],
    kind: 'web_' + kind
  };
}
module.exports = { TYPES, UUID, normalize, hash, attachment, message };

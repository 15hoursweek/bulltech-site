// 受託ページ（https://bulltech.work/dev/）の問い合わせフォームの受け口。
// 受け取った内容を、登録済みの宛先（TO_ADDRESS・secret）へメールで送るだけ。保存はしない。

import { EmailMessage } from 'cloudflare:email';

const ORIGIN = 'https://bulltech.work';
const MAX_BODY_BYTES = 10_000;
const LIMITS = { name: 40, contact: 120, message: 2000 };

function corsHeaders(origin) {
  return {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Max-Age': '86400',
    'Vary': 'Origin',
  };
}

function json(body, status) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', ...corsHeaders(ORIGIN) },
  });
}

// 件名・返信先に入る値は改行などの制御文字を除く（メールヘッダーの書き換え防止）
function cleanLine(value, max) {
  return String(value ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
}

// 本文は改行を残し、それ以外の制御文字を除く
function cleanBody(value, max) {
  return String(value ?? '')
    .replace(/\r\n?/g, '\n')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
    .trim()
    .slice(0, max);
}

const isEmail = (s) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s);

// 件名のRFC 2047エンコード（UTF-8・Base64）。1語が長くなりすぎないよう文字単位で区切る
function encodeHeaderWord(value) {
  const words = [];
  let chunk = '';
  let bytes = 0;
  for (const ch of value) {
    const n = new TextEncoder().encode(ch).length;
    if (bytes + n > 45) {
      words.push(chunk);
      chunk = '';
      bytes = 0;
    }
    chunk += ch;
    bytes += n;
  }
  if (chunk) words.push(chunk);
  return words.map((w) => `=?UTF-8?B?${base64(w)}?=`).join(' ');
}

// 本文のBase64（76文字ごとに改行）
function base64(value) {
  const bin = String.fromCharCode(...new TextEncoder().encode(value));
  return btoa(bin);
}

function wrapBase64(value) {
  return base64(value).replace(/.{1,76}/g, '$&\r\n').trimEnd();
}

// メールヘッダーのToだけを表示用の宛先にし、実際の配送先（TO_ADDRESS）は封筒の宛先として別に渡す
function buildMime({ from, displayTo, replyTo, subject, text }) {
  const headers = [
    `From: ${from}`,
    `To: ${displayTo}`,
  ];
  if (replyTo) headers.push(`Reply-To: ${replyTo}`);
  headers.push(
    `Subject: ${encodeHeaderWord(subject)}`,
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=UTF-8',
    'Content-Transfer-Encoding: base64',
  );
  return `${headers.join('\r\n')}\r\n\r\n${wrapBase64(text)}\r\n`;
}

export default {
  async fetch(request, env) {
    const origin = request.headers.get('Origin') || '';
    const allowed = origin === ORIGIN;

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: allowed ? 204 : 403, headers: allowed ? corsHeaders(ORIGIN) : {} });
    }
    if (request.method !== 'POST') {
      return json({ ok: false, error: 'method' }, 405);
    }
    if (!allowed) {
      return json({ ok: false, error: 'forbidden' }, 403);
    }

    const length = Number(request.headers.get('Content-Length') || 0);
    if (length > MAX_BODY_BYTES) {
      return json({ ok: false, error: 'too_large' }, 413);
    }

    let form;
    try {
      form = await request.formData();
    } catch {
      return json({ ok: false, error: 'bad_request' }, 400);
    }

    const field = (key) => (typeof form.get(key) === 'string' ? form.get(key) : '');

    // 人には見えない入力欄（website）に値が入ったものは自動投稿とみなし、成功のように返して捨てる
    if (field('website').trim() !== '') {
      return json({ ok: true }, 200);
    }

    const name = cleanLine(field('name'), LIMITS.name);
    const contact = cleanLine(field('contact'), LIMITS.contact);
    const message = cleanBody(field('message'), LIMITS.message);
    if (!name || !contact || !message) {
      return json({ ok: false, error: 'invalid' }, 400);
    }

    const text = [
      '受託ページから問い合わせがありました。',
      '',
      `お名前: ${name}`,
      `連絡先: ${contact}`,
      '',
      '困っていること:',
      message,
      '',
    ].join('\n');

    const raw = buildMime({
      from: env.FROM_ADDRESS,
      displayTo: env.DISPLAY_TO,
      replyTo: isEmail(contact) ? contact : '',
      subject: `【受託ページ】${name}`,
      text,
    });

    try {
      await env.EMAIL.send(new EmailMessage(env.FROM_ADDRESS, env.TO_ADDRESS, raw));
      return json({ ok: true }, 200);
    } catch (err) {
      console.error('send failed', err && err.code, err && err.message);
      return json({ ok: false, error: 'send_failed' }, 502);
    }
  },
};

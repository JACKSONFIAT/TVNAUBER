import integration from '../../lib/rd-server.cjs';
import funnelNames from '../../lib/funis.json' with { type: 'json' };
import panel from '../../lib/painel.cjs';
import { createHmac, timingSafeEqual } from 'node:crypto';

const { createRankingLoader, createPanelAccess, rankingError, periodPattern, monthInBrazil } = integration;
const password = process.env.NAUBER_PANEL_PASSWORD;
const token = process.env.NAUBER_RD_TOKEN?.trim();
const hasAccess = password?.length >= 16 ? createPanelAccess(password) : null;
const load = token && createRankingLoader({ token, funnelNames });
const cookieName = '__Host-nauber-panel';
const sessionSeconds = 7 * 24 * 60 * 60;
const plainHtmlHeaders = { 'Content-Type': 'text/html; charset=utf-8' };
const headers = {
  'Cache-Control': 'private, no-store',
  'Netlify-CDN-Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'X-Frame-Options': 'DENY',
  'X-Robots-Tag': 'noindex, nofollow',
};

function json(status, result, extra = {}) {
  return Response.json(result, { status, headers: { ...headers, ...extra } });
}

function signature(expiry) {
  return createHmac('sha256', password).update(`nauber-panel-session/v1/${expiry}`).digest('hex');
}

function hasSession(request) {
  const cookie = (request.headers.get('cookie') ?? '').split(/;\s*/).find((part) => part.startsWith(`${cookieName}=`));
  const session = /^([0-9]{10,12})\.([a-f0-9]{64})$/.exec(cookie?.slice(cookieName.length + 1) ?? '');
  if (!session || Number(session[1]) <= Math.floor(Date.now() / 1000)) return false;
  return timingSafeEqual(Buffer.from(session[2], 'hex'), Buffer.from(signature(session[1]), 'hex'));
}

function loginPage(invalid = false) {
  const message = invalid ? '<p class="error" role="alert">Senha incorreta. Confira e tente novamente.</p>' : '';
  const html = `<!doctype html>
<html lang="pt-BR">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Entrar | Painel Nauber</title>
  <style>
    * { box-sizing: border-box; }
    body { margin: 0; padding: 32px 20px; min-height: 100vh; display: grid; place-items: center; background: #000; color: #f7faf7; font: 20px/1.45 'Segoe UI', Arial, sans-serif; }
    main { width: 100%; max-width: 540px; padding: 28px; background: #0d100e; border: 1px solid #28322c; border-top: 3px solid #8be99f; border-radius: 10px; }
    h1 { margin: 0 0 8px; font-size: 34px; line-height: 1.1; }
    p { margin: 0 0 22px; color: #b0bdb4; }
    label { display: block; margin-bottom: 6px; }
    input,button { width: 100%; min-height: 52px; padding: 10px 12px; font: inherit; border-radius: 6px; }
    input { background: #121a15; color: #fff; border: 1px solid #617369; }
    button { margin-top: 14px; background: #a5ecae; color: #0b2213; border: 0; font-weight: bold; cursor: pointer; }
    input:focus,button:focus { outline: 3px solid #8be99f; outline-offset: 3px; }
    .error { margin: 12px 0 0; color: #ffd1c7; }
  </style>
</head>
<body>
  <main>
    <h1>Painel Nauber</h1>
    <p>Digite a senha para ver o ranking de vendas.</p>
    <form action="/" method="post">
      <label for="senha">Senha do painel</label>
      <input id="senha" type="password" name="password" autocomplete="current-password" required>
      ${message}
      <button type="submit">Entrar</button>
    </form>
  </main>
</body>
</html>`;
  return new Response(html, {
    status: invalid ? 401 : 200,
    headers: {
      ...headers,
      ...plainHtmlHeaders,
      'Referrer-Policy': 'same-origin',
      'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
    },
  });
}

async function signIn(request, url) {
  const origin = request.headers.get('origin');
  if (origin && origin !== url.origin) return json(403, { error: 'Origem da solicitação inválida.' });
  if (!(request.headers.get('content-type') ?? '').startsWith('application/x-www-form-urlencoded')) {
    return json(415, { error: 'Use o formulário de entrada do painel.' });
  }
  const body = await request.text();
  if (body.length > 8192) return json(413, { error: 'Solicitação muito longa.' });
  const supplied = new URLSearchParams(body).get('password');
  const authorization = supplied && `Basic ${Buffer.from(`nauber:${supplied}`).toString('base64')}`;
  if (!authorization || !hasAccess(authorization)) return loginPage(true);
  const expiry = Math.floor(Date.now() / 1000) + sessionSeconds;
  return new Response(null, {
    status: 303,
    headers: {
      ...headers,
      Location: '/',
      'Set-Cookie': `${cookieName}=${expiry}.${signature(expiry)}; Max-Age=${sessionSeconds}; Path=/; Secure; HttpOnly; SameSite=Lax`,
    },
  });
}

export default async function painel(request) {
  if (!hasAccess || !load) return json(503, { error: 'Configure o token e a senha do painel nas variáveis do Netlify e publique novamente.' });
  const url = new URL(request.url);
  if (url.pathname === '/' && request.method === 'POST') return signIn(request, url);
  if (request.method !== 'GET') return json(405, { error: 'Método indisponível.' });
  if (!hasSession(request)) {
    if (url.pathname === '/') return loginPage();
    return json(401, { error: 'Abra a página do painel e entre com a senha.' });
  }
  if (url.pathname === '/') {
    return new Response(panel, {
      headers: {
        ...headers,
        ...plainHtmlHeaders,
        'Content-Security-Policy': "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
      },
    });
  }
  if (url.pathname !== '/api/ranking') return json(404, { error: 'Endereço não encontrado.' });
  const period = url.searchParams.get('period') ?? monthInBrazil.format(new Date());
  if (!periodPattern.test(period)) return json(400, { error: 'Informe um mês válido.' });
  try {
    return json(200, await load(period));
  } catch (error) {
    return json(502, { error: rankingError(error) });
  }
}

export const config = { path: ['/', '/api/ranking'] };

import integration from '../../lib/rd-server.cjs';
import funnelNames from '../../lib/funis.json' with { type: 'json' };
import panel from '../../lib/painel.cjs';

const { createRankingLoader, createPanelAccess, rankingError, periodPattern, monthInBrazil } = integration;
const password = process.env.NAUBER_PANEL_PASSWORD;
const token = process.env.NAUBER_RD_TOKEN?.trim();
const hasAccess = password?.length >= 16 ? createPanelAccess(password) : null;
const load = token && createRankingLoader({ token, funnelNames });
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

export default async function painel(request) {
  if (!hasAccess || !load) return json(503, { error: 'Configure o token e a senha do painel nas variáveis do Netlify e publique novamente.' });
  if (!hasAccess(request.headers.get('authorization'))) {
    return json(401, { error: 'Entre com as credenciais do painel.' }, { 'WWW-Authenticate': 'Basic realm="Painel Nauber", charset="UTF-8"' });
  }
  if (request.method !== 'GET') return json(405, { error: 'Método indisponível.' });
  const url = new URL(request.url);
  if (url.pathname === '/') {
    return new Response(panel, {
      headers: {
        ...headers,
        'Content-Type': 'text/html; charset=utf-8',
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

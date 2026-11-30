const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { createHash, timingSafeEqual } = require('node:crypto');

const host = '127.0.0.1';
const port = 8787;
const base = 'https://crm.rdstation.com/api/v1/';
const refreshMs = 5 * 60 * 1000;
const periodPattern = /^20\d{2}-(0[1-9]|1[0-2])$/;
const monthInBrazil = new Intl.DateTimeFormat('sv-SE', { timeZone: 'America/Sao_Paulo', year: 'numeric', month: '2-digit' });
const normalize = (value) => value.normalize('NFD').replace(/\p{M}/gu, '').trim().replace(/\s+/g, ' ').toLowerCase();
const id = (item) => item?.id ?? item?._id;

class IntegrationError extends Error {}

function createPanelAccess(password) {
  const digest = (value) => createHash('sha256').update(value).digest();
  const expected = digest(`nauber:${password}`);
  return (authorization) => {
    const basic = /^Basic ([A-Za-z0-9+/]+={0,2})$/i.exec(authorization ?? '');
    return Boolean(basic && timingSafeEqual(expected, digest(Buffer.from(basic[1], 'base64'))));
  };
}

function rankingError(error) {
  return error instanceof IntegrationError ? error.message : 'O painel não conseguiu ler a resposta do RD Station CRM.';
}

function createRankingLoader({ token, funnelNames, request = fetch, now = () => Date.now() }) {
  let cached;
  let pending;

  async function rd(resource, params) {
    const url = new URL(resource, base);
    url.search = new URLSearchParams({ ...params, token });
    let response;
    try {
      response = await request(url, { headers: { Accept: 'application/json' }, redirect: 'error', signal: AbortSignal.timeout(20000) });
    } catch {
      throw new IntegrationError('Falha de rede ao consultar o RD Station CRM. Confira a conexão do computador.');
    }
    if (response.status === 401 || response.status === 403) throw new IntegrationError('O RD recusou o acesso. Confira o token, o plano e as permissões da conta.');
    if (response.status === 429) throw new IntegrationError('Limite de consultas da RD atingido. O painel tentará novamente em alguns minutos.');
    if (!response.ok) throw new IntegrationError(`O RD retornou um erro (HTTP ${response.status}).`);
    return response.json();
  }

  async function findPipelines() {
    const matches = funnelNames.map(() => []);
    for (let page = 1; page <= 50; page += 1) {
      const rows = await rd('deal_pipelines', { page, limit: 200 });
      if (!Array.isArray(rows)) throw new IntegrationError('A RD retornou uma lista de funis em formato inesperado.');
      for (const row of rows) {
        if (typeof row.name !== 'string' || !id(row)) continue;
        const index = funnelNames.findIndex((name) => normalize(name) === normalize(row.name));
        if (index !== -1 && !matches[index].includes(id(row))) matches[index].push(id(row));
      }
      if (rows.length < 200) break;
      if (page === 50) throw new IntegrationError('A lista de funis excedeu o limite de consulta.');
    }
    return matches.map((ids, index) => {
      if (ids.length !== 1) {
        const reason = ids.length ? 'encontrou mais de um funil com o nome' : 'não encontrou o funil';
        throw new IntegrationError(`A integração ${reason} “${funnelNames[index]}”. Confira o nome no CRM e no arquivo funis.json.`);
      }
      return ids[0];
    });
  }

  async function loadFunnel(pipeline, period) {
    const [year, month] = period.split('-').map(Number);
    const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
    const query = {
      deal_pipeline_id: pipeline, closed_at: 'true', closed_at_period: 'true',
      start_date: `${period}-01T00:00:00-03:00`, end_date: `${period}-${lastDay}T23:59:59.999-03:00`,
      limit: 200
    };
    const sellers = new Map();
    const seen = new Set();
    const usedCursors = new Set();
    let cursor;
    for (let page = 1; page <= 50; page += 1) {
      const result = await rd('deals', { ...query, ...(cursor ? { next_page: cursor } : { page }) });
      if (!Array.isArray(result.deals) || typeof result.has_more !== 'boolean') throw new IntegrationError('A RD retornou negociações em formato inesperado.');
      if (result.total > 10000 || (page === 50 && result.has_more)) throw new IntegrationError('Um funil ultrapassou o limite de 10 mil registros por mês da API.');
      for (const deal of result.deals) {
        if (deal.win !== true && deal.win !== false) continue;
        const date = new Date(deal.closed_at ?? NaN);
        if (!Number.isFinite(date.getTime())) throw new IntegrationError('Uma negociação fechada no CRM veio sem data de fechamento válida.');
        if (monthInBrazil.format(date) !== period) continue;
        const dealId = id(deal);
        if (!dealId) throw new IntegrationError('Uma negociação do CRM veio sem identificador.');
        if (seen.has(dealId)) continue;
        seen.add(dealId);
        const owner = deal.user;
        const name = typeof owner?.name === 'string' ? owner.name.trim() : '';
        const key = id(owner) ?? (name ? `nome:${name}` : 'sem-responsavel');
        const seller = sellers.get(key) ?? [name || (id(owner) ? 'Responsável sem nome' : 'Sem responsável'), 0, 0, 0];
        seller[3] += 1;
        if (deal.win) {
          if (typeof deal.amount_total !== 'number' || !Number.isFinite(deal.amount_total) || deal.amount_total < 0) throw new IntegrationError('Uma venda ganha veio com valor total inválido. Confira os valores no CRM.');
          seller[1] += Math.round(deal.amount_total * 100);
          seller[2] += 1;
        }
        sellers.set(key, seller);
      }
      if (!result.has_more) break;
      cursor = typeof result.next_page === 'string' && result.next_page ? result.next_page : undefined;
      if (cursor && usedCursors.has(cursor)) throw new IntegrationError('A RD repetiu uma página. Tente atualizar o painel novamente.');
      if (cursor) usedCursors.add(cursor);
    }
    return [...sellers.values()].map(([name, cents, sales, closed]) => [name, cents / 100, sales, closed]);
  }

  return async function load(period) {
    while (pending) {
      if (pending.period === period) return pending.result;
      await pending.result.catch(() => {});
    }
    if (cached?.period === period && now() - Date.parse(cached.updatedAt) < refreshMs) return cached;
    const result = (async () => {
      const pipelines = await findPipelines();
      const groups = [];
      for (const pipeline of pipelines) groups.push(await loadFunnel(pipeline, period));
      cached = { period, groups, updatedAt: new Date(now()).toISOString(), example: false };
      return cached;
    })();
    pending = { period, result };
    try {
      return await result;
    } finally {
      pending = undefined;
    }
  };
}

function start(token, web) {
  const hasAccess = web && createPanelAccess(web.password);
  const listenHost = web ? '0.0.0.0' : host;
  const listenPort = web ? web.port : port;
  const source = fs.readFileSync(path.join(__dirname, 'painel-nauber-tv.html'), 'utf8');
  const panel = source.replace('<!-- painel-Nauber:modo-local -->', '<meta name="nauber-crm-live" content="1">');
  const names = JSON.parse(fs.readFileSync(path.join(__dirname, 'funis.json'), 'utf8').replace(/^\uFEFF/, ''));
  if (!Array.isArray(names) || names.length !== 3 || names.some((name) => typeof name !== 'string' || !name.trim()) || new Set(names.map(normalize)).size !== 3) {
    throw new Error('Configure três nomes de funil diferentes no arquivo funis.json, na ordem do painel.');
  }
  const load = createRankingLoader({ token, funnelNames: names });
  function json(response, status, result) {
    response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    response.end(JSON.stringify(result));
  }
  const server = http.createServer(async (request, response) => {
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('Referrer-Policy', 'no-referrer');
    response.setHeader('X-Frame-Options', 'DENY');
    if (!web && request.headers.host !== `${host}:${port}`) return json(response, 403, { error: 'Acesso local apenas.' });
    if (request.method !== 'GET' || !request.url?.startsWith('/')) return json(response, 405, { error: 'Método indisponível.' });
    const url = new URL(`http://${host}:${port}${request.url}`);
    if (web && url.pathname === '/healthz') return json(response, 200, { status: 'ok' });
    if (web && !hasAccess(request.headers.authorization)) {
      response.setHeader('WWW-Authenticate', 'Basic realm="Painel Nauber", charset="UTF-8"');
      return json(response, 401, { error: 'Entre com as credenciais do painel.' });
    }
    if (url.pathname === '/') {
      response.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'");
      response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      return response.end(panel);
    }
    if (url.pathname !== '/api/ranking') return json(response, 404, { error: 'Endereço não encontrado.' });
    const period = url.searchParams.get('period') ?? monthInBrazil.format(new Date());
    if (!periodPattern.test(period)) return json(response, 400, { error: 'Informe um mês válido.' });
    try {
      json(response, 200, await load(period));
    } catch (error) {
      json(response, 502, { error: rankingError(error) });
    }
  });
  server.on('error', (error) => {
    console.error(error.code === 'EADDRINUSE' ? `A porta ${listenPort} já está em uso.` : 'Não foi possível iniciar o servidor do painel.');
    process.exitCode = 1;
  });
  server.listen(listenPort, listenHost, () => {
    if (web) {
      console.log(`Painel web em execução na porta ${listenPort}.`);
      return;
    }
    const address = `http://${host}:${port}/`;
    console.log(`Painel disponivel: ${address}`);
    console.log('Mantenha esta janela aberta durante a exibicao. Para encerrar, pressione Ctrl+C.');
    if (process.platform === 'win32' && process.argv.includes('--open-browser')) {
      execFile('rundll32.exe', ['url.dll,FileProtocolHandler', address], { windowsHide: true }, (error) => {
        if (error) console.log(`Digite ${address} no navegador para abrir o painel.`);
      });
    }
  });
}

if (require.main === module) {
  const token = process.env.NAUBER_RD_TOKEN?.trim();
  const web = process.argv.includes('--web') ? { password: process.env.NAUBER_PANEL_PASSWORD, port: Number(process.env.PORT || 10000) } : null;
  if (!token) {
    console.error(web ? 'Configure NAUBER_RD_TOKEN no ambiente do servidor.' : 'Informe o token pelo arquivo iniciar-painel.cmd.');
    process.exitCode = 1;
  } else if (web && (!web.password || web.password.length < 16 || !Number.isInteger(web.port) || web.port < 1 || web.port > 65535)) {
    console.error('Configure NAUBER_PANEL_PASSWORD com pelo menos 16 caracteres e uma porta PORT válida.');
    process.exitCode = 1;
  } else {
    delete process.env.NAUBER_RD_TOKEN;
    delete process.env.NAUBER_PANEL_PASSWORD;
    try { start(token, web); } catch { console.error('Confira os arquivos do painel e os três nomes em funis.json.'); process.exitCode = 1; }
  }
}

module.exports = { createRankingLoader, createPanelAccess, rankingError, periodPattern, monthInBrazil };

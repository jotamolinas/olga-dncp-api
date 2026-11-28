const express = require('express');
const cors = require('cors');
const path = require('path');

const app = express();
app.use(cors());
app.use(express.json({ limit: '1mb' }));

const DNCP_BASE_URL = 'https://www.contrataciones.gov.py/datos/api/v3/doc';
const OAUTH_URL = `${DNCP_BASE_URL}/oauth/token`;
const GEMINI_API_KEY = process.env.GEMINI_API_KEY || '';
const GEMINI_MODEL = process.env.GEMINI_MODEL || 'gemini-3.8-flash';

function normalizeRequestToken(rawToken) {
  const trimmed = (rawToken || '').trim();
  if (!trimmed) return '';
  const mod = trimmed.length % 4;
  const padded = mod ? trimmed + '='.repeat(4 - mod) : trimmed;
  try {
    const decoded = Buffer.from(padded, 'base64').toString('ascii');
    const [key, secret] = decoded.split(':');
    if (key && secret && key.length === 36 && secret.length === 36) {
      return Buffer.from(`${key}:${secret}`, 'utf8').toString('base64');
    }
  } catch (_) {}
  return padded;
}

class DncpTokenManager {
  constructor(rawToken) {
    this.requestToken = normalizeRequestToken(rawToken ?? process.env.DNCP_REQUEST_TOKEN ?? '');
    this.accessToken = null;
    this.expiresAt = 0;
  }

  async getToken() {
    if (!this.requestToken) return null;
    const now = Date.now() / 1000;
    if (this.accessToken && now < this.expiresAt - 60) {
      return this.accessToken;
    }

    const resp = await fetch(OAUTH_URL, {
      method: 'POST',
      headers: {
        Authorization: `Basic ${this.requestToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ grant_type: 'client_credentials' }),
    });

    if (!resp.ok) {
      const text = await resp.text().catch(() => '');
      throw new Error(`OAuth DNCP error ${resp.status}: ${text.slice(0, 200)}`);
    }

    const data = await resp.json();
    this.accessToken = data.access_token;
    const expiresIn = Number(data.expires_in || 3600);
    this.expiresAt = now + expiresIn;
    return this.accessToken;
  }
}

const tokenManager = new DncpTokenManager();

function normalizarEstado(estado) {
  const s = String(estado || '').trim();
  if (!s) return '';
  const map = {
    'En Convocatoria (Abierta)': 'active',
    'En Convocatoria': 'active',
    Adjudicada: 'complete',
    Desierta: 'unsuccessful',
    Cancelada: 'cancelled',
  };
  return map[s] || s;
}

async function dncpGet(endpointPath, params = {}) {
  const url = new URL(`${DNCP_BASE_URL}${endpointPath}`);
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && String(v).trim() !== '') {
      url.searchParams.set(k, String(v));
    }
  }

  const headers = { Accept: 'application/json' };
  const token = await tokenManager.getToken().catch(() => null);
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }

  const resp = await fetch(url.toString(), { headers });
  if (!resp.ok) {
    const errText = await resp.text().catch(() => '');
    throw new Error(`DNCP API ${resp.status}: ${errText.slice(0, 220)}`);
  }
  return resp.json();
}

function extraerMontoReferencial(item, tender, buyer, compiled) {
  const candidatos = [
    tender?.value?.amount,
    tender?.value?.estimatedAmount,
    tender?.value?.maxAmount,
    compiled?.tender?.value?.amount,
    buyer?.value?.amount,
    item?.tender?.value?.amount,
  ];

  for (const val of candidatos) {
    if (typeof val === 'number' && Number.isFinite(val) && val > 0) {
      return val;
    }
    if (typeof val === 'string') {
      const limpio = Number(val.replace(/[^\d.-]/g, ''));
      if (Number.isFinite(limpio) && limpio > 0) return limpio;
    }
  }

  const items = Array.isArray(tender?.items) ? tender.items : [];
  let sumaItems = 0;
  for (const it of items) {
    const qty = Number(it?.quantity ?? 1);
    const unit = Number(it?.unit?.value?.amount ?? it?.price?.amount ?? 0);
    if (Number.isFinite(qty) && Number.isFinite(unit) && qty > 0 && unit > 0) {
      sumaItems += qty * unit;
    }
  }
  return sumaItems > 0 ? sumaItems : null;
}

function resumirLlamado(item) {
  const compiled = item?.compiledRelease || item || {};
  const tender = compiled?.tender || {};
  const buyer = compiled?.buyer || tender?.procuringEntity || {};
  const value = tender?.value || {};
  const tenderPeriod = tender?.tenderPeriod || {};
  const enquiryPeriod = tender?.enquiryPeriod || {};

  return {
    ocid: item?.ocid || compiled?.ocid || '',
    idLlamado: tender?.id || '',
    titulo: tender?.title || 'Sin título',
    descripcion: tender?.description || '',
    estado: tender?.statusDetails || tender?.status || '',
    modalidad: tender?.procurementMethodDetails || tender?.procurementMethod || '',
    convocante: buyer?.name || tender?.procuringEntity?.name || '',
    montoReferencial: extraerMontoReferencial(item, tender, buyer, compiled),
    moneda: value?.currency || 'PYG',
    fechaPublicacion: tenderPeriod?.startDate || compiled?.date || '',
    fechaCierreOfertas: tenderPeriod?.endDate || '',
    fechaTopeConsultas: enquiryPeriod?.endDate || '',
  };
}

app.get('/', (_req, res) => {
  res.json({ ok: true, service: 'olga-dncp-api', status: 'running' });
});

app.get('/health', (_req, res) => {
  res.json({ ok: true, service: 'olga-dncp-api' });
});

app.get('/favicon.ico', (_req, res) => {
  res.setHeader('Cache-Control', 'public, max-age=86400');
  res.sendFile(path.join(__dirname, 'favicon.ico'));
});

app.get('/api/dncp/llamados', async (req, res) => {
  try {
    const titulo = typeof req.query.titulo === 'string' ? req.query.titulo.trim() : '';
    const convocante = typeof req.query.convocante === 'string' ? req.query.convocante.trim() : '';
    const modalidad = typeof req.query.modalidad === 'string' ? req.query.modalidad.trim() : '';
    const estadoRaw = typeof req.query.estado === 'string' ? req.query.estado.trim() : '';
    const estado = normalizarEstado(estadoRaw);
    const pagina = Math.max(1, parseInt(req.query.pagina || req.query.page || '1', 10) || 1);
    const itemsPorPagina = Math.min(
      50,
      Math.max(1, parseInt(req.query.itemsPorPagina || req.query.limit || '20', 10) || 20)
    );

    const raw = await dncpGet('/search', {
      q: titulo || undefined,
      buyer: convocante || undefined,
      procurementMethod: modalidad || undefined,
      status: estado || undefined,
      page: pagina,
      items_per_page: itemsPorPagina,
    });

    const records = Array.isArray(raw?.records)
      ? raw.records
      : Array.isArray(raw?.results)
      ? raw.results
      : Array.isArray(raw?.releases)
      ? raw.releases
      : [];

    const llamados = records.map(resumirLlamado);
    res.json({
      ok: true,
      pagination: raw?.pagination || { page: pagina, items_per_page: itemsPorPagina },
      llamados,
    });
  } catch (err) {
    res.status(502).json({ ok: false, error: err?.message || 'Error consultando DNCP' });
  }
});

app.post('/api/dncp/brief-ia', async (req, res) => {
  try {
    if (!GEMINI_API_KEY) {
      res.status(500).json({ ok: false, error: 'Falta configurar GEMINI_API_KEY.' });
      return;
    }

    const { llamado } = req.body || {};
    const contextoLlamado = JSON.stringify(llamado || {}, null, 2).slice(0, 12000);

    const prompt = [
      'Eres un especialista senior en licitaciones públicas de Paraguay (Ley N.º 7021/2022 y Decreto N.º 2264/2024).',
      'Analiza el siguiente llamado de la DNCP y genera un INFORME EJECUTIVO DE FACTIBILIDAD Y ESTRATEGIA DE LICITACIÓN estructurado en Markdown con estas 5 secciones:',
      '### 1. QUÉ ESTÁN PIDIENDO (Convocante, Objeto, Modalidad, Monto Referencial Total y Desglose de ítems)',
      '### 2. PLAZOS Y FECHAS CLAVE (Publicación, Tope de consultas, Cierre/Apertura y Plazo de entrega)',
      '### 3. REQUISITOS Y CONDICIONES A PREPARAR (Documentación legal/fiscal, Garantías/Finanzas y Requisitos técnicos/personal)',
      '### 4. ALERTAS Y PUNTOS DE CUIDADO (Enmiendas, lotes indivisibles, plazos críticos)',
      '### 5. PERFIL DE EMPRESA QUE ENCAJA Y ESCRITOS A OFRECER (Rubro/tamaño ideal y listado de escritos/servicios clave para preparar la oferta)',
      '',
      'DATOS DEL LLAMADO:',
      contextoLlamado,
    ].join('\n');

    const geminiUrl = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(GEMINI_MODEL)}:generateContent?key=${encodeURIComponent(GEMINI_API_KEY)}`;
    const gResp = await fetch(geminiUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        contents: [{ role: 'user', parts: [{ text: prompt }] }],
        generationConfig: { temperature: 0.2 },
      }),
    });

    if (!gResp.ok) {
      const errTxt = await gResp.text().catch(() => '');
      throw new Error(`Gemini HTTP ${gResp.status}: ${errTxt.slice(0, 220)}`);
    }

    const gJson = await gResp.json();
    const informe =
      gJson?.candidates?.[0]?.content?.parts
        ?.map((p) => p?.text || '')
        .join('')
        .trim() || '';

    res.json({ ok: true, informe });
  } catch (err) {
    res.status(502).json({ ok: false, error: err?.message || 'Error generando informe IA' });
  }
});

app.post('/api/dncp/asistente', async (req, res) => {
  try {
    if (!GEMINI_API_KEY) {
      res.status(500).json({ ok: false, error: 'Falta configurar GEMINI_API_KEY.' });
      return;
    }

    const { modo, llamado, informeBase, historial, mensajeUsuario } = req.body || {};
    const contextoLlamado = JSON.stringify(llamado || {}, null, 2).slice(0, 8000);
    const resumenPrevio = String(informeBase || '').slice(0, 8000);

    const perfilUsuario = [
      'PERFIL REAL DEL CONSULTOR (O.L.G.A. / IHARA OUTSOURCING):',
      '- Especialidad técnica: Desarrollo web y SaaS a medida, automatización con IA, diseño gráfico, marketing digital, gestión documental/notarial y consultoría empresarial en Paraguay.',
      '- Fortaleza clave: Puede desarrollar soluciones digitales ágiles, redacción legal/administrativa asistida por IA con O.L.G.A., armar carpetas de licitación y estructurar consorcios.',
      '- Limitación real actual: No es un integrador de hardware/licencias enterprise masivas ni opera centros físicos 24/7 (SOC) ni cuenta por sí solo con cartas de fabricantes multinacionales de ciberseguridad o balances de contratos > PYG 1.000 millones.',
      '- Estilo de respuesta: Empieza siempre con una explicación SIMPLE, CLARA Y SIN TECNICISMOS INNECESARIOS (nivel 1: entender rápido si conviene y por qué), y recién después ofrece profundizar paso a paso según lo que pregunte el usuario.',
    ].join('\n');

    let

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
    const now = Date.now();
    if (!this.accessToken || now > this.expiresAt - 60000) {
      const resp = await fetch(OAUTH_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ request_token: this.requestToken }),
      });
      if (!resp.ok) {
        throw new Error(`DNCP OAuth falló con HTTP ${resp.status}`);
      }
      const data = await resp.json();
      const tok = data?.access_token || data?.token || '';
      if (!tok) throw new Error('DNCP OAuth no devolvió access_token');
      this.accessToken = tok;
      this.expiresAt = now + 15 * 60 * 1000;
    }
    return this.accessToken;
  }
}

const dncpAuth = new DncpTokenManager();

const ESTADO_ALIASES = {
  publicado: 'En Convocatoria (Abierta)',
  'en plazo': 'En Convocatoria (Abierta)',
  'en plazo de presentacion de ofertas': 'En Convocatoria (Abierta)',
  'en convocatoria': 'En Convocatoria (Abierta)',
  'en convocatoria (abierta)': 'En Convocatoria (Abierta)',
  abierta: 'En Convocatoria (Abierta)',
  'en evaluacion': 'En Evaluacion (Cerrada)',
  'en evaluacion (cerrada)': 'En Evaluacion (Cerrada)',
  adjudicada: 'Adjudicada',
  desierta: 'Desierta',
  precalificado: 'Precalificado',
  anulada: 'Anulada o Cancelada',
  cancelada: 'Anulada o Cancelada',
  'anulada o cancelada': 'Anulada o Cancelada',
};

function normalizarEstado(estado) {
  if (!estado || !String(estado).trim()) return undefined;
  const clean = String(estado).trim();
  return ESTADO_ALIASES[clean.toLowerCase()] ?? clean;
}

async function dncpGet(path, query) {
  const url = new URL(`${DNCP_BASE_URL}${path.startsWith('/') ? path : `/${path}`}`);
  if (query) {
    for (const [k, v] of Object.entries(query)) {
      if (v !== undefined && v !== null && String(v).trim() !== '') {
        url.searchParams.set(k, String(v));
      }
    }
  }
  const headers = { Accept: 'application/json' };
  const token = await dncpAuth.getToken();
  if (token) headers.Authorization = token;

  const resp = await fetch(url.toString(), { method: 'GET', headers });
  if (!resp.ok) {
    const txt = await resp.text().catch(() => '');
    throw new Error(`DNCP HTTP ${resp.status}: ${txt.slice(0, 220)}`);
  }
  return resp.json();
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
    montoReferencial: typeof value?.amount === 'number' ? value.amount : null,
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
    const estadoRaw =
      typeof req.query.estado === 'string' && req.query.estado.trim()
        ? req.query.estado.trim()
        : 'En Convocatoria (Abierta)';
    const pagina = Math.max(1, parseInt(String(req.query.pagina || '1'), 10) || 1);
    const itemsPorPagina = Math.min(
      50,
      Math.max(1, parseInt(String(req.query.itemsPorPagina || '20'), 10) || 20)
    );

    const estadoNormalizado = normalizarEstado(estadoRaw);
    const hasFilter = Boolean(titulo || convocante || modalidad || estadoNormalizado);
    if (!hasFilter) {
      res.status(400).json({ error: 'Indica al menos un filtro (titulo, convocante, modalidad o estado).' });
      return;
    }

    const raw = await dncpGet('/search/processes', {
      'tender.title': titulo || undefined,
      'tender.procuringEntity.name': convocante || undefined,
      'tender.procurementMethodDetails': modalidad || undefined,
      'tender.statusDetails': estadoNormalizado,
      page: pagina,
      items_per_page: itemsPorPagina,
    });

    const records = Array.isArray(raw?.records)
      ? raw.records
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
      res.status(500).json({ ok: false, error: 'Falta configurar GEMINI_API_KEY en el servicio Cloud Run.' });
      return;
    }

    const { ocid, llamado } = req.body || {};
    let detalleOcds = null;
    if (typeof ocid === 'string' && ocid.trim()) {
      try {
        detalleOcds = await dncpGet(`/ocds/record/${encodeURIComponent(ocid.trim())}`);
      } catch (_) {}
    }

    const datosContexto = JSON.stringify(
      {
        llamado: llamado || null,
        ocds: detalleOcds ? resumirLlamado(detalleOcds?.records?.[0] || detalleOcds) : null,
        items:
          detalleOcds?.records?.[0]?.compiledRelease?.tender?.items?.slice(0, 15) ||
          detalleOcds?.compiledRelease?.tender?.items?.slice(0, 15) ||
          [],
        documentos:
          detalleOcds?.records?.[0]?.compiledRelease?.tender?.documents?.slice(0, 10) ||
          detalleOcds?.compiledRelease?.tender?.documents?.slice(0, 10) ||
          [],
      },
      null,
      2
    ).slice(0, 18000);

    const prompt = [
      'Actuá como asesor y consultor senior de licitaciones públicas en Paraguay (Ley N.º 7021/2022 y Decreto N.º 2264/2024).',
      'Analizá los datos de este llamado de la DNCP y redactá un informe ejecutivo claro, directo y práctico para decidir a qué cliente ofrecerle acompañamiento en la redacción de escritos:',
      '1. QUÉ ESTÁN PIDIENDO: bien, obra o servicio, cantidad/alcance y monto referencial.',
      '2. PLAZOS Y FECHAS CLAVE: consultas, entrega/apertura de ofertas, vigencia o entrega (marcá en [CORCHETES] si falta algún dato en el JSON).',
      '3. REQUISITOS Y CONDICIONES A PREPARAR: documentación legal/fiscal/previsional habitual, garantías, especificaciones o visitas técnicas.',
      '4. ALERTAS O PUNTOS DE CUIDADO: plazos ajustados, exigencias técnicas o riesgos habituales.',
      '5. PERFIL DE EMPRESA QUE ENCAJA: detallá al final qué tipo de empresa, rubro, tamaño o capacidad encaja mejor para postularse y qué escritos clave podrías redactarle.',
      'No inventes cifras ni fechas exactas si no figuran en los datos.',
      '',
      'DATOS DEL LLAMADO:',
      datosContexto,
    ].join('\n');

    const geminiUrl = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(GEMINI_MODEL)}:generateContent?key=${encodeURIComponent(GEMINI_API_KEY)}`;
    const gResp = await fetch(geminiUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        contents: [{ role: 'user', parts: [{ text: prompt }] }],
        generationConfig: { temperature: 0.25 },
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

const port = parseInt(process.env.PORT || '8080', 10);
app.listen(port, '0.0.0.0', () => {
  console.log(`olga-dncp-api escuchando en puerto ${port}`);
});

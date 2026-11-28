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

app.post('/api/dncp/asistente', async (req, res) => {
  try {
    if (!GEMINI_API_KEY) {
      res.status(500).json({ ok: false, error: 'Falta configurar GEMINI_API_KEY.' });
      return;
    }

    const { modo, llamado, informeBase, historial, mensajeUsuario } = req.body || {};
    const contextoLlamado = JSON.stringify(llamado || {}, null, 2).slice(0, 8000);
    const resumenPrevio = String(informeBase || '').slice(0, 8000);

    let instruccionModo = '';
    if (modo === 'viabilidad') {
      instruccionModo = [
        'Evalúa con total crudeza y objetividad las POSIBILIDADES REALES de postularse a este llamado en Paraguay (Ley N.º 7021/2022):',
        '1. VEREDICTO DE VIABILIDAD (Alta / Media / Baja para desarrollador independiente vs. integrador establecido).',
        '2. PROS Y VENTAJAS COMPETITIVAS.',
        '3. CONTRAS, BARRERAS DE ENTRADA Y RIESGOS (experiencia previa exigida, cartas de fabricante, capacidad financiera, pólizas de mantenimiento de oferta y fiel cumplimiento, plazos).',
        '4. ESTRATEGIA RECOMENDADA: si conviene ir directo, ir en consorcio, ofrecerse como subcontratista de un ítem específico o venderle la carpeta de licitación a un integrador.',
      ].join('\n');
    } else if (modo === 'propuesta') {
      instruccionModo = [
        'Redacta una PROPUESTA TÉCNICA Y COMERCIAL / BORRADOR DE PRESENTACIÓN profesional lista para adaptar y presentar (o para ofrecer alianza/subcontratación a un oferente principal) para este llamado de la DNCP:',
        '1. CARTA DE PRESENTACIÓN / ENFOQUE ESTRATÉGICO.',
        '2. PROPUESTA TÉCNICA Y METODOLOGÍA DE EJECUCIÓN POR ETAPAS.',
        '3. CRONOGRAMA ESTIMADO Y ENTREGABLES.',
        '4. CHECKLIST DE DOCUMENTACIÓN LEGAL Y ADMINISTRATIVA A ADJUNTAR (marcando con [COMPLETAR] los datos de la empresa oferente).',
      ].join('\n');
    } else {
      instruccionModo = [
        'Actúa como consultor experto en licitaciones públicas de Paraguay (Ley N.º 7021/2022).',
        'Responde la consulta de seguimiento del usuario sobre este llamado, profundizando en el punto pedido con precisión práctica y sin inventar datos que no estén en el pliego.',
      ].join('\n');
    }

    const historialTexto = Array.isArray(historial)
      ? historial
          .slice(-8)
          .map((m) => `${m.rol === 'user' ? 'CONSULTOR' : 'IA'}: ${String(m.texto || '').slice(0, 2500)}`)
          .join('\n\n')
      : '';

    const prompt = [
      instruccionModo,
      '',
      'DATOS DEL LLAMADO:',
      contextoLlamado,
      resumenPrevio ? `\nINFORME EJECUTIVO PREVIO:\n${resumenPrevio}` : '',
      historialTexto ? `\nHISTORIAL DE ANÁLISIS:\n${historialTexto}` : '',
      mensajeUsuario ? `\nPREGUNTA / INSTRUCCIÓN ACTUAL:\n${String(mensajeUsuario)}` : '',
    ]
      .filter(Boolean)
      .join('\n');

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
    const respuesta =
      gJson?.candidates?.[0]?.content?.parts
        ?.map((p) => p?.text || '')
        .join('')
        .trim() || '';

    res.json({ ok: true, respuesta });
  } catch (err) {
    res.status(502).json({ ok: false, error: err?.message || 'Error en asistente DNCP' });
  }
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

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
  if (!estado || !String(estado).trim()) return '';
  const clean = String(estado).trim();
  return ESTADO_ALIASES[clean.toLowerCase()] || clean;
}

async function dncpGet(endpointPath, params = {}) {
  const ruta = endpointPath.startsWith('/') ? endpointPath : `/${endpointPath}`;
  const url = new URL(`${DNCP_BASE_URL}${ruta}`);
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && String(v).trim() !== '') {
      url.searchParams.set(k, String(v));
    }
  }

  const headers = { Accept: 'application/json' };
  const token = await tokenManager.getToken().catch(() => null);
  if (token) {
    headers.Authorization = token.startsWith('Bearer ') ? token : token;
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
    const pagina = Math.max(1, parseInt(String(req.query.pagina || req.query.page || '1'), 10) || 1);
    const itemsPorPagina = Math.min(
      50,
      Math.max(1, parseInt(String(req.query.itemsPorPagina || req.query.limit || '20'), 10) || 20)
    );

    const estadoNormalizado = estadoRaw ? normalizarEstado(estadoRaw) : '';
    const esNumerico = /^\d+$/.test(titulo);

    const consultarDncp = async (extraParams) => {
      try {
        return await dncpGet('/search/processes', {
          ...extraParams,
          'tender.procuringEntity.name': convocante || undefined,
          'tender.procurementMethodDetails': modalidad || undefined,
          'tender.statusDetails': estadoNormalizado || undefined,
          page: pagina,
          items_per_page: itemsPorPagina,
        });
      } catch (err) {
        const msg = String(err?.message || '').toLowerCase();
        if (msg.includes('404') || msg.includes('no encontrado') || msg.includes('not found')) {
          return null;
        }
        throw err;
      }
    };

    let raw = null;
    if (esNumerico) {
      raw = await consultarDncp({ 'tender.id': titulo });
      const tieneAlgo =
        (Array.isArray(raw?.records) && raw.records.length > 0) ||
        (Array.isArray(raw?.releases) && raw.releases.length > 0) ||
        (Array.isArray(raw?.results) && raw.results.length > 0);
      if (!tieneAlgo) {
        raw = await consultarDncp({ 'tender.title': titulo });
      }
    } else {
      raw = await consultarDncp({ 'tender.title': titulo || undefined });
    }

    const records = Array.isArray(raw?.records)
      ? raw.records
      : Array.isArray(raw?.releases)
      ? raw.releases
      : Array.isArray(raw?.results)
      ? raw.results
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

    const { ocid, llamado } = req.body || {};
    let detalleOcds = null;
    if (typeof ocid === 'string' && ocid.trim()) {
      try {
        detalleOcds = await dncpGet(`/ocds/record/${encodeURIComponent(ocid.trim())}`);
      } catch (_) {
        // Si no responde el record completo, usamos solo los datos del llamado recibidos
      }
    }

    const contextoLlamado = JSON.stringify(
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

    let instruccionModo = '';
    if (modo === 'viabilidad') {
      instruccionModo = [
        'Evalúa con total crudeza y en palabras simples las POSIBILIDADES REALES frente a este llamado en Paraguay (Ley N.º 7021/2022):',
        '1. EN PALABRAS SIMPLES: ¿Puedo postularme solo o no? (Respuesta directa en 3 líneas).',
        '2. PROS Y VENTAJAS COMPETITIVAS de mi perfil para este llamado.',
        '3. CONTRAS Y BARRERAS REALES (experiencia previa, cartas de fabricante, capacidad financiera, pólizas/garantías, equipo certificado).',
        '4. QUÉ TIPO DE LLAMADOS SÍ ENCAJAN CON MI PERFIL ACTUAL: indica modalidades (ej. Contratación Directa, Menor Cuantía, Subasta a la Baja Electrónica en servicios simples), rangos de monto realistas (hasta ~PYG 150M–300M para ir directo o en alianza) y rubros (desarrollo web/software a medida, digitalización, diseño, marketing, consultoría documental/procesos).',
      ].join('\n');
    } else if (modo === 'lectura_pliego') {
      instruccionModo = [
        'Explica CÓMO LEER ESTE PLIEGO SIN PERDERSE ENTRE LO LEGAL Y LO TÉCNICO:',
        '1. SEMÁFORO LEGAL / ADMINISTRATIVO (lo que te descalifica por papeles): RUC, Cumplimiento Tributario, IPS, Certificado de no quiebra, Declaraciones Juradas Ley 7021/22, pólizas y si exige consorcio.',
        '2. SEMÁFORO TÉCNICO (lo que te descalifica por capacidad): qué hay que entregar exactamente, plazos, cartas de fabricante, certificaciones del personal y experiencia mínima.',
        '3. DÓNDE MIRAR PRIMERO: guía práctica de 4 pasos para revisar cualquier pliego de la DNCP en 10 minutos antes de gastar tiempo.',
      ].join('\n');
    } else if (modo === 'propuesta') {
      instruccionModo = [
        'Estructura una PROPUESTA Y SERVICIO DE APOYO listo para usar en este llamado:',
        '1. SI VOY COMO APOYO / CONSULTOR PARA UNA EMPRESA QUE SÍ LICITA: qué servicio concreto ofrecerle (armado de carpeta administrativa, matriz de cumplimiento técnico, acuerdo de consorcio, notas de aclaración), cómo cobrar (honorario fijo + bono de éxito) y guion breve de contacto.',
        '2. BORRADOR DE CARTA DE PRESENTACIÓN Y ENFOQUE TÉCNICO por etapas (marcando con [COMPLETAR] los datos de la empresa oferente).',
        '3. CHECKLIST DE DOCUMENTOS A REUNIR antes del cierre.',
      ].join('\n');
    } else {
      instruccionModo = [
        'Actúa como mentor y consultor senior en licitaciones públicas de Paraguay (Ley N.º 7021/2022 y Decreto N.º 2264/2024).',
        'Responde la consulta de seguimiento del usuario de forma clara, didáctica y progresiva: primero la idea central en palabras simples y luego el detalle técnico/legal necesario.',
        'Si pregunta qué llamados encajan con su perfil, detalla modalidad, rango de monto y rubro exacto para buscar en la DNCP.',
        'Si pregunta cómo leer un pliego, separa claramente la parte legal/formal de la parte técnica/operativa.',
        'Si pregunta cómo armar una propuesta o servicio de apoyo para empresas que licitan, entrega estructura accionable y modelo de servicio.',
      ].join('\n');
    }

 const historialTexto = Array.isArray(historial)
  ? historial
      .slice(-10)
      .map((m) => {
        const quien = (m.role || m.rol) === 'user' ? 'USUARIO' : 'IA';
        const txt = String(m.content || m.contenido || m.texto || '').slice(0, 2500);
        return `${quien}: ${txt}`;
      })
      .join('\n\n')
  : '';

    const prompt = [
      perfilUsuario,
      '',
      instruccionModo,
      '',
      'DATOS DEL LLAMADO ACTUAL:',
      contextoLlamado,
      resumenPrevio ? `\nINFORME EJECUTIVO PREVIO:\n${resumenPrevio}` : '',
      historialTexto ? `\nCONVERSACIÓN PREVIA:\n${historialTexto}` : '',
      mensajeUsuario ? `\nPREGUNTA ACTUAL DEL USUARIO:\n${String(mensajeUsuario)}` : '',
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

const proveedorCache = new Map();
const PROVEEDOR_CACHE_TTL_MS = 12 * 60 * 60 * 1000;

app.get('/api/dncp/proveedor', async (req, res) => {
  try {
    const ruc = typeof req.query.ruc === 'string' ? req.query.ruc.trim() : '';
    if (!ruc) {
      res.status(400).json({ ok: false, error: 'Falta el parámetro ?ruc=' });
      return;
    }

    const cached = proveedorCache.get(ruc);
    if (cached && Date.now() < cached.expiresAt) {
      res.json({ ...cached.data, desdeCache: true });
      return;
    }

    const [resProv, resSanc] = await Promise.allSettled([
      dncpGet('/proveedores', { ruc }),
      dncpGet('/sanciones', { ruc }),
    ]);

    const rawProv = resProv.status === 'fulfilled' ? resProv.value : null;
    const listaProv = Array.isArray(rawProv)
      ? rawProv
      : Array.isArray(rawProv?.results)
      ? rawProv.results
      : Array.isArray(rawProv?.proveedores)
      ? rawProv.proveedores
      : Array.isArray(rawProv?.list)
      ? rawProv.list
      : [];

    const proveedorRupe = listaProv.find((p) =>
      String(p?.ruc || p?.identificador || '').includes(ruc.split('-')[0])
    ) || listaProv[0] || null;

    const rawSanc = resSanc.status === 'fulfilled' ? resSanc.value : null;
    const listaSanc = Array.isArray(rawSanc)
      ? rawSanc
      : Array.isArray(rawSanc?.results)
      ? rawSanc.results
      : Array.isArray(rawSanc?.sanciones)
      ? rawSanc.sanciones
      : Array.isArray(rawSanc?.list)
      ? rawSanc.list
      : [];

    const sancionActiva = listaSanc.find((s) => {
      const est = String(s?.estado || s?.status || '').toLowerCase();
      return est.includes('vigente') || est.includes('activo') || est.includes('inhabilit');
    });

    let data;
    if (sancionActiva) {
      data = {
        ok: true,
        ruc,
        inscriptoRupe: Boolean(proveedorRupe),
        habilitado: false,
        estado: 'INHABILITADO / SANCIONADO',
        motivo:
          sancionActiva.motivo ||
          sancionActiva.descripcion ||
          sancionActiva.causa ||
          'Registra sanción vigente en la DNCP.',
        resolucion: sancionActiva.resolucion || sancionActiva.numero_resolucion || null,
        vigencia: sancionActiva.fecha_fin || sancionActiva.vigencia || null,
        desdeCache: false,
      };
    } else if (proveedorRupe) {
      data = {
        ok: true,
        ruc,
        inscriptoRupe: true,
        habilitado: true,
        estado: 'INSCRIPTO Y HABILITADO (RUPE)',
        motivo: `Proveedor registrado en DNCP (${proveedorRupe.razon_social || proveedorRupe.nombre || 'Activo'}) sin sanciones vigentes.`,
        resolucion: null,
        vigencia: null,
        desdeCache: false,
      };
    } else {
      data = {
        ok: true,
        ruc,
        inscriptoRupe: false,
        habilitado: true,
        estado: 'NO INSCRIPTO EN RUPE (SIN SANCIONES)',
        motivo: 'No figura en el padrón de proveedores RUPE, pero no registra sanciones ni impedimentos en DNCP.',
        resolucion: null,
        vigencia: null,
        desdeCache: false,
      };
    }

    proveedorCache.set(ruc, { data, expiresAt: Date.now() + PROVEEDOR_CACHE_TTL_MS });
    res.json(data);
  } catch (err) {
    res.status(502).json({ ok: false, error: err?.message || 'Error consultando proveedor en DNCP' });
  }
});

const port = parseInt(process.env.PORT || '8080', 10);
app.listen(port, '0.0.0.0', () => {
  console.log(`olga-dncp-api escuchando en puerto ${port}`);
});

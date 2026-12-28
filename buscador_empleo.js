#!/usr/bin/env node
/**
 * Buscador de ofertas de empleo en Donostia y alrededores -> Telegram
 *
 * Avisa de ofertas NUEVAS de:
 *   1) jardinería, horticultura, viveros, agricultura y forestal
 *   2) puestos que no piden experiencia ni título
 *
 * Fuentes: Lanbide (datos abiertos, CC BY 4.0), Eurofirms, Iman, Bicolan, Randstad y Adecco.
 *
 * Uso:
 *   node buscador_empleo.js            # busca, avisa y guarda el historial
 *   node buscador_empleo.js --prueba   # solo muestra por pantalla
 */

const fs = require("fs");
const path = require("path");
const cheerio = require("cheerio");

// ======================= CONFIGURACIÓN =======================

const MUNICIPIOS = [
  "donostia", "san sebastian", "pasaia", "pasajes", "errenteria", "renteria",
  "lezo", "oiartzun", "irun", "hondarribia", "astigarraga", "hernani",
  "urnieta", "andoain", "lasarte", "usurbil", "orio", "aia", "zarautz",
  "aduna", "zizurkil", "villabona", "tolosa",
];

// Coinciden como COMIENZO de palabra ("jardin" cubre jardinero, jardinería...)
const PALABRAS_VERDES = [
  "jardin", "lorazain", "lorezain", "hortic", "hortelan", "huerta", "vivero",
  "viverista", "mintegi", "invernadero", "agricol", "agricult", "nekazari",
  "forestal", "basogintza", "poda", "desbroc", "paisaj", "floricult",
];

// Puestos que normalmente no exigen formación previa
const PUESTOS_BASICOS = [
  "peon", "mozo", "moza", "operario", "operaria", "manipulador", "reponedor",
  "almacenero", "almacenera", "limpiador", "limpieza", "ayudante", "friegaplatos", "repartidor",
  "envasador", "empaquetador", "recogedor", "barrendero",
];

const INCLUIR_DISCAPACIDAD = false; // ofertas reservadas a personas con discapacidad
const MAX_PAGINAS_EUROFIRMS = 6;
const MAX_PAGINAS_IMAN = 30; // Iman no permite filtrar por URL conocida: listado estatal
const MAX_PAGINAS_ADECCO = 60; // 10 ofertas por página, las más recientes de España
const PAUSA_MS = 1000; // pausa entre peticiones, para no saturar las webs

const ARCHIVO_HISTORIAL = path.join(__dirname, "vistos_empleo.json");

const HEADERS = {
  "User-Agent": "buscador-empleo-personal/1.0 (+https://github.com/aitorjs/carSearch)",
  "Accept-Language": "es-ES,es;q=0.9,eu;q=0.8",
};

const { TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID } = process.env;
const PRUEBA = process.argv.includes("--prueba");

// ========================= UTILIDADES =========================

const normalizar = (t) =>
  String(t || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[-_/]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();

const limpiar = (t) => String(t || "").replace(/\s+/g, " ").trim();
const esperar = (ms) => new Promise((r) => setTimeout(r, ms));

const RE_ZONA = new RegExp(`\\b(${MUNICIPIOS.join("|")})\\b`);
const RE_VERDE = new RegExp(`\\b(${PALABRAS_VERDES.join("|")})`);
const RE_BASICO = new RegExp(`\\b(${PUESTOS_BASICOS.join("|")})(a|s|as|es)?\\b`);

const enZona = (t) => RE_ZONA.test(normalizar(t));

const RE_SIN_REQUISITOS =
  /sin experiencia|no (se )?(requiere|necesita|precisa|exige|pide)n? (de )?experiencia|no (es|sera) (necesari[ao]|imprescindible) (la |tener )?experiencia|experiencia no (es )?(necesaria|imprescindible|requerida)|sin titulacion|no se (requiere|exige) titulacion|esperientziarik gabe|esperientzia gabe/g;

const RE_PIDE_REQUISITOS =
  /experiencia (previa|minima|demostrable|acreditable|de al menos)|experiencia[^.;]{0,60}(imprescindible|necesaria|requerida|obligatoria)|(imprescindible|necesari[ao]|se requiere|se exige|buscamos)[^.;]{0,50}experiencia|(\d+|un|uno|dos|tres) (anos?|meses) de experiencia|con experiencia|(titulo|titulacion|grado|fp|ciclo formativo|certificado de profesionalidad|carne|carnet)[^.;]{0,60}(imprescindible|necesari[ao]|obligatori[ao]|requerid[ao])|imprescindible[^.;]{0,60}(titulo|titulacion|fp|carne|carnet)/;

function analizarRequisitos(texto) {
  let t = normalizar(texto);
  const sinRequisitos = RE_SIN_REQUISITOS.test(t);
  RE_SIN_REQUISITOS.lastIndex = 0;
  // Quitamos las negaciones y los "se valorará" para que no cuenten como exigencia
  t = t
    .replace(RE_SIN_REQUISITOS, " ")
    .replace(/(se )?valora(ra|ble)?[^.;]{0,80}experiencia[^.;]*/g, " ")
    .replace(/experiencia[^.;]{0,60}(se valorara|sera valorad[ao]|valorable|valorad[ao]|un plus|no imprescindible)/g, " ");
  const m = t.match(RE_PIDE_REQUISITOS);
  // Con algo de contexto, para poder comprobar en --prueba si el descarte es correcto
  const frase = m && t.slice(Math.max(0, m.index - 60), m.index + m[0].length + 60);
  return { sinRequisitos, pideRequisitos: Boolean(frase), frase };
}

/** Devuelve la etiqueta del aviso, o null si la oferta no interesa. */
function clasificar({ titulo, texto }) {
  const todo = `${titulo} ${texto}`;
  if (!INCLUIR_DISCAPACIDAD && /discapacidad|desgaitasun/.test(normalizar(titulo))) return null;

  const req = analizarRequisitos(todo);
  // En el título basta cualquier palabra verde; en la descripción, solo oficios claros
  const verde =
    RE_VERDE.test(normalizar(titulo)) ||
    /\b(jardiner|viverista|hortic|lorazain|lorezain)/.test(normalizar(texto));

  if (verde) {
    return req.pideRequisitos ? "🌱 JARDÍN/HUERTA (pide requisitos)" : "🌱 JARDÍN/HUERTA";
  }
  if (req.sinRequisitos && !req.pideRequisitos) return "✅ SIN EXPERIENCIA";
  if (!req.pideRequisitos && RE_BASICO.test(normalizar(titulo))) {
    return "🔎 PUESTO BÁSICO (revisa requisitos)";
  }
  return null;
}

// ========================== DESCARGA ==========================

async function descargar(url) {
  await esperar(PAUSA_MS);
  const r = await fetch(url, { headers: HEADERS, signal: AbortSignal.timeout(60000) });
  if (!r.ok) throw new Error(`HTTP ${r.status} en ${url}`);
  const bytes = await r.arrayBuffer();
  const utf8 = new TextDecoder("utf-8").decode(bytes);
  return utf8.includes("\uFFFD") ? new TextDecoder("latin1").decode(bytes) : utf8;
}

/** Texto de la ficha: primero los datos estructurados (JSON-LD), si no, la página. */
function textoDeFicha(html) {
  const $ = cheerio.load(html);
  let descripcion = "";
  $('script[type="application/ld+json"]').each((_, el) => {
    try {
      const datos = JSON.parse($(el).text());
      for (const d of [].concat(datos["@graph"] || datos)) {
        if (d["@type"] === "JobPosting") {
          descripcion = [d.description, d.qualifications, d.experienceRequirements]
            .filter((x) => typeof x === "string")
            .join(". ");
        }
      }
    } catch {
      /* JSON-LD mal formado: usamos el texto de la página */
    }
  });
  // Quitamos menús y enlaces a "otras ofertas", que darían falsos positivos
  $("script, style, nav, header, footer, aside, a").remove();
  if (!descripcion) descripcion = ($("main").length ? $("main") : $("body")).html() || "";
  return limpiar(cheerio.load(descripcion.replace(/</g, " <")).text());
}

/**
 * Saca las ofertas de un listado HTML: cada enlace que cumpla el patrón, con el
 * texto de su "tarjeta" (el mayor contenedor que solo tiene ese enlace de oferta).
 */
function extraerTarjetas(html, patron, base) {
  const $ = cheerio.load(html);
  const absoluta = (href) => new URL(href, base).href.split(/[?#]/)[0];
  const esOferta = (_, a) => patron.test(absoluta($(a).attr("href")));
  const tarjetas = new Map();

  $("a[href]").filter(esOferta).each((_, a) => {
    const url = absoluta($(a).attr("href"));
    let nodo = $(a);
    while (nodo.parent().length && !nodo.parent().is("body, html")) {
      const urls = new Set(
        nodo.parent().find("a[href]").filter(esOferta).map((_, x) => absoluta($(x).attr("href"))).get()
      );
      if (urls.size > 1) break;
      nodo = nodo.parent();
    }
    // Separamos los bloques para que no se peguen las palabras
    const texto = limpiar(cheerio.load((nodo.html() || "").replace(/</g, " <")).text());
    const enlace = limpiar($(a).text());
    const cabecera = limpiar(nodo.find("h1,h2,h3,h4").first().text());
    const titulo = cabecera || enlace || texto.slice(0, 100);
    if (!tarjetas.has(url)) tarjetas.set(url, { url, titulo, texto });
  });

  return [...tarjetas.values()];
}

// =========================== FUENTES ===========================
// Cada fuente devuelve { leidas, ofertas }: cuántas ofertas ha podido leer
// (para detectar cambios en la web) y cuáles son de nuestra zona.

function parsearLanbide(crudo) {
  const json = crudo
    .replace(/[\u0000-\u001f]+/g, " ")
    .replace(/^[^[{]*/, "")
    .replace(/[^\]}]*$/, "");
  const registros = [];
  (function recorrer(nodo) {
    if (!nodo || typeof nodo !== "object") return;
    if (nodo.desEmpleo !== undefined) registros.push(nodo);
    else Object.values(nodo).forEach(recorrer);
  })(JSON.parse(json));

  const ofertas = registros
    .filter((o) => enZona(o.municipio) && /gui?puzcoa|gipuzkoa/.test(normalizar(o.provincia)))
    .filter((o) => INCLUIR_DISCAPACIDAD || o.disc !== "S")
    .map((o) => ({
      url: o.url,
      titulo: limpiar(o.desEmpleo),
      lugar: limpiar(o.municipio),
      texto: limpiar(o.desPuesto),
      completa: true,
    }))
    .filter((o) => o.url);

  return { leidas: registros.length, ofertas };
}

async function lanbide() {
  return parsearLanbide(await descargar("https://apps.lanbide.euskadi.net/apps/OF_OFERTAS_ODE_JSON"));
}

async function paginar(urlPagina, patron, maximo) {
  const todas = new Map();
  for (let pagina = 1; pagina <= maximo; pagina++) {
    const url = urlPagina(pagina);
    let tarjetas;
    try {
      tarjetas = extraerTarjetas(await descargar(url), patron, url);
    } catch (error) {
      if (pagina === 1) throw error;
      console.warn(`[aviso] ${error.message}`);
      break;
    }
    const antes = todas.size;
    for (const t of tarjetas) todas.set(t.url, t);
    if (todas.size === antes) break;
  }
  return [...todas.values()];
}

async function eurofirms() {
  const patron = /jobs\.eurofirms\.com\/es\/es\/[^/]+\/[^/]+-\d+-\d+$/;
  const todas = await paginar(
    (p) => `https://jobs.eurofirms.com/es/es/trabajo/guipuzcoa${p > 1 ? `?page=${p}` : ""}`,
    patron,
    MAX_PAGINAS_EUROFIRMS
  );
  // El municipio va en la propia URL de la oferta
  const ofertas = todas
    .map((o) => ({ ...o, lugar: new URL(o.url).pathname.split("/")[3] }))
    .filter((o) => enZona(o.lugar));
  return { leidas: todas.length, ofertas };
}

async function iman() {
  const todas = await paginar(
    (p) => `https://empleo.imancorp.es/jobs?page=${p}`,
    /empleo\.imancorp\.es\/jobs\/[^/]+$/,
    MAX_PAGINAS_IMAN
  );
  const ofertas = todas.filter((o) => enZona(o.texto));
  if (PRUEBA) {
    const gipuzkoa = todas.filter((o) => /gipuzkoa|guipuzcoa/.test(normalizar(o.texto)));
    console.log(`  Iman: ${gipuzkoa.length} tarjetas mencionan Gipuzkoa. Ejemplos de tarjeta:`);
    for (const o of [...gipuzkoa, ...todas].slice(0, 3)) console.log(`    > ${o.texto.slice(0, 250)}`);
  }
  return { leidas: todas.length, ofertas };
}

async function bicolan() {
  const todas = await paginar(
    () => "https://empleo.bicolan.com/es",
    /empleo\.bicolan\.com\/es\/bicolan\/positions\/[0-9a-f-]{36}$/,
    1
  );
  // La tarjeta llega todo seguido: el título es lo anterior a la modalidad
  const ofertas = todas
    .filter((o) => enZona(o.texto))
    .map((o) => ({ ...o, titulo: o.titulo.split(/(?:Presencial|Híbrido|En remoto|Remoto)\s*·/)[0].trim() }));
  return { leidas: todas.length, ofertas };
}

// API que usa el buscador de adecco.com. No sabemos filtrar por provincia, así que
// se revisan las ofertas más recientes de toda España.
async function pedirAdecco(range) {
  await esperar(PAUSA_MS);
  const webs = INCLUIR_DISCAPACIDAD ? "adecco.es OR fundacionadecco.es" : "adecco.es";
  const r = await fetch("https://www.adecco.com/api/data/jobs/summarized", {
    method: "POST",
    headers: { ...HEADERS, "Content-Type": "text/plain;charset=UTF-8" },
    signal: AbortSignal.timeout(60000),
    body: JSON.stringify({
      queryString: `&sort=PostedDate desc&fq=WebSiteName:(${webs})`,
      filtersToDisplay: "",
      range,
      siteName: "adecco",
      brand: "adecco",
      countryCode: "ES",
      languageCode: "es-ES",
    }),
  });
  if (!r.ok) throw new Error(`HTTP ${r.status} en la API de Adecco`);
  return (await r.json()).jobs || [];
}

function ofertaAdecco(j) {
  const exp = j.expDurationTitle || "";
  const n = normalizar(exp);
  let texto = "";
  if (/sin experiencia|no requerid|no se requiere/.test(n)) texto = "Sin experiencia.";
  else if (/\d.*(ano|mes)/.test(n) && !/menos de/.test(n)) texto = `Experiencia mínima: ${exp}.`;
  return {
    url: `https://www.adecco.com/es-es/ofertas-trabajo/jobId/${j.jobId}`,
    titulo: limpiar(j.jobTitle),
    lugar: limpiar(j.cityName || j.jobLocation),
    texto: `${texto} ${limpiar(j.description)}`.trim(),
    completa: true,
    experiencia: exp,
  };
}

async function adecco() {
  const primera = await pedirAdecco(0);
  // Averiguamos si "range" cuenta ofertas o páginas
  const segunda = await pedirAdecco(1);
  const ids = new Set(primera.map((j) => j.jobId));
  const paso = segunda.filter((j) => ids.has(j.jobId)).length > primera.length / 2 ? 10 : 1;

  const todas = new Map(primera.map((j) => [j.jobId, j]));
  for (let i = 1; i < MAX_PAGINAS_ADECCO; i++) {
    const antes = todas.size;
    try {
      for (const j of await pedirAdecco(i * paso)) todas.set(j.jobId, j);
    } catch (error) {
      console.warn(`[aviso] ${error.message}`);
      break;
    }
    if (todas.size === antes) break;
  }

  const ofertas = [...todas.values()].map(ofertaAdecco).filter((o) => enZona(o.lugar));
  if (PRUEBA) {
    console.log(`  Adecco, experiencia en la zona: ${[...new Set(ofertas.map((o) => o.experiencia))].join(" / ")}`);
    if (ofertas[0]) console.log(`  Adecco, abre este enlace para comprobarlo: ${ofertas[0].url}`);
  }
  return { leidas: todas.size, ofertas };
}

// Su robots.txt permite la página de provincia; no usar las URL con q-, os-, s-, ct- o jp-
async function randstad() {
  const url = "https://www.randstad.es/candidatos/ofertas-empleo/p-guipuzcoa/";
  const html = await descargar(url);
  const todas = extraerTarjetas(html, /randstad\.es\/candidatos\/ofertas-empleo\/oferta\/[^/]+$|randstad\.es\/candidatos\/ofertas-empleo\/oferta\/[^/]+\/$/, url);
  const ofertas = todas.filter((o) => enZona(`${o.titulo} ${o.texto}`));
  if (PRUEBA) {
    console.log(`  Randstad, ejemplos de tarjeta:`);
    for (const o of todas.slice(0, 3)) console.log(`    > ${o.texto.slice(0, 250)}`);
    const $ = cheerio.load(html);
    const paginas = new Set($('a[href*="p-guipuzcoa/pg-"], a[rel="next"]').map((_, a) => $(a).attr("href")).get());
    console.log(`  Randstad, enlaces de paginación: ${[...paginas].join(" ") || "ninguno encontrado"}`);
  }
  return { leidas: todas.length, ofertas };
}

const FUENTES = { Lanbide: lanbide, Eurofirms: eurofirms, Iman: iman, Bicolan: bicolan, Randstad: randstad, Adecco: adecco };

// ===================== HISTORIAL Y TELEGRAM =====================

function cargarHistorial() {
  try {
    const h = JSON.parse(fs.readFileSync(ARCHIVO_HISTORIAL, "utf-8"));
    return { vistos: new Set(h.vistos), avisos: h.avisos || {} };
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    return { vistos: new Set(), avisos: {} };
  }
}

function guardarHistorial({ vistos, avisos }) {
  fs.writeFileSync(
    ARCHIVO_HISTORIAL,
    JSON.stringify({ vistos: [...vistos].sort(), avisos }, null, 2)
  );
}

async function enviarTelegram(mensaje) {
  if (!TELEGRAM_BOT_TOKEN || !TELEGRAM_CHAT_ID) {
    throw new Error("faltan TELEGRAM_BOT_TOKEN o TELEGRAM_CHAT_ID");
  }
  const r = await fetch(`https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendMessage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ chat_id: TELEGRAM_CHAT_ID, text: mensaje, disable_web_page_preview: true }),
  });
  if (!r.ok) throw new Error(`Telegram respondió ${r.status}: ${await r.text()}`);
  await esperar(1500);
}

// ============================ PRINCIPAL ============================

async function main() {
  const historial = cargarHistorial();
  const nuevas = [];
  const averias = [];

  for (const [nombre, fuente] of Object.entries(FUENTES)) {
    try {
      const { leidas, ofertas } = await fuente();
      console.log(`${nombre}: ${leidas} leídas, ${ofertas.length} en la zona`);
      if (leidas === 0) averias.push(nombre);

      for (const oferta of ofertas) {
        if (historial.vistos.has(oferta.url)) continue;
        let { texto } = oferta;
        if (!oferta.completa) {
          try {
            texto = textoDeFicha(await descargar(oferta.url));
          } catch (error) {
            console.warn(`[aviso] ${error.message}`);
            continue; // se reintenta en la siguiente ejecución
          }
        }
        const etiqueta = clasificar({ titulo: oferta.titulo, texto });
        if (etiqueta) nuevas.push({ ...oferta, etiqueta, fuente: nombre });
        else {
          historial.vistos.add(oferta.url);
          if (PRUEBA) {
            const { frase } = analizarRequisitos(`${oferta.titulo} ${texto}`);
            const motivo = frase ? `pide: "${frase}"` : "no es jardín/huerta ni puesto básico";
            console.log(`  descartada (${motivo}) ${oferta.titulo.slice(0, 80)}`);
          }
        }
      }
    } catch (error) {
      const causa = error.cause ? ` (${error.cause.code || error.cause.message})` : "";
      console.error(`[error] ${nombre}: ${error.message}${causa}`);
      averias.push(nombre);
    }
  }

  // Primero las de jardín/huerta, luego las que dicen "sin experiencia"
  const orden = ["🌱", "✅", "🔎"];
  const peso = (o) => orden.findIndex((i) => o.etiqueta.startsWith(i));
  nuevas.sort((a, b) => peso(a) - peso(b));

  console.log(`${nuevas.length} oferta(s) nueva(s)`);

  if (PRUEBA) {
    for (const o of nuevas) console.log(`${o.etiqueta} | ${o.titulo} | ${o.lugar || ""} | ${o.url}`);
    return;
  }

  // Cada oferta se marca como vista SOLO si su mensaje ha llegado a Telegram
  for (const o of nuevas) {
    const lugar = o.lugar ? ` · ${o.lugar}` : "";
    await enviarTelegram(`${o.etiqueta}\n${o.titulo.slice(0, 200)}\n${o.fuente}${lugar}\n${o.url}`);
    historial.vistos.add(o.url);
    guardarHistorial(historial);
  }

  // Si una fuente falla, avisa (como mucho una vez al día) para mirarla a mano
  const hoy = new Date().toISOString().slice(0, 10);
  for (const nombre of averias) {
    if (historial.avisos[nombre] === hoy) continue;
    await enviarTelegram(`⚠️ El buscador de empleo no ha podido leer ${nombre}. Revísala a mano.`);
    historial.avisos[nombre] = hoy;
  }

  guardarHistorial(historial);
}

if (require.main === module) {
  main().catch((error) => {
    console.error(`[error] ${error.message}`);
    process.exit(1);
  });
}

module.exports = {
  clasificar, analizarRequisitos, enZona, extraerTarjetas, textoDeFicha, parsearLanbide, main,
};
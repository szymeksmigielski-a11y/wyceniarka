// Parser odpowiedzi WFS 2.0.0 (GML 3.2) z usługi RCN -> zwykłe obiekty JS.
//
// Wynik dla obiektu: { layer, gid, teryt, props, wkt }
//   - props: wszystkie atrybuty (nazwy jak w WFS, bez prefiksu ms:), wartości jako tekst albo null,
//   - wkt:   geometria w EPSG:2180 jako WKT z osiami x = easting, y = northing (albo null).
//
// Serwer zwraca współrzędne w kolejności N E (northing, easting), więc każdą parę zamieniamy.
import { XMLParser } from 'fast-xml-parser';

// Elementy, które mogą wystąpić wielokrotnie – zawsze jako tablice.
const ARRAY_TAGS = new Set([
  'member',
  'featureMember',
  'surfaceMember',
  'polygonMember',
  'pointMember',
  'interior',
  'pos',
  'PolygonPatch',
  'Exception',
  'ExceptionText',
]);

const parser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '@_',
  removeNSPrefix: true,
  parseTagValue: false, // wszystko jako tekst – interpretacja dopiero w kroku build
  parseAttributeValue: false,
  trimValues: true,
  // encje dekodujemy sami (decodeEntities) – parser domyślnie nie obsługuje odwołań
  // numerycznych typu &#39;, a limity rozwijania encji nie mają tu sensu
  processEntities: false,
  isArray: (name) => ARRAY_TAGS.has(name),
});

const NAMED_ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

/** Dekoduje encje XML: nazwane (&amp; …) i numeryczne (&#39; &#x27;). */
export function decodeEntities(s) {
  if (typeof s !== 'string' || !s.includes('&')) return s;
  return s.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|[a-zA-Z]+);/g, (m, ent) => {
    if (ent[0] === '#') {
      const hex = ent[1] === 'x' || ent[1] === 'X';
      const code = hex ? parseInt(ent.slice(2), 16) : parseInt(ent.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : m;
    }
    return NAMED_ENTITIES[ent] ?? m;
  });
}

// Elementy obiektu, które nie są atrybutami opisowymi.
const NON_PROP_KEYS = new Set(['boundedBy', 'GEOMETRIA']);

export class WfsExceptionError extends Error {
  constructor(message, { code = null, status = null } = {}) {
    super(message);
    this.name = 'WfsExceptionError';
    this.code = code;
    this.status = status;
  }
}

/** Parsuje XML; rzuca WfsExceptionError, gdy serwer zwrócił ows:ExceptionReport. */
export function parseXml(xml) {
  const doc = parser.parse(xml);
  if (doc.ExceptionReport) throw exceptionFromReport(doc.ExceptionReport);
  return doc;
}

function exceptionFromReport(report, status = null) {
  const exceptions = asArray(report.Exception);
  const first = exceptions[0] || {};
  const code = first['@_exceptionCode'] || null;
  const texts = exceptions
    .flatMap((e) => asArray(e.ExceptionText).map((t) => decodeEntities(textOf(t)).trim()))
    .filter(Boolean);
  const msg = texts.join(' | ') || 'nieznany błąd';
  return new WfsExceptionError(`WFS zwrócił wyjątek${code ? ` (${code})` : ''}: ${msg}`, { code, status });
}

/** Jeśli tekst jest raportem wyjątku OWS – zwraca WfsExceptionError, w przeciwnym razie null. */
export function exceptionFromXml(xml, status = null) {
  if (!/ExceptionReport/.test(xml.slice(0, 2000))) return null;
  try {
    const doc = parser.parse(xml);
    return doc.ExceptionReport ? exceptionFromReport(doc.ExceptionReport, status) : null;
  } catch {
    return null;
  }
}

/** Odpowiedź na RESULTTYPE=hits -> liczba pasujących obiektów (numberMatched). */
export function parseHits(xml) {
  const fc = parseXml(xml).FeatureCollection;
  if (!fc) throw new Error('Odpowiedź WFS nie zawiera wfs:FeatureCollection');
  const n = Number(fc['@_numberMatched']);
  if (!Number.isFinite(n)) {
    throw new Error(`Brak liczby obiektów (numberMatched="${fc['@_numberMatched']}") w odpowiedzi hits`);
  }
  return n;
}

/**
 * Pełna odpowiedź GetFeature -> { numberMatched, numberReturned, features }.
 * numberMatched bywa 'unknown' (wtedy null).
 */
export function parseFeatureCollection(xml) {
  const fc = parseXml(xml).FeatureCollection;
  if (!fc) throw new Error('Odpowiedź WFS nie zawiera wfs:FeatureCollection');
  const toNum = (v) => (v === undefined || v === '' || Number.isNaN(Number(v)) ? null : Number(v));
  const features = [];
  for (const member of [...asArray(fc.member), ...asArray(fc.featureMember)]) {
    if (!member || typeof member !== 'object') continue;
    for (const [layer, feat] of Object.entries(member)) {
      if (layer.startsWith('@_') || !feat || typeof feat !== 'object') continue;
      features.push(parseFeature(layer, feat));
    }
  }
  return {
    numberMatched: toNum(fc['@_numberMatched']),
    numberReturned: toNum(fc['@_numberReturned']),
    features,
  };
}

/** Pojedynczy obiekt (np. zawartość <ms:lokale>) -> { layer, gid, teryt, props, wkt }. */
export function parseFeature(layer, feat) {
  const props = {};
  for (const [key, value] of Object.entries(feat)) {
    if (key.startsWith('@_') || NON_PROP_KEYS.has(key)) continue;
    props[key] = scalarValue(value);
  }
  let gid = props.gid != null ? Number(props.gid) : NaN;
  if (!Number.isSafeInteger(gid)) {
    // awaryjnie: gml:id w postaci 'lokale.123'
    const m = /\.(\d+)$/.exec(feat['@_id'] || '');
    gid = m ? Number(m[1]) : null;
  }
  let wkt = null;
  let geomError;
  try {
    wkt = feat.GEOMETRIA ? geometryToWkt(feat.GEOMETRIA) : null;
  } catch (err) {
    geomError = err.message; // uszkodzona geometria nie może zatrzymać importu
  }
  const out = { layer, gid, teryt: props.TERYT ?? null, props, wkt };
  if (geomError) out.geomError = geomError;
  return out;
}

/**
 * Wartość atrybutu jako tekst (albo null dla pustego elementu).
 * Daty (DOK_DATA, TRAN_WERSJA_ID) są zagnieżdżone w <gml:timePosition>.
 */
function scalarValue(v) {
  if (v === undefined || v === null) return null;
  if (typeof v === 'string') return v === '' ? null : decodeEntities(v);
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  if (Array.isArray(v)) return scalarValue(v[0]);
  if (typeof v === 'object') {
    if ('timePosition' in v) return scalarValue(v.timePosition);
    if ('TimeInstant' in v) return scalarValue(v.TimeInstant);
    if ('#text' in v) return scalarValue(v['#text']);
    // element z samymi atrybutami (np. <ms:DOK_DATA gml:id=".."/>) = brak wartości
    const children = Object.keys(v).filter((k) => !k.startsWith('@_'));
    if (children.length === 1) return scalarValue(v[children[0]]);
    return null;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Geometria GML 3.2 -> WKT (x = easting, y = northing)
// ---------------------------------------------------------------------------

/**
 * Zamienia zawartość <ms:GEOMETRIA> (albo pojedynczą geometrię GML) na WKT.
 * Obsługiwane: Point, MultiPoint, Polygon, Surface/PolygonPatch, MultiSurface,
 * MultiPolygon, CompositeSurface. Zwraca null, gdy geometria jest pusta lub zdegenerowana.
 */
export function geometryToWkt(geomProp) {
  if (!geomProp || typeof geomProp !== 'object') return null;
  for (const [type, node] of Object.entries(geomProp)) {
    if (type.startsWith('@_')) continue;
    const g = Array.isArray(node) ? node[0] : node;
    switch (type) {
      case 'Point': {
        const p = pointCoords(g);
        return p ? `POINT(${p})` : null;
      }
      case 'MultiPoint': {
        const pts = memberGeoms(g, ['pointMember', 'pointMembers'], 'Point').map(pointCoords).filter(Boolean);
        return pts.length ? `MULTIPOINT(${pts.map((p) => `(${p})`).join(',')})` : null;
      }
      case 'Polygon':
      case 'Surface': {
        const polys = surfacePolygons(type, g);
        if (polys.length === 0) return null;
        return polys.length === 1 ? `POLYGON(${polys[0]})` : `MULTIPOLYGON(${polys.map((p) => `(${p})`).join(',')})`;
      }
      case 'MultiSurface':
      case 'MultiPolygon':
      case 'CompositeSurface': {
        const polys = [];
        for (const key of ['surfaceMember', 'surfaceMembers', 'polygonMember', 'polygonMembers']) {
          for (const m of asArray(g?.[key])) {
            for (const [t, n] of Object.entries(m || {})) {
              if (t.startsWith('@_')) continue;
              for (const one of asArray(n)) polys.push(...surfacePolygons(t, one));
            }
          }
        }
        return polys.length ? `MULTIPOLYGON(${polys.map((p) => `(${p})`).join(',')})` : null;
      }
      default:
        // nieobsługiwany typ (np. krzywe) – pomijamy geometrię zamiast przerywać import
        return null;
    }
  }
  return null;
}

/** Polygon / Surface (z PolygonPatch) / CompositeSurface -> lista tekstów pierścieni '(..),(..)'. */
function surfacePolygons(type, g) {
  if (!g || typeof g !== 'object') return [];
  if (type === 'Polygon' || type === 'PolygonPatch') {
    const p = polygonRings(g);
    return p ? [p] : [];
  }
  if (type === 'Surface') {
    const patches = g.patches || {};
    return asArray(patches.PolygonPatch).flatMap((pp) => surfacePolygons('PolygonPatch', pp));
  }
  if (type === 'CompositeSurface' || type === 'MultiSurface' || type === 'MultiPolygon') {
    const wkt = geometryToWkt({ [type]: g });
    if (!wkt) return [];
    // MULTIPOLYGON(((..)),((..))) -> ['(..)', ...] – rozbijamy z powrotem na wielokąty
    return splitMultiPolygonBody(wkt);
  }
  return [];
}

function splitMultiPolygonBody(wkt) {
  const body = wkt.slice('MULTIPOLYGON('.length, -1);
  const out = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < body.length; i++) {
    const c = body[i];
    if (c === '(') {
      if (depth === 0) start = i + 1;
      depth++;
    } else if (c === ')') {
      depth--;
      if (depth === 0) out.push(body.slice(start, i));
    }
  }
  return out;
}

/** Wielokąt GML -> '(zewn),(wewn1),...' albo null, gdy pierścień zewnętrzny jest zdegenerowany. */
function polygonRings(poly) {
  const exterior = ringCoords(poly.exterior);
  if (!exterior) return null;
  const rings = [exterior];
  for (const interior of asArray(poly.interior)) {
    const r = ringCoords(interior);
    if (r) rings.push(r); // zdegenerowane „dziury” pomijamy
  }
  return rings.map((r) => `(${r})`).join(',');
}

/** <gml:exterior>/<gml:interior> -> 'E N,E N,...' (pierścień domknięty, min. 4 punkty) albo null. */
function ringCoords(boundary) {
  if (!boundary) return null;
  const ring = boundary.LinearRing || boundary.Ring;
  if (!ring || !ring.posList && !ring.pos) return null;
  let pts;
  if (ring.posList) {
    const pl = Array.isArray(ring.posList) ? ring.posList[0] : ring.posList;
    pts = posListToPairs(textOf(pl), dimensionOf(pl));
  } else {
    pts = asArray(ring.pos).map((p) => posListToPairs(textOf(p), dimensionOf(p))[0]).filter(Boolean);
  }
  if (!pts || pts.length < 3) return null;
  const first = pts[0];
  const last = pts[pts.length - 1];
  if (first[0] !== last[0] || first[1] !== last[1]) pts.push(first); // domknięcie pierścienia
  if (pts.length < 4) return null;
  return pts.map(([e, n]) => `${e} ${n}`).join(',');
}

/** <gml:Point> -> 'E N' albo null. */
function pointCoords(point) {
  if (!point) return null;
  const pos = Array.isArray(point.pos) ? point.pos[0] : point.pos;
  if (pos === undefined) return null;
  const pair = posListToPairs(textOf(pos), dimensionOf(pos))[0];
  return pair ? `${pair[0]} ${pair[1]}` : null;
}

/**
 * 'N1 E1 N2 E2 ...' -> [[E1, N1], [E2, N2], ...] (zamiana osi!).
 * Liczby zostają jako tekst (bez utraty precyzji), ale muszą być poprawnymi liczbami.
 */
export function posListToPairs(text, dim = 2) {
  if (!text) return [];
  const t = String(text).trim().split(/\s+/);
  const d = dim >= 2 ? dim : 2;
  const out = [];
  for (let i = 0; i + 1 < t.length; i += d) {
    const n = t[i];
    const e = t[i + 1];
    if (!Number.isFinite(Number(n)) || !Number.isFinite(Number(e))) {
      throw new Error(`Niepoprawne współrzędne w GML: "${n} ${e}"`);
    }
    out.push([e, n]);
  }
  return out;
}

function dimensionOf(node) {
  if (node && typeof node === 'object' && node['@_srsDimension']) return Number(node['@_srsDimension']) || 2;
  return 2;
}

function memberGeoms(g, keys, type) {
  const out = [];
  for (const key of keys) {
    for (const m of asArray(g?.[key])) out.push(...asArray(m?.[type]));
  }
  return out;
}

function textOf(v) {
  if (v === undefined || v === null) return '';
  if (typeof v === 'object') return textOf(v['#text']);
  return String(v);
}

function asArray(v) {
  if (v === undefined || v === null) return [];
  return Array.isArray(v) ? v : [v];
}

// Atrapa usługi WFS RCN: odpowiada na hits i strony GML z listy obiektów w pamięci (filtruje po BBOX i dacie).
import http from 'node:http';

let seq = 1000;

/** Lokal w punkcie (n, e) w EPSG:2180. */
export function lokal(n, e, props = {}) {
  seq += 1;
  const { gid = seq, ...rest } = props;
  return {
    layer: 'lokale',
    gid,
    box: [n, e, n, e],
    gml: `<gml:Point srsName="urn:ogc:def:crs:EPSG::2180"><gml:pos>${n} ${e}</gml:pos></gml:Point>`,
    props: {
      TERYT: '0401',
      TRAN_LOKALNY_ID_IIP: `tran-${seq}`,
      TRAN_WERSJA_ID: '2026-01-10T10:00:00Z',
      TRAN_RODZAJ_TRANS: 'wolnyRynek',
      TRAN_RODZAJ_RYNKU: 'rynekWtorny',
      TRAN_CENA_BRUTTO: '500000',
      DOK_OZNACZENIE: `${seq}/2026`,
      DOK_DATA: '2026-01-05',
      NIER_RODZAJ: 'nieruchomoscLokalowa',
      LOK_ID_LOKALU: `lokal-${seq}`,
      LOK_FUNKCJA: 'mieszkalna',
      LOK_POW_UZYT: '50',
      ...rest,
    },
  };
}

/** Prostokątna działka. */
export function dzialka(minN, minE, maxN, maxE, props = {}) {
  seq += 1;
  const { gid = seq, ...rest } = props;
  const ring = [[minN, minE], [maxN, minE], [maxN, maxE], [minN, maxE], [minN, minE]].map((p) => p.join(' ')).join(' ');
  return {
    layer: 'dzialki',
    gid,
    box: [minN, minE, maxN, maxE],
    gml: `<gml:Polygon srsName="urn:ogc:def:crs:EPSG::2180"><gml:exterior><gml:LinearRing><gml:posList srsDimension="2">${ring}</gml:posList></gml:LinearRing></gml:exterior></gml:Polygon>`,
    props: {
      TERYT: '0401',
      TRAN_LOKALNY_ID_IIP: `tran-${seq}`,
      TRAN_WERSJA_ID: '2026-01-10T10:00:00Z',
      TRAN_RODZAJ_TRANS: 'wolnyRynek',
      TRAN_CENA_BRUTTO: '200000',
      DOK_OZNACZENIE: `${seq}/2026`,
      DOK_DATA: '2026-01-05',
      NIER_RODZAJ: 'nieruchomoscGruntowaNiezabudowana',
      DZI_ID_DZIALKI: `dzialka-${seq}`,
      DZI_NR_DZIALKI: String(seq),
      ...rest,
    },
  };
}

function matches(f, layer, filter) {
  const corner = (name) => new RegExp(`<gml:${name}>(\\S+) (\\S+)</gml:${name}>`).exec(filter).slice(1).map(Number);
  const [minN, minE] = corner('lowerCorner');
  const [maxN, maxE] = corner('upperCorner');
  const from = /DOK_DATA<\/fes:ValueReference><fes:Literal>([\d-]+)/.exec(filter)[1];
  return f.layer === layer && f.box[0] <= maxN && f.box[2] >= minN && f.box[1] <= maxE && f.box[3] >= minE
    && f.props.DOK_DATA >= from;
}

const member = (f) => `<wfs:member><ms:${f.layer}><ms:GEOMETRIA>${f.gml}</ms:GEOMETRIA><ms:gid>${f.gid}</ms:gid>${
  Object.entries(f.props).map(([k, v]) => `<ms:${k}>${v}</ms:${k}>`).join('')}</ms:${f.layer}></wfs:member>`;

/**
 * Zwraca { url, features, requests, failWhen, gate, close }: `features` można podmieniać w trakcie testu,
 * `failWhen(url)` = true zwraca błąd 500, `gate` (Promise) wstrzymuje odpowiedzi.
 */
export async function startFakeWfs(features = []) {
  const wfs = { features, requests: 0, failWhen: () => false, gate: null };
  const server = http.createServer(async (req, res) => {
    wfs.requests += 1;
    const url = new URL(req.url, 'http://localhost');
    const p = url.searchParams;
    if (wfs.gate) await wfs.gate;
    if (wfs.failWhen(url)) {
      res.writeHead(500).end('awaria');
      return;
    }
    const layer = p.get('TYPENAMES').replace('ms:', '');
    const all = wfs.features.filter((f) => matches(f, layer, p.get('FILTER'))).sort((a, b) => a.gid - b.gid);
    const hits = p.get('RESULTTYPE') === 'hits';
    const start = Number(p.get('STARTINDEX') ?? 0);
    const page = hits ? [] : all.slice(start, start + Number(p.get('COUNT')));
    res.writeHead(200, { 'Content-Type': 'text/xml; charset=utf-8' });
    res.end(`<?xml version='1.0' encoding="UTF-8" ?>
<wfs:FeatureCollection xmlns:ms="http://mapserver.gis.umn.edu/mapserver" xmlns:gml="http://www.opengis.net/gml/3.2"
  xmlns:wfs="http://www.opengis.net/wfs/2.0" numberMatched="${hits ? all.length : 'unknown'}" numberReturned="${page.length}">
${page.map(member).join('\n')}</wfs:FeatureCollection>`);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  wfs.url = `http://127.0.0.1:${server.address().port}/wfs`;
  wfs.close = () => new Promise((resolve) => {
    server.close(resolve);
    server.closeAllConnections();
  });
  return wfs;
}

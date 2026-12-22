// Testy parsera GML 3.2 (odpowiedzi WFS RCN) – w tym kolejności osi N,E -> x=E, y=N.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  parseFeatureCollection,
  parseHits,
  parseXml,
  geometryToWkt,
  posListToPairs,
  decodeEntities,
  exceptionFromXml,
  WfsExceptionError,
} from '../src/ingest/gml.js';

const fixture = (name) => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8');

/** Pierścienie WKT jako tablice par [x, y] liczb. */
function wktPolygons(wkt) {
  const body = wkt.replace(/^[A-Z]+/, '');
  const polys = [];
  // MULTIPOLYGON(((..),(..)),((..))) albo POLYGON((..),(..))
  const polyTexts = wkt.startsWith('MULTIPOLYGON') ? body.slice(1, -1).split(/\)\),\(\(/) : [body.slice(1, -1)];
  for (const pt of polyTexts) {
    const rings = pt
      .replace(/^\(+|\)+$/g, '')
      .split(/\),\(/)
      .map((r) => r.split(',').map((p) => p.trim().split(' ').map(Number)));
    polys.push(rings);
  }
  return polys;
}

test('lokale (Warszawa): punkt z zamienioną kolejnością osi i atrybuty', () => {
  const fc = parseFeatureCollection(fixture('wfs_lokale_waw.xml'));
  assert.equal(fc.numberReturned, 2);
  assert.equal(fc.numberMatched, null); // 'unknown'
  assert.equal(fc.features.length, 2);
  const f = fc.features[0];
  assert.equal(f.layer, 'lokale');
  assert.equal(f.gid, 23352795);
  assert.equal(f.teryt, '1465');
  // w GML: <gml:pos>487168.971522 637276.896473</gml:pos> (N E) -> WKT x=E y=N
  assert.equal(f.wkt, 'POINT(637276.896473 487168.971522)');
  const [x, y] = f.wkt.match(/[\d.]+/g).map(Number);
  assert.ok(x > 600000 && x < 700000, 'x = easting Warszawy (~637 tys.)');
  assert.ok(y > 450000 && y < 520000, 'y = northing Warszawy (~487 tys.)');

  const p = f.props;
  assert.equal(p.TRAN_LOKALNY_ID_IIP, '86f5872b-941b-46c9-9e9c-9faa6827b221');
  assert.equal(p.DOK_DATA, '2021-07-21'); // z <gml:timePosition>
  assert.equal(p.TRAN_WERSJA_ID, '2022-05-13T13:56:34Z');
  assert.equal(p.TRAN_CENA_BRUTTO, '400000'); // wartości zostają tekstem
  assert.equal(p.LOK_POW_UZYT, '26.9');
  assert.equal(p.TRAN_VAT, null); // pusty element -> null
  assert.equal(p.NIER_UDZIAL, null);
  assert.equal(p.LOK_ADRES, 'MSC:Warszawa;UL:ulica Zgoda;NR_PORZ:13');
  assert.ok(!('GEOMETRIA' in p) && !('boundedBy' in p), 'geometria nie trafia do props');
});

test('lokale (Kraków): encje numeryczne w tekście są dekodowane', () => {
  const fc = parseFeatureCollection(fixture('wfs_lokale_krk.xml'));
  const f = fc.features[0];
  assert.equal(f.gid, 70238788);
  assert.equal(f.teryt, '1261');
  assert.equal(f.props.LOK_ADRES, "MSC:KRAKÓW;UL:SERENO FENN'A;NR_PORZ:5");
  const [x, y] = f.wkt.match(/[\d.]+/g).map(Number);
  assert.ok(x > 550000 && x < 590000 && y > 230000 && y < 255000, `Kraków: x=E, y=N (${f.wkt})`);
});

test('budynki: MultiSurface z dwoma wielokątami i otworem -> MULTIPOLYGON', () => {
  const fc = parseFeatureCollection(fixture('wfs_budynki_waw.xml'));
  const [a, b] = fc.features;
  assert.equal(a.gid, 128242889);
  assert.match(a.wkt, /^MULTIPOLYGON\(\(\(/);
  const polysA = wktPolygons(a.wkt);
  assert.equal(polysA.length, 2, 'dwa surfaceMember');
  assert.deepEqual(polysA[0][0][0], [637746.470668, 487185.674283], 'pierwszy punkt: x=E, y=N');

  assert.equal(b.gid, 52132878);
  const polysB = wktPolygons(b.wkt);
  assert.equal(polysB.length, 1);
  assert.equal(polysB[0].length, 2, 'pierścień zewnętrzny + 1 wewnętrzny');
  assert.deepEqual(polysB[0][1][0], [637682.559405, 487209.64974]);
  for (const ring of polysB[0]) {
    assert.deepEqual(ring[0], ring[ring.length - 1], 'pierścień domknięty');
    assert.ok(ring.length >= 4);
  }
});

test('dzialki: Polygon z otworem i atrybuty działki', () => {
  const fc = parseFeatureCollection(fixture('wfs_dzialki_krk.xml'));
  const [a, b] = fc.features;
  assert.match(a.wkt, /^POLYGON\(\(567413\.961809 243680\.947991,/);
  assert.equal(a.props.DZI_POW_EWID, '0.0463'); // w Krakowie w hektarach!
  assert.equal(a.props.DZI_NR_DZIALKI, '55');
  const polysB = wktPolygons(b.wkt);
  assert.equal(polysB[0].length, 2, 'zewnętrzny + otwór');
  assert.deepEqual(polysB[0][1][0], [567401.981355, 243620.963968]);
});

test('hits: numberMatched', () => {
  assert.equal(parseHits(fixture('wfs_hits.xml')), 7404);
  assert.throws(() => parseHits('<wfs:FeatureCollection xmlns:wfs="x" numberMatched="unknown"/>'), /numberMatched/);
});

test('raport wyjątku OWS -> WfsExceptionError z kodem', () => {
  const xml = fixture('wfs_exception.xml');
  assert.throws(
    () => parseFeatureCollection(xml),
    (err) => err instanceof WfsExceptionError && err.code === 'OperationProcessingFailed' && /FLTApplyFilterToLayer/.test(err.message),
  );
  const e = exceptionFromXml(xml, 403);
  assert.ok(e instanceof WfsExceptionError);
  assert.equal(e.status, 403);
  assert.equal(exceptionFromXml(fixture('wfs_hits.xml')), null);
});

test('posListToPairs: zamiana osi, srsDimension=3, błędne liczby', () => {
  assert.deepEqual(posListToPairs('1 2 3 4'), [
    ['2', '1'],
    ['4', '3'],
  ]);
  assert.deepEqual(posListToPairs('1 2 9 3 4 9', 3), [
    ['2', '1'],
    ['4', '3'],
  ]);
  assert.deepEqual(posListToPairs(''), []);
  assert.throws(() => posListToPairs('1 abc'), /Niepoprawne współrzędne/);
});

test('geometryToWkt: domykanie pierścieni, pierścienie zdegenerowane, Surface/PolygonPatch', () => {
  const g = (inner) =>
    parseXml(
      `<ms:GEOMETRIA xmlns:ms="m" xmlns:gml="http://www.opengis.net/gml/3.2">${inner}</ms:GEOMETRIA>`,
    ).GEOMETRIA;
  // pierścień niedomknięty -> domknięty; „dziura” z 2 punktami pominięta
  const poly = g(`<gml:Polygon>
      <gml:exterior><gml:LinearRing><gml:posList>10 20 10 30 20 30 20 20</gml:posList></gml:LinearRing></gml:exterior>
      <gml:interior><gml:LinearRing><gml:posList>11 21 12 22</gml:posList></gml:LinearRing></gml:interior>
    </gml:Polygon>`);
  assert.equal(geometryToWkt(poly), 'POLYGON((20 10,30 10,30 20,20 20,20 10))');
  // pierścień z listy <gml:pos>
  const posRing = g(`<gml:Polygon><gml:exterior><gml:LinearRing>
      <gml:pos>0 0</gml:pos><gml:pos>0 1</gml:pos><gml:pos>1 1</gml:pos><gml:pos>0 0</gml:pos>
    </gml:LinearRing></gml:exterior></gml:Polygon>`);
  assert.equal(geometryToWkt(posRing), 'POLYGON((0 0,1 0,1 1,0 0))');
  // Surface z PolygonPatch
  const surface = g(`<gml:Surface><gml:patches><gml:PolygonPatch>
      <gml:exterior><gml:LinearRing><gml:posList>0 0 0 2 2 2 0 0</gml:posList></gml:LinearRing></gml:exterior>
    </gml:PolygonPatch></gml:patches></gml:Surface>`);
  assert.equal(geometryToWkt(surface), 'POLYGON((0 0,2 0,2 2,0 0))');
  // zdegenerowany pierścień zewnętrzny -> brak geometrii
  const bad = g(`<gml:Polygon><gml:exterior><gml:LinearRing><gml:posList>0 0 1 1</gml:posList></gml:LinearRing></gml:exterior></gml:Polygon>`);
  assert.equal(geometryToWkt(bad), null);
  // MultiPoint
  const mp = g(`<gml:MultiPoint><gml:pointMember><gml:Point><gml:pos>5 6</gml:pos></gml:Point></gml:pointMember>
      <gml:pointMember><gml:Point><gml:pos>7 8</gml:pos></gml:Point></gml:pointMember></gml:MultiPoint>`);
  assert.equal(geometryToWkt(mp), 'MULTIPOINT((6 5),(8 7))');
  // nieobsługiwany typ -> null (bez wyjątku)
  assert.equal(geometryToWkt(g('<gml:LineString><gml:posList>0 0 1 1</gml:posList></gml:LineString>')), null);
});

test('obiekt bez geometrii i z uszkodzonymi współrzędnymi nie przerywa parsowania', () => {
  const xml = `<?xml version="1.0"?>
  <wfs:FeatureCollection xmlns:wfs="http://www.opengis.net/wfs/2.0" xmlns:ms="http://mapserver.gis.umn.edu/mapserver"
      xmlns:gml="http://www.opengis.net/gml/3.2" numberMatched="2" numberReturned="2">
    <wfs:member><ms:lokale gml:id="lokale.1"><ms:gid>1</ms:gid><ms:TERYT>1465</ms:TERYT><ms:DOK_DATA gml:id="x"></ms:DOK_DATA></ms:lokale></wfs:member>
    <wfs:member><ms:lokale gml:id="lokale.2"><ms:GEOMETRIA><gml:Point><gml:pos>abc def</gml:pos></gml:Point></ms:GEOMETRIA>
      <ms:gid>2</ms:gid><ms:LOK_ADRES>A &amp; B &lt;C&gt; &#x105;</ms:LOK_ADRES></ms:lokale></wfs:member>
  </wfs:FeatureCollection>`;
  const fc = parseFeatureCollection(xml);
  assert.equal(fc.numberMatched, 2);
  assert.equal(fc.features[0].wkt, null);
  assert.equal(fc.features[0].props.DOK_DATA, null);
  assert.equal(fc.features[1].wkt, null);
  assert.match(fc.features[1].geomError, /Niepoprawne współrzędne/);
  assert.equal(fc.features[1].props.LOK_ADRES, 'A & B <C> ą');
});

test('decodeEntities', () => {
  assert.equal(decodeEntities('FENN&#39;A &amp; &quot;x&quot; &apos;'), `FENN'A & "x" '`);
  assert.equal(decodeEntities('bez encji'), 'bez encji');
  assert.equal(decodeEntities('&nieznana; &#0;'), '&nieznana; &#0;');
});

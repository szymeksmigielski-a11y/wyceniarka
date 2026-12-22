// Testy formatowania adresów RCN (LOK_ADRES / BUD_ADRES / DZI_ADRES).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { formatAddress, formatStreet, titleCase } from '../src/ingest/address.js';

test('format warszawski: cecha „ulica”, mieszana wielkość liter', () => {
  assert.equal(formatAddress('MSC:Warszawa;UL:ulica Geodezyjna;NR_PORZ:60A'), 'ul. Geodezyjna 60A, Warszawa');
  assert.equal(formatAddress('MSC:Warszawa;UL:ulica Chorzowska;NR_PORZ:51/53'), 'ul. Chorzowska 51/53, Warszawa');
  assert.equal(formatAddress('MSC:Warszawa;UL:Aleje Jerozolimskie;NR_PORZ:42'), 'al. Jerozolimskie 42, Warszawa');
  assert.equal(formatAddress('MSC:Warszawa;UL:Aleja Jerzego Waszyngtona;NR_PORZ:96'), 'al. Jerzego Waszyngtona 96, Warszawa');
  assert.equal(formatAddress('MSC:Warszawa;UL:plac Zbawiciela;NR_PORZ:5'), 'pl. Zbawiciela 5, Warszawa');
  assert.equal(formatAddress('MSC:Warszawa;UL:rondo Romana Dmowskiego;NR_PORZ:1'), 'Rondo Romana Dmowskiego 1, Warszawa');
});

test('format krakowski: WIELKIE LITERY bez cechy ulicy', () => {
  assert.equal(formatAddress('MSC:KRAKÓW;UL:ŚW. SEBASTIANA;NR_PORZ:13'), 'ul. Św. Sebastiana 13, Kraków');
  assert.equal(
    formatAddress('MSC:KRAKÓW;UL:RTM. ZBIGNIEWA DUNIN-WĄSOWICZA;NR_PORZ:26'),
    'ul. Rtm. Zbigniewa Dunin-Wąsowicza 26, Kraków',
  );
  assert.equal(formatAddress("MSC:KRAKÓW;UL:SERENO FENN'A;NR_PORZ:5"), "ul. Sereno Fenn'a 5, Kraków");
  assert.equal(formatAddress('MSC:KRAKÓW;UL:PLAC NA GROBLACH;NR_PORZ:6'), 'pl. Na Groblach 6, Kraków');
  assert.equal(formatAddress('MSC:KRAKÓW;UL:RYNEK GŁÓWNY;NR_PORZ:1'), 'Rynek Główny 1, Kraków');
  assert.equal(formatAddress('MSC:KRAKÓW;UL:FILARECKA;NR_PORZ:17a'), 'ul. Filarecka 17a, Kraków');
  assert.equal(formatAddress('MSC:KRAKÓW;UL:JANA III SOBIESKIEGO;NR_PORZ:1'), 'ul. Jana III Sobieskiego 1, Kraków');
  assert.equal(formatAddress('MSC:KRAKÓW;UL:OSIEDLE ZŁOTEGO WIEKU;NR_PORZ:3'), 'os. Złotego Wieku 3, Kraków');
});

test('kilka adresów rozdzielonych "|" – wybór pełniejszego', () => {
  assert.equal(
    formatAddress('MSC:KRAKÓW;UL:JÓZEFA SAREGO;NR_PORZ:11|MSC:KRAKÓW;UL:WOJCIECHA BOGUSŁAWSKIEGO;NR_PORZ:1'),
    'ul. Józefa Sarego 11, Kraków',
  );
  assert.equal(formatAddress('MSC:KRAKÓW|MSC:KRAKÓW;UL:ŚW. TOMASZA;NR_PORZ:34'), 'ul. Św. Tomasza 34, Kraków');
});

test('adresy niepełne', () => {
  assert.equal(formatAddress('MSC:KRAKÓW;NR_PORZ:31'), 'Kraków 31');
  assert.equal(formatAddress('MSC:KRAKÓW;UL:PLAC JULIUSZA KOSSAKA'), 'pl. Juliusza Kossaka, Kraków');
  assert.equal(formatAddress('MSC:KRAKÓW'), 'Kraków');
  assert.equal(formatAddress('UL:ulica Zgoda;NR_PORZ:13'), 'ul. Zgoda 13');
  assert.equal(formatAddress(''), null);
  assert.equal(formatAddress(null), null);
  assert.equal(formatAddress('śmieci bez kluczy'), null);
  assert.equal(formatAddress('msc:Warszawa ; ul:ulica  Hoża ; nr_porz:36'), 'ul. Hoża 36, Warszawa');
});

test('formatStreet i titleCase', () => {
  assert.equal(formatStreet('ZGODA'), 'ul. Zgoda');
  assert.equal(formatStreet('ul. Hoża'), 'ul. Hoża');
  assert.equal(formatStreet('UL. HOŻA'), 'ul. Hoża');
  assert.equal(formatStreet('ALEJA 3 MAJA'), 'al. 3 Maja');
  assert.equal(titleCase('BIELSKO-BIAŁA'), 'Bielsko-Biała');
  assert.equal(titleCase('NOWY DWÓR MAZOWIECKI'), 'Nowy Dwór Mazowiecki');
});

// Private maps carry their id in ?map=<id>. The query parameter (rather than a
// path such as /m/<id>) works on static hosting without an SPA fallback and
// matches the URL /api/import already hands out. These tests pin the URL sync
// helper, the boot-time restore (including rows the user does not own) and the
// map-switch call sites.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { loadFns, extractFunction } from './helpers/load-app-fns.mjs';

function makeLocation(href) {
  const location = { href };
  for (const k of ['pathname', 'search', 'hash']) {
    Object.defineProperty(location, k, { get() { return new URL(this.href)[k]; } });
  }
  return location;
}

function urlHarness(href) {
  const location = makeLocation(href);
  const writes = [];
  const history = {
    replaceState(_state, _title, url) {
      writes.push(url);
      location.href = new URL(url, location.href).href;
    },
  };
  const { setMapUrl } = loadFns(['setMapUrl'], { URL, location, window: { history }, history: [] });
  return { location, writes, setMapUrl };
}

describe('setMapUrl', () => {
  test('puts the map id in ?map= while keeping other query params and the hash', () => {
    const h = urlHarness('https://maps.example/app/?foo=1#note');
    h.setMapUrl('m1');
    assert.equal(h.writes.length, 1);
    const out = new URL(h.writes[0], 'https://maps.example');
    assert.equal(out.pathname, '/app/');
    assert.equal(out.searchParams.get('map'), 'm1');
    assert.equal(out.searchParams.get('foo'), '1');
    assert.equal(out.hash, '#note');
  });

  test('replaces an existing map id instead of appending a second one', () => {
    const h = urlHarness('https://maps.example/?map=old&foo=1');
    h.setMapUrl('new');
    const out = new URL(h.writes[0], 'https://maps.example');
    assert.equal(out.searchParams.get('map'), 'new');
    assert.equal(out.searchParams.getAll('map').length, 1);
    assert.equal(out.searchParams.get('foo'), '1');
  });

  test('null removes ?map=, e.g. after deleting the open map', () => {
    const h = urlHarness('https://maps.example/app/?map=old&foo=1#h');
    h.setMapUrl(null);
    const out = new URL(h.writes[0], 'https://maps.example');
    assert.equal(out.searchParams.get('map'), null);
    assert.equal(out.searchParams.get('foo'), '1');
    assert.equal(out.hash, '#h');
  });

  test('a URL that already matches is not rewritten', () => {
    const h = urlHarness('https://maps.example/?map=same');
    h.setMapUrl('same');
    assert.equal(h.writes.length, 0);
  });

  test('a missing URL/history API never breaks a map switch', () => {
    const { setMapUrl } = loadFns(['setMapUrl'], {});
    assert.doesNotThrow(() => setMapUrl('m1'));
  });
});

function bootHarness({ search, maps }) {
  const loaded = [];
  const state = { created: 0 };
  const context = vm.createContext({
    window: {},
    location: { search },
    URLSearchParams,
    console,
    loadUserTemplates() {},
    consumePendingImport: async () => false,
    Store: { list: async () => maps.map(id => ({ id })) },
    loadMap: async id => { loaded.push(id); return maps.includes(id); },
    createMap: () => { state.created++; },
    seedDemoMap: async () => false,
    localStorage: { getItem: () => '1' },
  });
  vm.runInContext(extractFunction('_proceedBoot'), context);
  return { context, loaded, state };
}

describe('boot with ?map=<id>', () => {
  test('opens the requested map when it belongs to the signed-in user', async () => {
    const h = bootHarness({ search: '?map=bbb', maps: ['aaa', 'bbb'] });
    await h.context._proceedBoot();
    assert.deepEqual(h.loaded, ['bbb']);
    assert.equal(h.state.created, 0);
  });

  test('other query params around map= do not stop the restore', async () => {
    const h = bootHarness({ search: '?foo=1&map=bbb', maps: ['aaa', 'bbb'] });
    await h.context._proceedBoot();
    assert.deepEqual(h.loaded, ['bbb']);
  });

  test('a missing or foreign id falls back to the normal first-map boot', async () => {
    const h = bootHarness({ search: '?map=missing', maps: ['aaa'] });
    await h.context._proceedBoot();
    assert.deepEqual(h.loaded, ['missing', 'aaa']);
    assert.equal(h.state.created, 0);
  });

  test('an unsafe id is ignored before it reaches the store', async () => {
    for (const bad of ['../other', 'a/b', 'x.y', '..']) {
      const h = bootHarness({ search: '?map=' + encodeURIComponent(bad), maps: ['aaa'] });
      await h.context._proceedBoot();
      assert.deepEqual(h.loaded, ['aaa'], bad);
    }
  });

  test('without ?map= the first owned map still opens', async () => {
    const h = bootHarness({ search: '', maps: ['aaa', 'bbb'] });
    await h.context._proceedBoot();
    assert.deepEqual(h.loaded, ['aaa']);
  });

  test('an empty account still gets a map created', async () => {
    const h = bootHarness({ search: '?map=missing', maps: [] });
    await h.context._proceedBoot();
    assert.deepEqual(h.loaded, ['missing']);
    assert.equal(h.state.created, 1);
  });
});

describe('every map switch updates the URL and shared views clear the private id', () => {
  const callers = ['loadMap', 'createMap', 'createMapFromTemplate', 'seedDemoMap', 'consumePendingImport', '_activateTab'];
  for (const name of callers) {
    test(`${name} calls setMapUrl`, () => {
      assert.match(extractFunction(name), /setMapUrl\((?:map\.id|id)\)/);
    });
  }

  test('deleting the open map clears the map id from the URL', () => {
    assert.match(extractFunction('openRowMenu'), /map=null; render\(\); setMapUrl\(null\)/);
  });

  test('loadMap updates the URL only after the map has loaded', () => {
    const body = extractFunction('loadMap');
    const sync = body.indexOf('setMapUrl(map.id)');
    assert.ok(sync > body.indexOf('Store.get'), 'after the store lookup');
    assert.ok(sync > body.indexOf('if(!m){'), 'never on a missing map');
  });

  test('opening a shared map drops ?map= and uses its #shared= link', () => {
    assert.match(extractFunction('openSharedInPlace'), /location\.origin\+location\.pathname\+'#shared='/);
  });
});

'use strict';
// AL-REC-01 Slice 0: translated (CAD-PORT) pages keep their geometry from the decoder to the editor and back, and runtime
// graphics reach the editor through the normal workflow. Everything runs in the real standalone HTML, in Chromium.
//   node QA/cad-port-slice0.cjs [editor.html] [out.json] [cartridge folder] [evidence folder, outside the repository]
// Part 1 (synthetic, no cartridge data): a multi-page fixture through CadPortRecovery.pageGeometry (the code pack() uses):
//   partial final pages in both directions, the 28-row stride, adjacency in both directions, unresolved palette
//   quadrants; then scenes built from it through makeScene, ProjectStore.prepareLoad/load/commit, Save Project and
//   reopening; the bounds overlay leaves the scene data alone; palette value $00 and the universal background colour
//   survive; no links or doors are invented; switching between scenes with different tile sheets keeps each its own.
// Part 2 (with the local cartridges): in a clean browser profile, each cartridge is imported with "Open ROM / project /
//   ZIP"; its translated layouts are opened from the library (Battletoads: graphics captured with the ROM recovery panel's
//   Record Gameplay, then "Open" in the panel); every opened page is compared with the decoder (placement, attributes,
//   geometry), scenes are switched, an edit is committed and saved, the saved file is reopened through the same entry,
//   and the editor canvas is compared pixel by pixel with the emulator's own rendered background at frames of a scripted
//   play (tiles and attribute palettes as the renderer read them for each line). Only measurements go into the receipt;
//   images of commercial games are written only to the evidence folder, which must be outside the repository.
const fs = require('node:fs'), path = require('node:path'), assert = require('node:assert/strict'), crypto = require('node:crypto'), os = require('node:os');
const {chromium} = require('playwright'), {assemble} = require('./fixtures/al-exp-02/asm6502.cjs');
const root = path.resolve(__dirname, '..'), editor = path.resolve(process.argv[2] || path.join(root, 'NES_Forge.html')), out = process.argv[3], carts = process.argv[4], evidence = process.argv[5] ? path.resolve(process.argv[5]) : null;
if (evidence && (evidence === root || evidence.startsWith(root + path.sep))) throw Error('the evidence folder must be outside the repository (it receives images of commercial games)');
const hash = b => crypto.createHash('sha256').update(b).digest('hex'), SAFETY_STOP = /200 ms safety budget/;
const scripts = JSON.parse(fs.readFileSync(path.join(root, 'tools/cad-port/observation-scripts.json'), 'utf8')).scripts;
const results = [], metrics = {};
async function check(name, fn) { const t0 = Date.now(); try { const detail = await fn(); results.push({name, ok: true, ms: Date.now() - t0, ...(detail ? {detail} : {})}); console.log('PASS', name); }
  catch (e) { results.push({name, ok: false, ms: Date.now() - t0, error: String(e && e.stack || e).slice(0, 1500)}); console.log('FAIL', name, '\n ', String(e && e.message || e).slice(0, 600)); } }

let browser;
async function boot(ctx, label, log) {
  const p = await ctx.newPage();
  p.on('console', m => { if (m.type() === 'error' || m.type() === 'warning') log.push({page: label, type: m.type(), text: m.text().slice(0, 400)}); });
  p.on('pageerror', e => log.push({page: label, type: 'pageerror', text: e.message.slice(0, 400)}));
  await p.goto('file://' + editor); await p.waitForFunction('window.Forge?.services?.CadPortRecovery && window.Forge.services.RecoveryLedger'); await p.waitForTimeout(600);
  await p.evaluate(() => {
    // the scene canvas, one sample per NES pixel; the editor's overlays off except, when asked, the translated-page bounds
    window.__grab = bounds => { for (const id of ['oGrid', 'oAttr', 'oMeta', 'viewShow']) { const el = document.getElementById(id); if (el) el.checked = false; } const b = document.getElementById('oBounds'); if (b) b.checked = !!bounds;
      if (typeof switchTab === 'function' && S.tab !== 'scene') switchTab('scene'); render();
      const c = document.getElementById('cv'), z = +document.getElementById('oZoom').value, img = c.getContext('2d').getImageData(0, 0, c.width, c.height).data, px = new Array(256 * 240 * 3); let k = 0;
      for (let y = 0; y < 240; y++) for (let x = 0; x < 256; x++) { const o = ((y * z + (z >> 1)) * c.width + x * z + (z >> 1)) * 4; px[k++] = img[o]; px[k++] = img[o + 1]; px[k++] = img[o + 2]; }
      return {px, png: c.toDataURL('image/png')}; };
    window.__hash = a => { let h = 2166136261; for (const v of a) h = Math.imul(h ^ v, 16777619) >>> 0; return h.toString(16); };
    window.__png = (w, h, rgb) => { const c = document.createElement('canvas'); c.width = w; c.height = h; const x = c.getContext('2d'), d = x.createImageData(w, h); for (let i = 0, j = 0; i < w * h; i++, j += 3) { d.data[i * 4] = rgb[j]; d.data[i * 4 + 1] = rgb[j + 1]; d.data[i * 4 + 2] = rgb[j + 2]; d.data[i * 4 + 3] = 255; } x.putImageData(d, 0, 0); return c.toDataURL('image/png'); };
  });
  return p;
}
const savePng = (file, url) => fs.writeFileSync(file, Buffer.from(url.split(',')[1], 'base64'));

// ---------- part 1: the synthetic multi-page fixture ----------
async function synthetic() {
  const log = [], ctx = await browser.newContext({viewport: {width: 1500, height: 1000}}), p = await boot(ctx, 'synthetic', log);
  // three projected screens: 48x40 (four pages, partial in width and height), 32x30 (one page) and 32x31 (28 + 3 rows)
  const geometry = await p.evaluate(() => {
    const mk = (cols, rows, nulls) => { const tiles = Array.from({length: cols * rows}, (_, i) => ((i * 7 + 3) & 255) || 1), palettes = Array.from({length: (cols >> 1) * (rows >> 1)}, (_, i) => i & 3); for (const [qx, qy] of nulls) palettes[qy * (cols >> 1) + qx] = null; return {cols, rows, tiles, palettes, bandRows: 4}; };
    const screens = [mk(48, 40, [[17, 0], [18, 1], [0, 15]]), mk(32, 30, []), mk(32, 31, [])];
    return {screens, pages: Forge.services.CadPortRecovery.pageGeometry(screens)}; });
  const pg = (s, k) => geometry.pages.find(x => x.screen === s && x.page === k);
  await check('synthetic: page geometry keeps x, y, width, height and the screen size (partial final pages, 28-row stride)', () => {
    assert.deepEqual(geometry.pages.map(x => [x.screen, x.page, x.x, x.y, x.width, x.height]), [[0, 0, 0, 0, 32, 28], [0, 1, 32, 0, 16, 28], [0, 2, 0, 28, 32, 12], [0, 3, 32, 28, 16, 12], [1, 0, 0, 0, 32, 30], [2, 0, 0, 0, 32, 28], [2, 1, 0, 28, 32, 3]]);
    for (const x of geometry.pages) { const s = geometry.screens[x.screen]; assert.equal(x.screenCols, s.cols); assert.equal(x.screenRows, s.rows); }
    // tiles inside a page are the screen's; outside its width and height the 32x30 page is padding (0)
    const s0 = geometry.screens[0], p1 = pg(0, 1); for (let y = 0; y < 30; y++) for (let x = 0; x < 32; x++) assert.equal(p1.nt[y * 32 + x], x < 16 && y < 28 ? s0.tiles[y * 48 + 32 + x] : 0, 'page 1 tile ' + x + ',' + y);
    const p3 = pg(0, 3); for (let y = 0; y < 12; y++) for (let x = 0; x < 16; x++) assert.equal(p3.nt[y * 32 + x], s0.tiles[(28 + y) * 48 + 32 + x]);
    return {pages: geometry.pages.length};
  });
  await check('synthetic: adjacency from geometry in both directions (no links, no doors)', () => {
    const want = {'0/0': {left: null, right: 1, up: null, down: 2}, '0/1': {left: 0, right: null, up: null, down: 3}, '0/2': {left: null, right: 3, up: 0, down: null}, '0/3': {left: 2, right: null, up: 1, down: null},
      '1/0': {left: null, right: null, up: null, down: null}, '2/0': {left: null, right: null, up: null, down: 1}, '2/1': {left: null, right: null, up: 0, down: null}};
    for (const x of geometry.pages) assert.deepEqual(x.adjacent, want[x.screen + '/' + x.page], 'page ' + x.screen + '/' + x.page);
    const opposite = {left: 'right', right: 'left', up: 'down', down: 'up'};
    for (const x of geometry.pages) for (const [dir, k] of Object.entries(x.adjacent)) if (k != null) assert.equal(pg(x.screen, k).adjacent[opposite[dir]], x.page, 'reverse of ' + x.screen + '/' + x.page + ' ' + dir);
  });
  await check('synthetic: unresolved palette quadrants are listed per page (their attribute bits are placeholders)', () => {
    assert.deepEqual(pg(0, 1).unresolvedQuadrants, [[1, 0], [2, 1]]); assert.deepEqual(pg(0, 2).unresolvedQuadrants, [[0, 1]]); assert.deepEqual(pg(0, 0).unresolvedQuadrants, []); assert.deepEqual(pg(0, 3).unresolvedQuadrants, []);
    const a = pg(0, 1).attr; assert.equal((a[0] >> 2) & 3, 0, 'unresolved quadrant (1,0) carries attribute 0 only as a placeholder');
  });
  // the editor: scenes made as pack() makes them, loaded, committed, saved and reopened
  const flow = await p.evaluate(async pages => {
    const sheet = seed => { const chr = new Array(4096); for (let i = 0; i < 4096; i++) chr[i] = (Math.imul(i + 1, seed) >>> 3) & 255; return decodeTiles(chr); };
    const pal = [[0x00, 0x16, 0x27, 0x18], [0x00, 0x1a, 0x2a, 0x3a], [0x00, 0x11, 0x21, 0x31], [0x00, 0x06, 0x00, 0x30]];
    const scenes = pages.filter(x => x.screen === 0).map((x, i) => makeScene({id: 'slice0-synthetic-' + i, name: 'Screen 0 · page ' + x.page, nt: x.nt, attr: x.attr, chr: sheet(i === 1 ? 2654435761 : 40503), pal, sceneType: 'static', scrollDir: 'none', gravity: 0,
      captureMeta: {cadPort: {version: 1, definition: 'synthetic/fixture', screen: x.screen, page: x.page, geometry: {x: x.x, y: x.y, width: x.width, height: x.height, screenCols: x.screenCols, screenRows: x.screenRows}, unresolvedQuadrants: x.unresolvedQuadrants, adjacent: x.adjacent, behavior: 'not recovered'}}}));
    const doc = {format: 'NESForge', version: Forge.services.ProjectStore.schema, projectName: 'Slice 0 synthetic pages', scenes, activeScene: 0, metasprites: [], animations: [], worlds: [], asmSource: '', mapper: 0, mirroring: 'v', hasSRAM: false, prgBanks: 1, chrBanks: 1, packScenes: true, importedRom: null, instruments: [], patterns: [], orderList: [], sfx: [], tempo: 150, speed: 6, audRows: 64};
    const prepared = Forge.services.ProjectStore.prepareLoad(doc), loaded = await Forge.commands.run('project.load', {json: JSON.stringify({...doc, scenes: prepared.scenes})});
    if (!loaded.ok) return {error: loaded.error.message};
    const meta = () => S.scenes.map(s => JSON.stringify(s.captureMeta?.cadPort || null)), before = meta();
    const out = {loadedMeta: before.map(m => JSON.parse(m)), links: S.scenes.map(s => (s.links || []).length), entities: S.scenes.map(s => (s.entities || []).length), types: S.scenes.map(s => [s.sceneType, s.scrollDir, s.gravity]),
      bg: S.scenes.map(s => [s.bgColor, s.pal.map(q => q[0])]), palZeroKept: S.scenes.every(s => s.pal[3][2] === 0)};
    // scene switching between sheets: each scene draws with its own
    switchScene(0); const a0 = window.__grab(false); switchScene(1); const a1 = window.__grab(false), chr1 = JSON.stringify(S.chr) === JSON.stringify(S.scenes[1].chr); switchScene(0); const a0b = window.__grab(false);
    out.switching = {scene0Same: window.__hash(a0.px) === window.__hash(a0b.px), scenesDiffer: window.__hash(a0.px) !== window.__hash(a1.px), chrIsScene1: chr1, chrIsScene0: JSON.stringify(S.chr) === JSON.stringify(S.scenes[0].chr)};
    // the bounds overlay on a page 16 tiles wide and 28 high: only the padding is shaded, and the scene data is not touched
    switchScene(1); const nt0 = S.nt.slice(), off = window.__grab(false), on = window.__grab(true), unresolved = S.scenes[1].captureMeta.cadPort.unresolvedQuadrants;
    let insideChanged = 0, insideChangedOutsideMarks = 0, outsideChanged = 0, outsidePixels = 0;
    for (let y = 0; y < 240; y++) for (let x = 0; x < 256; x++) { const o = (y * 256 + x) * 3, diff = off.px[o] !== on.px[o] || off.px[o + 1] !== on.px[o + 1] || off.px[o + 2] !== on.px[o + 2], inside = x < 128 && y < 224;
      if (inside) { if (diff) { insideChanged++; if (!unresolved.some(([qx, qy]) => x >= qx * 16 && x < qx * 16 + 16 && y >= qy * 16 && y < qy * 16 + 16)) insideChangedOutsideMarks++; } } else { outsidePixels++; if (diff) outsideChanged++; } }
    out.overlay = {insideChanged, insideChangedOutsideMarks, outsideChanged, outsidePixels, ntUnchanged: JSON.stringify(nt0) === JSON.stringify(S.nt), png: on.png};
    // ProjectStore.commit: an edited project committed as one step (project.replace)
    const j = JSON.parse((await Forge.commands.run('project.save')).result.json); j.scenes[1].name += ' (edited)'; j.scenes[1].nt[3 * 32 + 3] = (j.scenes[1].nt[3 * 32 + 3] + 1) & 255;
    const committed = await Forge.commands.run('project.replace', {json: JSON.stringify(j), intent: 'slice0 synthetic commit'});
    out.commit = {ok: committed.ok, error: committed.ok ? null : committed.error.message, metaSame: meta().every((m, i) => m === before[i]), edit: S.scenes[1].nt[3 * 32 + 3] === j.scenes[1].nt[3 * 32 + 3], links: S.scenes.map(s => (s.links || []).length)};
    // a user edit in the scene (saveCurrentScene regenerates links from doors), Save Project, then reopen the saved text
    switchScene(2); S.nt[1 * 32 + 1] = (S.nt[1 * 32 + 1] + 5) & 255; saveCurrentScene(); const editTile = S.nt[1 * 32 + 1], saved = (await Forge.commands.run('project.save')).result.json, savedMeta = meta();
    await Forge.commands.run('project.load', {json: JSON.stringify({format: 'NESForge', version: Forge.services.ProjectStore.schema, projectName: 'other', scenes: [makeScene({name: 'other'})], activeScene: 0})});
    const reopened = await Forge.commands.run('project.load', {json: saved});
    out.reopen = {ok: reopened.ok, metaSame: meta().every((m, i) => m === savedMeta[i]), scenes: S.scenes.length, editKept: S.scenes[2].nt[1 * 32 + 1] === editTile, links: S.scenes.map(s => (s.links || []).length), bg: S.scenes.map(s => [s.bgColor, s.pal.map(q => q[0])])};
    return out; }, geometry.pages);
  await check('synthetic: scenes keep geometry, unresolved quadrants and adjacency through prepareLoad and ProjectStore.load', () => {
    assert.ok(!flow.error, flow.error);
    flow.loadedMeta.forEach((m, i) => { const x = geometry.pages[i]; assert.deepEqual(m.geometry, {x: x.x, y: x.y, width: x.width, height: x.height, screenCols: x.screenCols, screenRows: x.screenRows}); assert.deepEqual(m.unresolvedQuadrants, x.unresolvedQuadrants); assert.deepEqual(m.adjacent, x.adjacent); });
    assert.deepEqual(flow.links, [0, 0, 0, 0], 'no links invented'); assert.deepEqual(flow.entities, [0, 0, 0, 0], 'no doors or entities invented');
    for (const t of flow.types) assert.deepEqual(t, ['static', 'none', 0], 'scene behaviour stays the Forge defaults the pack states');
  });
  await check('synthetic: palette value $00 and the universal background colour survive', () => {
    for (const [bg, firsts] of flow.bg) { assert.equal(bg, 0); assert.deepEqual(firsts, [0, 0, 0, 0]); }
    assert.ok(flow.palZeroKept, 'a $00 inside a sub-palette is kept'); for (const [bg, firsts] of flow.reopen.bg) { assert.equal(bg, 0); assert.deepEqual(firsts, [0, 0, 0, 0]); }
  });
  await check('synthetic: switching between scenes with different tile sheets draws each with its own', () => { assert.deepEqual(flow.switching, {scene0Same: true, scenesDiffer: true, chrIsScene1: true, chrIsScene0: true}); });
  await check('synthetic: the bounds overlay shades only the padding and marks unresolved quadrants; scene data unchanged', () => {
    const o = flow.overlay; assert.ok(o.ntUnchanged); assert.equal(o.insideChangedOutsideMarks, 0, 'pixels inside the page changed away from unresolved-quadrant marks');
    assert.ok(o.insideChanged > 0, 'the unresolved quadrants are marked'); assert.ok(o.outsideChanged / o.outsidePixels > 0.9, 'the padding is shaded (' + o.outsideChanged + ' of ' + o.outsidePixels + ')');
    if (evidence) { fs.mkdirSync(evidence, {recursive: true}); savePng(path.join(evidence, 'synthetic-page-16x28-bounds.png'), o.png); }
    return {insideMarked: o.insideChanged, paddingShaded: o.outsideChanged + ' of ' + o.outsidePixels};
  });
  await check('synthetic: ProjectStore.commit, Save Project and reopening keep geometry and the user\'s edits', () => {
    assert.ok(flow.commit.ok, flow.commit.error); assert.ok(flow.commit.metaSame); assert.ok(flow.commit.edit); assert.deepEqual(flow.commit.links, [0, 0, 0, 0]);
    assert.ok(flow.reopen.ok); assert.ok(flow.reopen.metaSame); assert.equal(flow.reopen.scenes, 4); assert.ok(flow.reopen.editKept); assert.deepEqual(flow.reopen.links, [0, 0, 0, 0]);
  });
  await check('synthetic: no console errors', () => { const errors = log.filter(c => c.type !== 'warning'); assert.deepEqual(errors, []); });
  // a gameplay capture that fails is reported (panel result, ledger blockers, console), not swallowed
  const P = [{label: 'RESET'}, ['SEI'], ['LDA', 'imm', 0x80], ['STA', 'abs', 0x2000], ['LDA', 'imm', 0x1e], ['STA', 'abs', 0x2001], {label: 'LOOP'}, ['JMP', 'abs', 'LOOP'], {label: 'NMI'}, ['RTI']];
  const code = assemble(0xc000, P), prg = new Uint8Array(16384).fill(0xea); prg.set(code.bytes, 0); prg.set([code.labels.NMI & 0xff, code.labels.NMI >> 8, code.labels.RESET & 0xff, code.labels.RESET >> 8, code.labels.NMI & 0xff, code.labels.NMI >> 8], 0x3ffa);
  const tiny = new Uint8Array(16 + 16384 + 8192); tiny.set([0x4e, 0x45, 0x53, 0x1a, 1, 1, 0, 0]); tiny.set(prg, 16);
  const failing = await p.evaluate(async rom => { const s = Forge.services, FE = s.FrameEvidence; emuLoadRomData(new Uint8Array(rom), 'slice0-tiny.nes', 0); emuPause();
    s.FrameEvidence = Object.freeze({...FE, capture: async () => { throw Error('simulated capture failure'); }});
    try { const on = await Forge.commands.run('recovery.record', {on: true}); if (!on.ok) return {error: on.error.message};
      for (let f = 0; f < 90; f++) { emuRunFrame(); if (f % 4 === 3) await new Promise(r => setTimeout(r, 0)); }
      const off = await Forge.commands.run('recovery.record', {on: false}); if (!off.ok) return {error: off.error.message};
      const l = await s.RecoveryLedger.read(await s.RecoveryLedger.hex256(new Uint8Array(rom)));
      return {failed: off.result.failed, failures: off.result.failures, state: off.result.run?.state, stopReason: off.result.run?.stopReason, observations: off.result.observations, blockers: l.blockers.filter(b => b.kind === 'gameplay capture').map(b => b.detail)}; }
    finally { s.FrameEvidence = FE; } }, Array.from(tiny));
  await check('surfaced errors: a failed gameplay capture is reported in the result, the ledger and the console', () => {
    assert.ok(!failing.error, failing.error); assert.ok(failing.failed >= 1, 'failures counted'); assert.match(failing.failures[0], /simulated capture failure/); assert.match(failing.stopReason, /failed: .*simulated capture failure/);
    assert.equal(failing.state, 'failed', 'a recording whose every capture failed is not reported as finished'); assert.match(failing.blockers[0] || '', /simulated capture failure/);
    assert.ok(log.some(c => c.type === 'warning' && /Record Gameplay for Recovery: .*simulated capture failure/.test(c.text)), 'console warning');
    return {failed: failing.failed, stopReason: failing.stopReason};
  });
  await ctx.close();
}
// import-time registration failures (a library that refuses the pack; cartridge bytes that are not available) are
// reported with what to do, not only kept in a status field
async function importFailures(cart) {
  const out = {};
  for (const mode of ['library', 'bytes']) {
    const log = [], ctx = await browser.newContext(), p = await boot(ctx, 'import failure: ' + mode, log);
    await p.evaluate(mode => { const s = Forge.services; if (mode === 'library') { const L = s.ResourceLibrary; s.ResourceLibrary = Object.freeze({...L, register: async () => { throw Error('simulated: the library refused the pack'); }}); }
      else { const R = s.RomImports; s.RomImports = Object.freeze({...R, bytes: () => null}); } }, mode);
    await p.setInputFiles('#projectGatewayFile', cart);
    await p.waitForFunction(() => Forge.services.CadPortRecovery.status().last?.error, null, {timeout: 300000});
    out[mode] = {status: await p.evaluate(() => { const st = Forge.services.CadPortRecovery.status(); return {last: st.last, failures: st.failures.length, registered: st.registered.length}; }), warnings: log.filter(c => /not registered/.test(c.text)).map(c => c.text)};
    await ctx.close();
  }
  return out;
}

// ---------- part 2: commercial cartridges through the normal workflow ----------
const decoderPages = (p, defId) => p.evaluate(defId => { const s = Forge.services, D = window.CadPortDecoders, game = window.CadPortCatalog.games.find(g => g.definitions.some(d => d.id === defId)), def = game.definitions.find(d => d.id === defId), rom = s.RomImports.bytes(s.RomImports.last().sha256), dec = D.decodeAll(rom, def), pages = [];
  dec.screens.forEach((sc, si) => { const pr = D.project(dec, def, sc); D.pages(pr).forEach((pg, k) => { const un = []; for (let y = 0; y < pg.height; y += 2) for (let x = 0; x < pg.width; x += 2) if (pr.palettes[((pg.y + y) >> 1) * (pr.cols >> 1) + ((pg.x + x) >> 1)] == null) un.push([x >> 1, y >> 1]); pages.push({screen: si, page: k, x: pg.x, y: pg.y, width: pg.width, height: pg.height, cols: pr.cols, rows: pr.rows, unresolved: un, nt: Array.from(pg.nt), attr: Array.from(pg.attr)}); }); });
  return pages; }, defId);
async function importFile(p, file) {
  await p.setInputFiles('#projectGatewayFile', file);
  await p.waitForFunction(() => { const s = Forge.services.CadPortRecovery.status(); return s.registered.length || s.last?.error; }, null, {timeout: 300000});
}
async function acceptance(cart, opt, shots) {
  const steps = scripts[opt.script || 'default'].steps, report = {cartridge: path.basename(cart), cartridgeSha256: hash(fs.readFileSync(cart)), options: opt, stages: {}, console: []};
  if (shots) fs.mkdirSync(shots, {recursive: true});
  const ctx = await browser.newContext({viewport: {width: 1600, height: 1100}}), p = await boot(ctx, 'editor', report.console);
  try {
    const t0 = Date.now(); await importFile(p, cart);
    report.stages.import = await p.evaluate(async () => { const s = Forge.services, st = s.CadPortRecovery.status(), sha = s.RomImports.last().sha256, lib = await s.ResourceLibrary.list({shelf: sha, limit: 100000});
      return {sourceSha256: sha, registered: st.registered.map(r => ({game: r.game, definitions: r.definitions, screens: r.screens, withGraphics: r.withGraphics, editable: r.editable, editablePages: r.editablePages, capturedGraphics: r.capturedGraphics})), lastError: st.last?.error || null, failures: st.failures || null, libraryEntries: lib.total, kinds: lib.counts, projects: lib.items.filter(e => e.loads).length}; });
    report.stages.import.ms = Date.now() - t0;
    if (shots) await p.screenshot({path: path.join(shots, '01-after-import.png')});
    let displayedFrames = [];
    if (opt.mode === 'gameplay') {
      // the emulator plays the cartridge (as its Load ROM does); the user records gameplay with the ROM recovery panel
      await p.evaluate(() => { const s = Forge.services, last = s.RomImports.last(); emuLoadRomData(s.RomImports.bytes(last.sha256), last.name, 0); emuPause(); const d = document.getElementById('recoveryPanel'); d.open = true; d.scrollIntoView(); });
      await p.waitForTimeout(400);
      await p.click('#recoveryBody button:has-text("Record Gameplay for Recovery")');
      await p.waitForFunction(() => Forge.services.RecoveryLedger.recording().on, null, {timeout: 60000});
      report.stages.recordingStarted = await p.evaluate(() => ({message: document.getElementById('recoveryMessage')?.textContent || null}));
      report.stages.played = await p.evaluate(async ([steps, frames]) => { const masks = []; for (const [m, n] of steps) for (let i = 0; i < n; i++) masks.push(m);
        let mask = 0; const prev = emuReadJoyState; emuReadJoyState = () => mask; const t = performance.now();
        // frames as the emulator's own loop runs them, with the page free between frames
        for (let f = 0; f < frames; f++) { mask = masks[f] || 0; emuRunFrame(); if ((f & 1) === 1) await new Promise(r => setTimeout(r, 0)); }
        emuReadJoyState = prev; return {frames, frameCount: emu.frameCount, ms: Math.round(performance.now() - t)}; }, [steps, opt.frames || 3400]);
      await p.click('#recoveryBody button:has-text("Stop Recording Gameplay")');
      await p.waitForFunction(() => !Forge.services.RecoveryLedger.recording().on, null, {timeout: 600000, polling: 500});
      await p.waitForFunction(() => /Record Gameplay for Recovery:/.test(document.getElementById('recoveryMessage')?.textContent || ''), null, {timeout: 60000, polling: 500}).catch(() => {});
      await p.waitForTimeout(1500);
      report.stages.recordingStopped = await p.evaluate(async () => { const s = Forge.services, sha = s.RomImports.last().sha256, led = await s.RecoveryLedger.ledger(sha), disp = await s.RecoveryLedger.displayed(sha), lib = await s.ResourceLibrary.list({shelf: sha, limit: 100000});
        return {message: document.getElementById('recoveryMessage')?.textContent || null, openButtons: [...document.querySelectorAll('#recoveryOpen button')].map(b => b.textContent), ledger: led && {observations: led.observations, lastRun: led.lastRun},
          displayed: disp.map(d => ({frame: d.frame, entryFrame: d.entryFrame ?? null, layouts: d.layouts})), libraryKinds: lib.counts, projects: lib.items.filter(e => e.loads).map(e => e.path), cadPort: s.CadPortRecovery.status().registered.map(r => ({withGraphics: r.withGraphics, editable: r.editable, editablePages: r.editablePages, capturedGraphics: r.capturedGraphics, gainedPages: r.gainedPages ?? null}))}; });
      displayedFrames = report.stages.recordingStopped.displayed;
      if (shots) await p.screenshot({path: path.join(shots, '02-after-recording.png')});
      const open = await p.$('#recoveryOpen button');
      if (open) { report.stages.openedFrom = 'recovery panel: ' + (await open.textContent()); await open.click(); await p.waitForFunction(() => S.scenes.some(sc => sc.captureMeta?.cadPort), null, {timeout: 60000}); }
    } else {
      // the project holding the compared screen, opened like the library's "Open project" (library.openProject)
      const id = await p.evaluate(async ([defId, screen]) => { const s = Forge.services, L = s.ResourceLibrary, st = s.CadPortRecovery.status().registered[0], r = await L.list({pack: st.packSha256, limit: 100000});
        for (const e of r.items.filter(e => e.loads)) { const {bytes} = await L.readEntry(e.id), doc = JSON.parse(new TextDecoder().decode(bytes)); if (doc.scenes.some(sc => sc.captureMeta?.cadPort?.definition === defId && sc.captureMeta.cadPort.screen === screen)) return e.id; } return null; }, [opt.definition, opt.screen]);
      if (id) { const r = await p.evaluate(async id => { const r = await Forge.commands.run('library.openProject', {id}); return r.ok ? null : r.error.message; }, id); report.stages.openedFrom = r ? 'error: ' + r : 'library: ' + id; }
    }
    const opened = await p.evaluate(() => ({projectName: S.projectName, scenes: S.scenes.map((sc, i) => ({index: i, name: sc.name, meta: sc.captureMeta?.cadPort || null, sceneType: sc.sceneType, scrollDir: sc.scrollDir, gravity: sc.gravity, links: sc.links || []}))}));
    report.stages.opened = {projectName: opened.projectName, scenes: opened.scenes.length, translated: opened.scenes.filter(s => s.meta).length};
    if (!opened.scenes.some(s => s.meta)) { report.verdict = 'no translated-layout project could be opened'; if (shots) await p.screenshot({path: path.join(shots, '03-project.png')}); return report; }
    // every scene of the opened project against the decoder: placement, attributes, geometry
    const ref = {}; for (const id of new Set(opened.scenes.filter(s => s.meta).map(s => s.meta.definition))) ref[id] = await decoderPages(p, id);
    const scenes = [], grabs = {}; let shotCount = 0;
    for (const sc of opened.scenes) {
      if (!sc.meta) continue;
      const st = await p.evaluate(i => { if (S.activeScene !== i) switchScene(i); const g = window.__grab(false), gb = window.__grab(true), s = S.scenes[i];
        return {px: g.px, png: gb.png, hash: window.__hash(g.px), nt: S.nt.slice(), attr: S.attr.slice(), pal: S.pal.map(q => q.slice()), chrSame: JSON.stringify(S.chr) === JSON.stringify(s.chr), palSame: JSON.stringify(S.pal) === JSON.stringify(s.pal)}; }, sc.index);
      const pg = ref[sc.meta.definition].find(x => x.screen === sc.meta.screen && x.page === sc.meta.page), g = sc.meta.geometry || null;
      let ntIn = 0, ntOut = 0; for (let y = 0; y < 30; y++) for (let x = 0; x < 32; x++) if (st.nt[y * 32 + x] !== pg.nt[y * 32 + x]) { if (x < pg.width && y < pg.height) ntIn++; else ntOut++; }
      scenes.push({scene: sc.index, name: sc.name, definition: sc.meta.definition, screen: sc.meta.screen, page: sc.meta.page,
        decoder: {x: pg.x, y: pg.y, width: pg.width, height: pg.height, screenCols: pg.cols, screenRows: pg.rows, unresolvedQuadrants: pg.unresolved.length},
        sceneGeometry: g, geometryPreserved: !!g && g.x === pg.x && g.y === pg.y && g.width === pg.width && g.height === pg.height && g.screenCols === pg.cols && g.screenRows === pg.rows,
        unresolvedPreserved: Array.isArray(sc.meta.unresolvedQuadrants) ? JSON.stringify(sc.meta.unresolvedQuadrants) === JSON.stringify(pg.unresolved) : null, adjacent: sc.meta.adjacent || null, graphics: sc.meta.graphics || 'established for this cartridge',
        tilesDifferingInsidePage: ntIn, tilesDifferingInPadding: ntOut, attributesEqual: JSON.stringify(st.attr) === JSON.stringify(pg.attr), chrIsScenes: st.chrSame, palIsScenes: st.palSame,
        sceneType: sc.sceneType, scrollDir: sc.scrollDir, gravity: sc.gravity, links: sc.links.length, canvasHash: st.hash});
      grabs[sc.index] = st;
      if (shots && shotCount < 6) { savePng(path.join(shots, 'scene-' + sc.index + '-bounds.png'), st.png); shotCount++; }
    }
    report.scenes = scenes;
    // scene switching: back to the first scene after visiting every other one
    const first = scenes[0].scene, back = await p.evaluate(i => { switchScene(i); const g = window.__grab(false); return {hash: window.__hash(g.px), chrSame: JSON.stringify(S.chr) === JSON.stringify(S.scenes[i].chr)}; }, first);
    report.sceneSwitching = {visited: scenes.length, canvasUnchangedAfterVisitingAll: back.hash === scenes[0].canvasHash, chrIsScenesAfterReturn: back.chrSame, everySceneDrewItsOwnSheet: scenes.every(s => s.chrIsScenes && s.palIsScenes)};
    if (shots) { await p.evaluate(i => { switchScene(i); window.__grab(true); }, first); await p.screenshot({path: path.join(shots, '03-project.png')}); }
    // ProjectStore.commit through project.replace
    report.commit = await p.evaluate(async () => { const before = S.scenes.map(s => JSON.stringify(s.captureMeta?.cadPort || null)), j = JSON.parse((await Forge.commands.run('project.save')).result.json);
      j.scenes[0].name = j.scenes[0].name + ' (edited)'; const r = await Forge.commands.run('project.replace', {json: JSON.stringify(j), intent: 'slice0 commit test'});
      const after = S.scenes.map(s => JSON.stringify(s.captureMeta?.cadPort || null)); return {ok: r.ok, error: r.ok ? null : r.error.message, metaPreserved: before.every((m, i) => m === after[i]), links: S.scenes.reduce((n, s) => n + (s.links || []).length, 0)}; });
    // a user edit with the mouse (the selected tile painted inside the page), Save Project, reopen the file the usual way
    const edit = await p.evaluate(i => { switchScene(i); const g = S.scenes[i].captureMeta.cadPort.geometry || {width: 32, height: 30}, tx = Math.min(5, g.width - 1), ty = Math.min(5, g.height - 1), z = +document.getElementById('oZoom').value, c = document.getElementById('cv').getBoundingClientRect();
      S.selTile = (S.nt[ty * 32 + tx] + 1) & 255; return {tx, ty, before: S.nt[ty * 32 + tx], x: c.left + (tx * 8 + 4) * z, y: c.top + (ty * 8 + 4) * z}; }, first);
    await p.mouse.click(edit.x, edit.y); await p.waitForTimeout(200);
    edit.after = await p.evaluate(e => S.nt[e.ty * 32 + e.tx], edit); edit.byMouse = edit.after !== edit.before;
    const saved = await p.evaluate(() => { saveCurrentScene(); return window.__hash(window.__grab(false).px); });
    const json = await p.evaluate(async () => (await Forge.commands.run('project.save')).result.json), metasBefore = await p.evaluate(() => S.scenes.map(s => JSON.stringify(s.captureMeta?.cadPort || null)));
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'slice0-')), file = path.join(tmp, 'saved.nesforge.json'); fs.writeFileSync(file, json);
    const ctx2 = await browser.newContext({viewport: {width: 1600, height: 1100}}), p2 = await boot(ctx2, 'reopen', report.console);
    await p2.setInputFiles('#projectGatewayFile', file); await p2.waitForSelector('#projectGateway-project', {timeout: 120000}); await p2.evaluate(() => { document.getElementById('projectGatewayPanel').open = true; });
    await p2.click('#projectGateway-project'); await p2.waitForFunction(() => S.scenes.some(sc => sc.captureMeta?.cadPort), null, {timeout: 120000});
    const reopened = await p2.evaluate(([i, e]) => { switchScene(i); return {hash: window.__hash(window.__grab(false).px), scenes: S.scenes.length, editKept: S.nt[e.ty * 32 + e.tx] === e.after, metas: S.scenes.map(s => JSON.stringify(s.captureMeta?.cadPort || null))}; }, [first, edit]);
    report.saveReopen = {edit, savedBytes: json.length, scenesSaved: metasBefore.length, scenesReopened: reopened.scenes, editKept: reopened.editKept, canvasSame: reopened.hash === saved, geometryKept: metasBefore.every((m, i) => m === reopened.metas[i])};
    await ctx2.close(); fs.rmSync(tmp, {recursive: true, force: true});
    // parity with the emulator's own rendered background at frames of the same scripted play
    const targets = [];
    if (opt.mode === 'gameplay') { for (const d of displayedFrames) for (const m of d.layouts || []) if (scenes.some(s => s.definition === m.definition && s.screen === m.screen)) { targets.push({nmiFrame: d.frame, definition: m.definition, screen: m.screen, why: 'the captured frame'});
        for (const f of opt.parityFrames || []) targets.push({nmiFrame: f - 1, definition: m.definition, screen: m.screen, why: 'a later frame of the same play'}); } }
    else for (const f of opt.parityFrames || [opt.frame]) targets.push({nmiFrame: f - 1, definition: opt.definition, screen: opt.screen, why: f === opt.frame ? 'the observation frame' : 'a later frame of the same script'});
    report.parity = targets.length ? await parity(cart, steps, targets, scenes, grabs, shots, p, report.console) : [];
    report.consoleErrors = report.console.filter(c => c.type !== 'warning');
    return report;
  } finally { await ctx.close(); }
}
async function parity(cart, steps, targets, scenes, grabs, shots, page, log) {
  const ctx3 = await browser.newContext(), ep = await boot(ctx3, 'reference emulator', log), rows = [];
  const want = [...new Set(targets.map(t => t.nmiFrame))].sort((x, y) => x - y), total = Math.max(...want) + 3;
  const caps = await ep.evaluate(([rom, steps, want, total, targets]) => { const bytes = new Uint8Array(rom); let mask = 0; emuReadJoyState = () => mask; const lines = new Array(240), caps = {};
    const origLine = renderEmuLine; renderEmuLine = function (line, baseY, baseNTY) { if (line >= 0 && line < 240) { lines[line] = {tAddr: emu.tAddr, fineX: emu.fineX, baseY, baseNTY, mask: emu.ppuMask, ctrl: emu.ppuCtrl};
        // on compared frames, the tiles and attribute palettes the renderer reads for this line (a game can rewrite a row after
        // it was displayed and before the NMI: Battletoads streams rows that way)
        if (want.includes(emu.frameCount) || want.includes(emu.frameCount + 1)) { const sx = (emu.tAddr & 31) * 8 + emu.fineX, ntx0 = (emu.tAddr >> 10) & 1, wy = baseY + line, ly = ((wy % 240) + 240) % 240, nty = baseNTY ^ (Math.floor(wy / 240) & 1), t = [], pa = [];
          for (let k = 0; k < 34; k++) { const wx = (sx & ~7) + k * 8, lx = wx & 255, n = (nty * 2 + (ntx0 ^ ((wx >> 8) & 1))) * 1024, tr = ly >> 3, tc = lx >> 3; t.push(emu.vram[ppuMirror(n + tr * 32 + tc) % emu.vram.length]); const at = emu.vram[ppuMirror(n + 960 + (tr >> 2) * 8 + (tc >> 2)) % emu.vram.length]; pa.push((at >> ((((tr >> 1) & 1) * 2 + ((tc >> 1) & 1)) * 2)) & 3); }
          lines[line].tiles = t; lines[line].pals = pa; } } return origLine.apply(this, arguments); };
    let nmi = -1; const prev = cpuStepRaw; cpuStepRaw = function (...a) { if ((emu.PC & 0xffff) === nmi) { if (want.includes(emu.frameCount) && !caps[emu.frameCount]) { const nt = [], phys = []; for (let i = 0; i < 4096; i++) { const q = ppuMirror(i) % emu.vram.length; phys.push(q); nt.push(emu.vram[q]); }
          caps[emu.frameCount] = {nt, phys, fb: Array.from(emu.bgFrameBuffer), lines: lines.map(l => l ? {...l} : null), palette: Array.from(emu.palRam.subarray(0, 16)), bgTable: emu.ppuCtrl & 16 ? 4096 : 0}; }
        lines.fill(null); } return prev.apply(this, a); };
    emuLoadRomData(bytes, 'reference.nes', 0); emuPause(); nmi = cpuRead(0xfffa) | (cpuRead(0xfffb) << 8); const masks = []; for (const [m, n] of steps) for (let i = 0; i < n; i++) masks.push(m);
    for (let f = 0; f < total; f++) { mask = masks[f] || 0; emuRunFrame(); }
    cpuStepRaw = prev; renderEmuLine = origLine;
    // where each band of rows of a compared screen sits in the nametables: the product's matcher, one band at a time
    const Dc = window.CadPortDecoders, projected = {};
    for (const t of targets) { const c = caps[t.nmiFrame]; if (!c) continue; const key = t.definition;
      if (!projected[key]) { const game = window.CadPortCatalog.games.find(g => g.definitions.some(d => d.id === key)), def = game.definitions.find(d => d.id === key), dec = Dc.decodeAll(bytes, def); projected[key] = dec.screens.map(s => Dc.project(dec, def, s)); }
      const p = projected[key][t.screen], nt = Uint8Array.from(c.nt), whole = Dc.observeScreens(nt, projected[key]).find(h => h.screen === t.screen) || null, bh = p.bandRows || 4, bands = [];
      for (let y0 = 0; y0 < p.rows; y0 += bh) { const y1 = Math.min(p.rows, y0 + bh), sub = {cols: p.cols, rows: y1 - y0, tiles: p.tiles.slice(y0 * p.cols, y1 * p.cols), palettes: p.palettes.slice((y0 >> 1) * (p.cols >> 1), ((y1 + 1) >> 1) * (p.cols >> 1)), bandRows: y1 - y0};
        const h = Dc.observeScreens(nt, [sub], {minimum: 8})[0]; if (h) bands.push({y0, y1, dx: h.dx, dy: ((h.dy - y0) % 60 + 60) % 60, matched: h.matched, compared: h.compared}); }
      c['bands:' + key + '#' + t.screen] = {whole, bands, bandsTotal: Math.ceil(p.rows / bh)}; }
    return caps; }, [Array.from(fs.readFileSync(cart)), steps, want, total, targets]);
  await ctx3.close();
  for (const t of targets) {
    const cap = caps[t.nmiFrame]; if (!cap) { rows.push({...t, error: 'frame not reached'}); continue; }
    const at = cap['bands:' + t.definition + '#' + t.screen]; if (!at || !at.bands.length) { rows.push({...t, error: 'no band of the screen is in the nametables at this frame'}); continue; }
    const colours = new Set(); for (let i = 0; i < cap.fb.length; i += 4) colours.add(cap.fb[i] << 16 | cap.fb[i + 1] << 8 | cap.fb[i + 2]);
    for (const row of scenes.filter(s => s.definition === t.definition && s.screen === t.screen)) {
      const g = row.decoder, ed = grabs[row.scene].px, nt = grabs[row.scene].nt, attr = grabs[row.scene].attr, spal = grabs[row.scene].pal, cells = new Map();
      // the game's background palette at this frame against the scene's (a fade or palette cycle is a runtime state)
      const paletteSame = spal.every((q, i) => q.every((v, j) => (j ? cap.palette[i * 4 + j] : cap.palette[0]) === v));
      for (let ty = 0; ty < g.height; ty++) { const sy = g.y + ty, band = at.bands.find(b => sy >= b.y0 && sy < b.y1); if (!band) continue;
        for (let tx = 0; tx < g.width; tx++) { const gx = (g.x + tx + band.dx) % 64, gy = (sy + band.dy) % 60, idx = ((gy >= 30 ? 2 : 0) + (gx >= 32 ? 1 : 0)) * 1024 + (gy % 30) * 32 + (gx % 32), ph = cap.phys[idx]; let l = cells.get(ph); if (!l) cells.set(ph, l = []); l.push([tx, ty]); } }
      let onScreen = 0, compared = 0, mismatch = 0, runtimeTile = 0, sameAttr = 0, otherAttr = 0, otherTable = 0; const diff = Buffer.alloc(256 * 240 * 3), emuRgb = Buffer.alloc(256 * 240 * 3);
      for (let L = 0; L < 240; L++) { const ln = cap.lines[L]; for (let x = 0; x < 256; x++) { const o = (L * 256 + x) * 4, d = (L * 256 + x) * 3; emuRgb[d] = cap.fb[o]; emuRgb[d + 1] = cap.fb[o + 1]; emuRgb[d + 2] = cap.fb[o + 2]; diff[d] = cap.fb[o] >> 2; diff[d + 1] = cap.fb[o + 1] >> 2; diff[d + 2] = (cap.fb[o + 2] >> 2) + 40;
        if (!ln || !(ln.mask & 8) || (x < 8 && !(ln.mask & 2))) continue;
        const worldY = ln.baseY + L, localY = ((worldY % 240) + 240) % 240, nty = ln.baseNTY ^ (Math.floor(worldY / 240) & 1), sx = (ln.tAddr & 31) * 8 + ln.fineX, worldX = sx + x, localX = worldX & 255, ntx = ((ln.tAddr >> 10) & 1) ^ ((worldX >> 8) & 1);
        const idx = (nty * 2 + ntx) * 1024 + (localY >> 3) * 32 + (localX >> 3), cand = cells.get(cap.phys[idx]); if (!cand) continue;
        const k = (worldX >> 3) - (sx >> 3); onScreen++; const gameTile = ln.tiles ? ln.tiles[k] : cap.nt[idx], hit = cand.find(([tx, ty]) => nt[ty * 32 + tx] === gameTile);
        if (!hit) { runtimeTile++; diff[d] = 255; diff[d + 1] = 150; diff[d + 2] = 0; continue; }
        const [tx, ty] = hit; if (((ln.ctrl & 16) ? 4096 : 0) !== cap.bgTable) { otherTable++; continue; }
        compared++; const e = ((ty * 8 + (localY & 7)) * 256 + tx * 8 + (localX & 7)) * 3;
        if (ed[e] !== cap.fb[o] || ed[e + 1] !== cap.fb[o + 1] || ed[e + 2] !== cap.fb[o + 2]) { mismatch++; const ga = ln.pals ? ln.pals[k] : 0, pa = (attr[(ty >> 2) * 8 + (tx >> 2)] >> ((((ty >> 1) & 1) * 2 + ((tx >> 1) & 1)) * 2)) & 3; if (ga === pa) sameAttr++; else otherAttr++; diff[d] = 255; diff[d + 1] = 0; diff[d + 2] = 255; }
        else { diff[d] = cap.fb[o]; diff[d + 1] = cap.fb[o + 1]; diff[d + 2] = cap.fb[o + 2]; } } }
      if (shots && compared) { const tag = 'parity-scene' + row.scene + '-f' + t.nmiFrame; for (const [name, data] of [['emulator', emuRgb], ['diff', diff], ['editor', Buffer.from(ed)]]) savePng(path.join(shots, tag + '-' + name + '.png'), await page.evaluate(([d]) => window.__png(256, 240, d), [Array.from(data)])); }
      rows.push({...t, scene: row.scene, page: row.page, bandsInNametables: at.bands.length + ' of ' + at.bandsTotal, emulatorFrameColours: colours.size, paletteSameAsScene: paletteSame,
        emulatorPixelsShowingThisPage: onScreen, pixelsCompared: compared, pixelMismatches: mismatch, mismatchesWithTheSamePaletteQuadrant: sameAttr, mismatchesWhereTheGameUsedAnotherPalette: otherAttr, pixelsWhereTheGameHadAnotherTile: runtimeTile, pixelsOnLinesWithAnotherPatternTable: otherTable});
    }
  }
  return rows;
}
// the cartridges and what each is compared at (observation frames from the CAD-PORT-01 fixtures and later frames)
const CARTRIDGES = [
  {match: /^Teenage Mutant Ninja Turtles \(U\)\.nes$/i, opt: {mode: 'layout', definition: 'tmnt/Tmnt-map1', screen: 2, frame: 484, script: 'default'}},
  {match: /^Mega Man \(U\)\.nes$/i, opt: {mode: 'layout', definition: 'megaman/MegaMan-1', screen: 8, frame: 921, script: 'default'}},
  {match: /^Castlevania \(U\) \(PRG 0\)\.nes$/i, opt: {mode: 'layout', definition: 'castlevania/Castlevania-1', screen: 0, frame: 747, script: 'default', parityFrames: [747, 800, 1000]}},
  {match: /^Ninja Gaiden \(U\)\.nes$/i, opt: {mode: 'layout', definition: 'ninja_gaiden/NinjaGaiden_1-1', screen: 0, frame: 517, script: 'default', parityFrames: [517, 700, 800]}},
  {match: /^Battletoads \(U\)\.nes$/i, opt: {mode: 'gameplay', script: 'late-start', frames: 3400, parityFrames: [2749, 2900, 3300]}}];
function judge(r) {
  assert.ok(!r.stages.import.lastError, 'import registration: ' + r.stages.import.lastError); assert.ok(r.stages.import.registered.length, 'translated layouts registered');
  assert.ok(r.scenes?.length, r.verdict || 'no translated scene opened');
  for (const s of r.scenes) { assert.ok(s.geometryPreserved, 'geometry of scene ' + s.scene); assert.equal(s.tilesDifferingInsidePage, 0, 'placement of scene ' + s.scene); assert.ok(s.attributesEqual, 'attributes of scene ' + s.scene); assert.notEqual(s.unresolvedPreserved, false, 'unresolved quadrants of scene ' + s.scene); assert.equal(s.links, 0); }
  assert.ok(r.sceneSwitching.canvasUnchangedAfterVisitingAll && r.sceneSwitching.chrIsScenesAfterReturn && r.sceneSwitching.everySceneDrewItsOwnSheet, 'scene switching');
  assert.ok(r.commit.ok && r.commit.metaPreserved && r.commit.links === 0, 'ProjectStore.commit: ' + JSON.stringify(r.commit));
  assert.ok(r.saveReopen.edit.byMouse, 'the mouse edit painted'); assert.ok(r.saveReopen.editKept && r.saveReopen.canvasSame && r.saveReopen.geometryKept && r.saveReopen.scenesReopened === r.saveReopen.scenesSaved, 'save and reopen: ' + JSON.stringify({...r.saveReopen, edit: undefined}));
  const shown = r.parity.filter(x => x.pixelsCompared > 0 && x.paletteSameAsScene); assert.ok(shown.length, 'at least one frame shows the opened pages with the scene\'s palette');
  for (const x of shown) assert.equal(x.pixelMismatches, 0, 'pixels of scene ' + x.scene + ' at frame ' + x.nmiFrame);
  assert.deepEqual(r.consoleErrors, [], 'console errors');
  return {scenes: r.scenes.length, framesCompared: [...new Set(shown.map(x => x.nmiFrame))], pixelsCompared: shown.reduce((n, x) => n + x.pixelsCompared, 0), pixelMismatches: 0,
    framesWithAnotherPalette: [...new Set(r.parity.filter(x => x.pixelsCompared > 0 && !x.paletteSameAsScene).map(x => x.nmiFrame))]};
}

(async () => {
  browser = await chromium.launch();
  await synthetic();
  const runs = [];
  if (carts && fs.existsSync(carts)) {
    const files = fs.readdirSync(carts);
    const tmnt = files.find(f => CARTRIDGES[0].match.test(f));
    if (tmnt) await check('surfaced errors: failed import-time registrations are reported with what to do', async () => {
      const r = await importFailures(path.join(carts, tmnt));
      assert.equal(r.library.status.last.registered, false); assert.match(r.library.status.last.error, /simulated: the library refused the pack/); assert.ok(r.library.status.last.action); assert.equal(r.library.status.failures, 1); assert.ok(r.library.warnings.length, 'console warning (library)');
      assert.match(r.bytes.status.last.error, /bytes of this import are not available/); assert.match(r.bytes.status.last.action, /import the ROM again/); assert.ok(r.bytes.warnings.length, 'console warning (bytes)');
      return {library: r.library.status.last.error, bytes: r.bytes.status.last.error};
    });
    for (const c of CARTRIDGES) {
      const file = files.find(f => c.match.test(f)); if (!file) { console.log('SKIP', c.match.source, '(not in the cartridge folder)'); continue; }
      let r = null;
      await check('cartridge ' + file + ': import, library, open, placement, geometry, switching, commit, save/reopen, parity with the emulator', async () => {
        const shots = evidence ? path.join(evidence, file.replace(/\.nes$/i, '').replace(/[^A-Za-z0-9]+/g, '-')) : null;
        // as native-corpus does: a frame that goes over the emulator's 200 ms safety stop (a stalled machine, not a
        // result) is retried once in a fresh browser profile, and the receipt records it
        try { r = await acceptance(path.join(carts, file), c.opt, shots); }
        catch (e) { if (!SAFETY_STOP.test(String(e && e.message || e))) throw e; console.log('  ' + file + ': a frame went over the emulator\'s 200 ms safety stop; retrying once in a fresh profile');
          r = await acceptance(path.join(carts, file), c.opt, shots); r.retried = {reason: 'frame safety stop', firstAttempt: String(e.message || e).slice(0, 300)}; }
        if (c.opt.mode === 'gameplay') { const st = r.stages.recordingStopped; assert.ok(st?.displayed?.length, 'gameplay recording stored the display state of a translated screen'); assert.match(st.message || '', /now drawn with graphics captured from the game/); assert.ok(st.openButtons.length, 'the panel offers the projects'); }
        return judge(r); });
      if (r) runs.push({file, sha256: r.cartridgeSha256, import: r.stages.import, recording: r.stages.recordingStopped ? {message: r.stages.recordingStopped.message, displayed: r.stages.recordingStopped.displayed, openButtons: r.stages.recordingStopped.openButtons} : null,
        opened: r.stages.opened, openedFrom: r.stages.openedFrom, retried: r.retried || null, scenes: r.scenes, sceneSwitching: r.sceneSwitching, commit: r.commit, saveReopen: r.saveReopen, parity: r.parity, console: r.console});
    }
  }
  await browser.close();
  const failed = results.filter(r => !r.ok);
  const report = {suite: 'cad-port-slice0', editorSha256: hash(fs.readFileSync(editor)), passed: failed.length === 0, total: results.length, checksPassed: results.length - failed.length, results, cartridges: runs};
  if (out) fs.writeFileSync(out, JSON.stringify(report, null, 1) + '\n');
  console.log((failed.length ? 'FAILED ' : 'PASSED ') + (results.length - failed.length) + '/' + results.length);
  process.exit(failed.length ? 1 : 0);
})().catch(e => { console.error(e); process.exit(2); });

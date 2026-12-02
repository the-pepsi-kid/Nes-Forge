'use strict';
// AL-REC-01 Slice 0C: one import workflow. ROM preparation, import and recovery in the Project intake, keyed by the
// cartridge's SHA-256. Everything runs in the real standalone HTML, in Chromium, with a clean browser profile.
//   node QA/import-recovery.cjs [editor.html] [out.json] [cartridge folder] [evidence folder, outside the repository]
// Part 1 (synthetic, no cartridge data): a CHR RAM cartridge built here.
//   - ROMProject.create keeps the empty scratchpad only when nothing is recovered.
//   - Recovered scenes of this cartridge join the prepared project; those of another cartridge do not.
//   - The recovery inventory of an unknown cartridge, and the intake's recovery section.
//   - "Open ROM project": the preparation and transactional import run in place; the original bytes are preserved.
// Part 2 (with the local cartridges): Battletoads (runtime graphics), Mega Man and Castlevania (graphics from the
//   cartridge), each through the intake's buttons only:
//   1. import
//   2. what is missing
//   3. Quick recovery
//   4. the refreshed inventory
//   5. open the editable scenes
//   6. reimport in a new tab and in the same tab: the earlier evidence is recognized
//   7. continued recovery with an edited project: the edit stays
//   7b. for definitions with several parts: new recovered scenes join a project that lacks them, without replacing an
//       edited one
// Only measurements go into the receipt; images of commercial games are written only to the evidence folder.
const fs = require('node:fs'), path = require('node:path'), assert = require('node:assert/strict'), crypto = require('node:crypto');
const {chromium} = require('playwright');
const root = path.resolve(__dirname, '..'), editor = path.resolve(process.argv[2] || path.join(root, 'NES_Forge.html')), out = process.argv[3], carts = process.argv[4], evidence = process.argv[5] ? path.resolve(process.argv[5]) : null;
if (evidence && (evidence === root || evidence.startsWith(root + path.sep))) throw Error('the evidence folder must be outside the repository (it receives images of commercial games)');
const hash = b => crypto.createHash('sha256').update(b).digest('hex'), SAFETY_STOP = /200 ms safety budget/;
const results = [];
async function check(name, fn) { const t0 = Date.now(); try { const detail = await fn(); results.push({name, ok: true, ms: Date.now() - t0, ...(detail ? {detail} : {})}); console.log('PASS', name); }
  catch (e) { results.push({name, ok: false, ms: Date.now() - t0, error: String(e && e.stack || e).slice(0, 1500)}); console.log('FAIL', name, '\n ', String(e && e.message || e).slice(0, 600)); } }
let browser;
async function boot(ctx, label, log) {
  const p = await ctx.newPage(); p.on('dialog', d => d.accept());
  p.on('console', m => { if (m.type() === 'error' || m.type() === 'warning') log.push({page: label, type: m.type(), text: m.text().slice(0, 300)}); });
  p.on('pageerror', e => log.push({page: label, type: 'pageerror', text: e.message.slice(0, 300)}));
  await p.goto('file://' + editor); await p.waitForFunction('window.Forge?.services?.ImportRecoveryUI'); await p.waitForTimeout(600); return p;
}
const section = p => p.evaluate(() => { const s = Forge.services.ImportRecoveryUI.getState(), inv = s.inventory;
  return {message: s.message, evidence: inv?.evidence || null, missingRuntimeGraphics: inv?.missingRuntimeGraphics || [], native: inv?.native || null, frames: inv?.frames?.total || 0,
    translated: (inv?.translated?.definitions || []).map(d => ({id: d.id, state: d.state, editablePages: d.editablePages, pages: d.pages, captured: d.captured, parts: d.parts.length})),
    categories: Object.fromEntries((inv?.categories || []).map(c => [c.category, c.state])), buttons: [...document.querySelectorAll('#importRecovery button')].map(b => b.id + (b.disabled ? ' (disabled)' : '')),
    evidenceText: document.getElementById('importRecoveryEvidence')?.textContent || null, missingText: document.getElementById('importRecoveryMissing')?.textContent || null}; });
async function importFile(p, file, {registered = true} = {}) {
  await p.setInputFiles('#projectGatewayFile', file);
  await p.waitForFunction(r => document.getElementById('importRecoveryEvidence') && (!r || Forge.services.CadPortRecovery.status().registered.length || Forge.services.CadPortRecovery.status().last), registered, {timeout: 300000});
  await p.waitForTimeout(2500); await p.waitForFunction(() => document.getElementById('importRecoveryEvidence'), null, {timeout: 60000});
  await p.evaluate(() => document.getElementById('projectGatewayRecovery').scrollIntoView());
}
const project = p => p.evaluate(() => ({projectName: S.projectName, scenes: S.scenes.length, recovered: S.scenes.filter(s => s.captureMeta?.cadPort).length, sourceSha256: Forge.services.SourceContext.project()?.sha256 || null,
  importedRomBytes: S.importedRom ? S.importedRom.length : 0, native: S.nativeGame?.profile || null, scratchpad: S.scenes.some(s => s.captureMeta?.mode === 'source-scratchpad'), panelOpen: document.getElementById('projectGatewayPanel').open}));
const shoot = async (p, dir, name) => { if (dir) await p.screenshot({path: path.join(dir, name + '.png')}); };
async function openRomProject(p) {
  await p.evaluate(() => document.getElementById('projectGatewayRecovery').scrollIntoView()); await p.click('#importRecoveryOpenProject');
  await p.waitForFunction(() => !Forge.services.ImportRecoveryUI.getState().busy && /project opened|not opened|could not/.test(Forge.services.ImportRecoveryUI.getState().message || ''), null, {timeout: 300000});
  await p.waitForTimeout(800); return project(p);
}
async function recover(p, mode, dir, name) {
  await p.evaluate(() => document.getElementById('projectGatewayRecovery').scrollIntoView()); await p.click('#importRecover-' + mode);
  await p.waitForFunction(() => document.getElementById('importRecoveryProgress'), null, {timeout: 120000}).catch(() => {});
  await p.waitForTimeout(6000); await shoot(p, dir, name + '-running');
  await p.waitForFunction(() => /^(Continue Recovery|Investigate Missing Resources|Deep Recovery|Recovery did not run)/.test(Forge.services.ImportRecoveryUI.getState().message || '') && !document.getElementById('importRecoveryProgress'), null, {timeout: 1500000, polling: 2000});
  await p.waitForTimeout(1500); await p.evaluate(() => document.getElementById('projectGatewayRecovery').scrollIntoView()); await shoot(p, dir, name + '-done'); return section(p);
}
async function paint(p, pick, tx, ty, delta) {
  const e = await p.evaluate(([pick, tx, ty, delta]) => { const i = pick === 'first-recovered' ? S.scenes.findIndex(s => s.captureMeta?.cadPort) : 0; switchScene(i); if (typeof switchTab === 'function') switchTab('scene');
    const z = +document.getElementById('oZoom').value, c = document.getElementById('cv').getBoundingClientRect(); document.getElementById('cv').scrollIntoView({block: 'center'});
    const r = document.getElementById('cv').getBoundingClientRect(); S.selTile = (S.nt[ty * 32 + tx] + delta) & 255; return {id: S.scenes[i].id, tx, ty, before: S.nt[ty * 32 + tx], x: r.left + (tx * 8 + 4) * z, y: r.top + (ty * 8 + 4) * z}; }, [pick, tx, ty, delta]);
  await p.mouse.click(e.x, e.y); await p.waitForTimeout(200);
  e.after = await p.evaluate(e => { saveCurrentScene(); return S.nt[e.ty * 32 + e.tx]; }, e); e.byMouse = e.after !== e.before; return e;
}
const editKept = (p, e) => p.evaluate(e => { const s = S.scenes.find(x => x.id === e.id); return s ? s.nt[e.ty * 32 + e.tx] === e.after : false; }, e);

// ---------- part 1: synthetic ----------
function chrRamCart() { // UNROM-sized CHR RAM cartridge: a reset loop, no CHR ROM (graphics would be drawn at runtime)
  const rom = new Uint8Array(16 + 2 * 16384); rom.set([0x4e, 0x45, 0x53, 0x1a, 2, 0, 0x20, 0]); rom.fill(0xea, 16);
  const prg = 16 + 16384, code = [0x78, 0x4c, 0x00, 0xc0]; rom.set(code, prg); rom.set([0x00, 0xc0, 0x00, 0xc0, 0x00, 0xc0], prg + 0x3ffa); return rom;
}
async function synthetic() {
  const log = [], ctx = await browser.newContext({viewport: {width: 1500, height: 1100}}), p = await boot(ctx, 'synthetic', log), rom = chrRamCart(), sha = hash(rom);
  const file = path.join(require('node:os').tmpdir(), 'slice0c-synthetic-' + sha.slice(0, 8) + '.nes'); fs.writeFileSync(file, rom);
  const made = await p.evaluate(async ([rom, sha]) => { const s = Forge.services, bytes = Uint8Array.from(rom);
    const scene = (id, source) => makeScene({id, name: id, sceneType: 'static', scrollDir: 'none', gravity: 0, captureMeta: {cadPort: {version: 1, definition: 'synthetic/fixture', screen: 0, page: id === 'own' ? 0 : 1, sourceSha256: source}}});
    const empty = await s.ROMProject.create(bytes, 'synthetic.nes'), withScenes = await s.ROMProject.create(bytes, 'synthetic.nes', {recovered: [scene('own', sha), scene('other', 'f'.repeat(64))]});
    s.ROMProject.validate(withScenes, {build: true}); const viaInvestigation = await s.InvestigationProject.create(bytes, 'synthetic.nes'), inv = await s.RecoveryLedger.inventory(sha, {bytes});
    return {empty: empty.scenes.map(x => x.captureMeta?.mode || x.id), withScenes: withScenes.scenes.map(x => x.id), preserved: withScenes.importedRom.length > 0 && withScenes.nativeGame.sourceSha256 === sha, viaInvestigation: viaInvestigation.scenes.map(x => x.captureMeta?.mode || x.id),
      inventory: {evidence: inv.evidence, translated: inv.translated, frames: inv.frames.total, states: [...new Set(inv.categories.map(c => c.state))], chrRam: inv.cartridge?.chrRam}}; }, [Array.from(rom), sha]);
  await check('synthetic: a prepared ROM project keeps the empty scratchpad only when nothing is recovered', () => {
    assert.deepEqual(made.empty, ['source-scratchpad']); assert.deepEqual(made.viaInvestigation, ['source-scratchpad'], 'an empty library prepares the scratchpad as before');
    assert.deepEqual(made.withScenes, ['own'], 'this cartridge\'s recovered scene joins; another cartridge\'s does not; no scratchpad'); assert.ok(made.preserved, 'the original bytes and their SHA-256 are kept'); });
  await check('synthetic: the recovery inventory of an unknown cartridge reports nothing recovered', () => {
    const i = made.inventory; assert.equal(i.evidence.runs, 0); assert.equal(i.evidence.frames, 0); assert.equal(i.evidence.editablePages, 0); assert.equal(i.translated, null); assert.deepEqual(i.states, ['unresolved']); assert.equal(i.chrRam, true); });
  await importFile(p, file, {registered: false});
  const ui = await section(p), opened = await openRomProject(p);
  await check('synthetic: the intake shows the recovery section and opens the prepared ROM project in place', () => {
    assert.match(ui.evidenceText, /No earlier recovery for this cartridge/); for (const id of ['importRecover-quick', 'importRecover-standard', 'importRecover-deep', 'importRecoveryOpenProject']) assert.ok(ui.buttons.some(b => b.startsWith(id)), id);
    assert.ok(ui.buttons.includes('importRecover-quick'), 'Quick is enabled in the standalone build'); assert.equal(opened.scratchpad, true); assert.equal(opened.sourceSha256, sha); assert.ok(opened.importedRomBytes > 0); assert.equal(opened.panelOpen, true, 'the intake stays open');
    return {buttons: ui.buttons}; });
  await check('synthetic: no console errors', () => assert.deepEqual(log.filter(c => c.type !== 'warning'), []));
  fs.rmSync(file, {force: true}); await ctx.close();
}

// ---------- part 2: cartridges ----------
async function workflow(file, shots) {
  const log = [], r = {cartridge: path.basename(file), sha256: hash(fs.readFileSync(file)), steps: {}}; if (shots) fs.mkdirSync(shots, {recursive: true});
  const ctx = await browser.newContext({viewport: {width: 1600, height: 1200}});
  // progress for the runner (QA/verify.py stops a suite that prints nothing for 300 s); a recovery run takes up to 180 s
  let stage = 'import', t0 = Date.now(); const say = st => { stage = st; console.log('  ' + r.cartridge + ': ' + st); }, beat = setInterval(() => console.log('  ' + r.cartridge + ': ' + stage + ' (' + Math.round((Date.now() - t0) / 1000) + ' s)'), 60000);
  try {
    const p = await boot(ctx, 'editor', log);
    say('import');await importFile(p, file); await shoot(p, shots, '01-import'); r.steps.import = await section(p);
    say('Quick recovery');r.steps.recover = await recover(p, 'quick', shots, '02-recover');
    say('open the ROM project');
    const opened = await openRomProject(p); let viaPart = null;
    if (!opened.recovered) { const part = await p.$('#importRecoveryOpen-0'); if (part) { await p.evaluate(() => document.getElementById('projectGatewayRecovery').scrollIntoView()); await part.click(); await p.waitForFunction(() => S.scenes.some(s => s.captureMeta?.cadPort), null, {timeout: 60000}); viaPart = await project(p); } }
    const canvas = await p.evaluate(() => { if (typeof switchTab === 'function') switchTab('scene'); const i = S.scenes.findIndex(s => s.captureMeta?.cadPort); if (i >= 0) switchScene(i); render(); const c = document.getElementById('cv'), d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data, set = new Set(); for (let k = 0; k < d.length; k += 4 * 9) set.add(d[k] << 16 | d[k + 1] << 8 | d[k + 2]); return set.size; });
    await shoot(p, shots, '03-opened'); r.steps.open = {opened, viaPart, canvasColours: canvas};
    const edit = await paint(p, 'first-recovered', 6, 6, 1);say('reimport');
    const p2 = await boot(ctx, 'second tab', log); await importFile(p2, file); await shoot(p2, shots, '04-reimport-new-tab'); const again = await section(p2); await p2.close();
    await importFile(p, file); await shoot(p, shots, '05-reimport-same-tab'); const same = await section(p);
    r.steps.reimport = {newTab: again, sameTab: same};
    say('continued recovery');const before = await project(p), cont = await recover(p, 'quick', shots, '06-continue'), after = await project(p), kept = await editKept(p, edit);
    let addNew = null; const add = await p.$('#importRecoveryAddNew');
    if (add && !(await add.isDisabled())) { await add.click(); await p.waitForFunction(() => /recovered scene|No recovered scenes/.test(Forge.services.ImportRecoveryUI.getState().message || ''), null, {timeout: 120000}); addNew = {message: await p.evaluate(() => Forge.services.ImportRecoveryUI.getState().message), project: await project(p), editKept: await editKept(p, edit)}; }
    r.steps.continue = {edit, before, after, editKept: kept, message: cont.message, addNew};
    const parts = await p.$$('#importRecovery button[id^="importRecoveryOpen-"]');
    if (parts.length > 1) { say('add recovered scenes to a project that lacks them');await p.evaluate(() => document.getElementById('projectGatewayRecovery').scrollIntoView()); await parts[0].click(); await p.waitForFunction(() => /^Opened /.test(Forge.services.ImportRecoveryUI.getState().message || ''), null, {timeout: 60000});
      const partScenes = (await project(p)).scenes, e2 = await paint(p, 'first', 9, 9, 3);
      await p.evaluate(() => document.getElementById('projectGatewayRecovery').scrollIntoView()); await p.click('#importRecoveryAddNew');
      await p.waitForFunction(() => /recovered scene|No recovered scenes/.test(Forge.services.ImportRecoveryUI.getState().message || ''), null, {timeout: 120000}); await shoot(p, shots, '07-merged');
      const merged = await project(p), message = await p.evaluate(() => Forge.services.ImportRecoveryUI.getState().message), kept2 = await editKept(p, e2), undo = await p.evaluate(async () => { const u = await Forge.commands.run('project.undo'); return {ok: u.ok, scenes: S.scenes.length}; });
      r.steps.merge = {partScenes, edit: e2, merged, message, editKept: kept2, undo}; }
    r.console = log; r.consoleErrors = log.filter(c => c.type !== 'warning'); return r;
  } finally { clearInterval(beat); await ctx.close(); }
}
const GAMES = [{match: /^Battletoads \(U\)\.nes$/i, runtime: true}, {match: /^Mega Man \(U\)\.nes$/i, runtime: false}, {match: /^Castlevania \(U\) \(PRG 0\)\.nes$/i, runtime: false}];
function judge(g, r) {
  const s = r.steps, imp = s.import;
  assert.ok(imp.translated.length, 'translated layouts in the inventory'); assert.ok(imp.buttons.includes('importRecover-quick'), 'Quick enabled');
  if (g.runtime) { assert.ok(imp.missingRuntimeGraphics.length > 0 && /Missing runtime graphics/.test(imp.missingText || ''), 'missing runtime graphics named'); assert.equal(imp.evidence.editablePages, 0); }
  else assert.ok(imp.evidence.editablePages > 0, 'pages editable from the cartridge\'s own graphics');
  assert.match(s.recover.message, /^Continue Recovery: .*(New: |Nothing new)/); assert.match(s.recover.evidenceText, /Recognized: earlier recovery evidence/);
  if (g.runtime) { assert.ok(s.recover.evidence.capturedPages > 0, 'pages with captured graphics after recovery'); assert.match(s.recover.message, /new editable translated page/); }
  const o = s.open.viaPart || s.open.opened; assert.ok(o.recovered > 0, 'recovered editable scenes open'); assert.ok(s.open.canvasColours > 8, 'the scene draws graphics');
  assert.equal(s.open.opened.scratchpad, false, 'no unresolved scratchpad'); assert.equal(s.open.opened.sourceSha256, r.sha256); assert.ok(s.open.opened.importedRomBytes > 0, 'original bytes preserved');
  for (const t of [s.reimport.newTab, s.reimport.sameTab]) { assert.match(t.evidenceText, /Recognized: earlier recovery evidence/); assert.ok(t.evidence.runs >= 1 && t.evidence.frames > 0); }
  assert.ok(s.continue.edit.byMouse, 'the mouse edit painted'); assert.ok(s.continue.editKept, 'the edit stays after continued recovery'); assert.equal(s.continue.after.scenes, s.continue.before.scenes, 'recovery does not change the open project');
  if (s.continue.addNew) assert.ok(s.continue.addNew.editKept, 'the edit stays after adding recovered scenes');
  if (s.merge) { assert.ok(s.merge.merged.scenes > s.merge.partScenes, 'missing recovered scenes were added'); assert.ok(s.merge.editKept, 'the edited scene was not replaced'); assert.ok(s.merge.undo.ok && s.merge.undo.scenes === s.merge.partScenes, 'one undo step'); }
  assert.deepEqual(r.consoleErrors, [], 'console errors');
  return {translated: s.recover.translated.map(d => d.id.split('/').pop() + ':' + d.state + ':' + d.editablePages), frames: s.recover.frames, opened: o.recovered + ' recovered scenes', merge: s.merge ? s.merge.partScenes + ' -> ' + s.merge.merged.scenes : null};
}
(async () => {
  browser = await chromium.launch();
  await synthetic();
  const runs = [];
  if (carts && fs.existsSync(carts)) {
    const files = fs.readdirSync(carts);
    for (const g of GAMES) {
      const file = files.find(f => g.match.test(f)); if (!file) { console.log('SKIP', g.match.source, '(not in the cartridge folder)'); continue; }
      let r = null;
      await check('cartridge ' + file + ': import, missing, recover, inventory, open, reimport recognized, continued recovery keeps edits', async () => {
        const shots = evidence ? path.join(evidence, file.replace(/\.nes$/i, '').replace(/[^A-Za-z0-9]+/g, '-')) : null;
        try { r = await workflow(path.join(carts, file), shots); }
        catch (e) { if (!SAFETY_STOP.test(String(e && e.message || e))) throw e; console.log('  ' + file + ': a frame went over the emulator\'s 200 ms safety stop; retrying once in a fresh profile'); r = await workflow(path.join(carts, file), shots); r.retried = {reason: 'frame safety stop', firstAttempt: String(e.message || e).slice(0, 300)}; }
        return judge(g, r); });
      if (r) runs.push(r);
    }
  }
  await browser.close();
  const failed = results.filter(r => !r.ok);
  const report = {suite: 'import-recovery', editorSha256: hash(fs.readFileSync(editor)), passed: failed.length === 0, total: results.length, checksPassed: results.length - failed.length, results, cartridges: runs};
  if (out) fs.writeFileSync(out, JSON.stringify(report, null, 1) + '\n');
  console.log((failed.length ? 'FAILED ' : 'PASSED ') + (results.length - failed.length) + '/' + results.length);
  process.exit(failed.length ? 1 : 0);
})().catch(e => { console.error(e); process.exit(2); });

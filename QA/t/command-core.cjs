'use strict';
// Forge.commands (UI-agnostic command core) on repository inputs only: schema and argument checking,
// project load/replace/save through ProjectStore, editability levels, build check vs build ROM,
// emulator + input path shared by every adapter, events, and the command-line adapter.
const fs = require('node:fs'), path = require('node:path'), assert = require('node:assert/strict'), crypto = require('node:crypto');
const {execFileSync} = require('node:child_process');
const {loadForge} = require('./u/harness.cjs');
const createWorkspace = require('../../app/src/core/workspace.js');
const root = path.resolve(__dirname, '../..'), editor = path.resolve(process.argv[2] || path.join(root, 'NES_Forge.html')), output = process.argv[3];
const report = {editorSha256: crypto.createHash('sha256').update(fs.readFileSync(editor)).digest('hex'), checks: []};
const h = loadForge(editor);
for (const k of ['DecompressionStream', 'Blob', 'Response', 'ReadableStream', 'TextDecoder', 'TextEncoder', 'atob', 'btoa']) if (!h.context[k]) h.context[k] = globalThis[k];
if (!h.context.crypto || !h.context.crypto.subtle) h.context.crypto = crypto.webcrypto;
h.context.setTimeout = (fn, ms, ...a) => setTimeout(fn, 0, ...a); // intake yields with timers; the harness stubs them
const R = async (name, args) => { h.context.__a = args === undefined ? null : args; return JSON.parse(JSON.stringify(await h.run(`Forge.commands.run(${JSON.stringify(name)},__a)`, 600000))); };
const checks = [];
const check = (name, fn) => checks.push([name, fn]);
const example = fs.readFileSync(path.join(root, 'Examples/TwoStages.nesforge.json'), 'utf8');

check('Command list publishes schemas for every group', async () => {
  const r = await R('commands.list'); assert.ok(r.ok);
  const names = r.result.map(c => c.name);
  for (const n of ['project.load', 'project.replace', 'resources.list', 'resources.inspect', 'build.check', 'build.rom', 'build.changes', 'writer.prepare', 'emulator.frames', 'input.set', 'pack.open'])
    assert.ok(names.includes(n), 'missing ' + n);
  const d = (await R('commands.describe', {name: 'resources.list'})).result;
  assert.equal(d.args.level.enum.join(','), 'build,native,copy,reference,unknown');
});
check('Arguments are checked before anything runs', async () => {
  const unknown = await R('resources.list', {nope: 1}); assert.equal(unknown.ok, false); assert.match(unknown.error.message, /Unknown argument "nope"/);
  const missing = await R('project.load', {}); assert.equal(missing.ok, false); assert.match(missing.error.message, /Missing argument "json"/);
  const missingCmd = await R('no.such'); assert.equal(missingCmd.ok, false);
});
check('The workspace routes detached builds and cartridges without NES state', () => {
  const core = createWorkspace();
  const rom = Uint8Array.of(11, 22, 33);
  let opened;
  const adapter = {
    id: 'test', title: 'Test hardware', extension: '.bin',
    project: {
      matches: value => value?.format === 'TestProject',
      open: value => { opened = value; },
      save: () => JSON.stringify(opened)
    },
    build: {
      compile: ({project}) => ({rom, source: project}),
      commit: () => assert.fail('A detached build must remain detached')
    },
    cartridge: {
      matches: bytes => bytes[0] === 11,
      inspect: bytes => ({length: bytes.length}),
      load: bytes => bytes.length
    }
  };
  core.register(adapter);
  const project = {format: 'TestProject'};
  core.openProject({project});
  assert.equal(core.saveProject('test'), JSON.stringify(project));
  assert.equal(core.build({project}).rom, rom);
  assert.deepEqual(core.inspectCartridge({bytes: rom}), {length: 3});
  assert.equal(core.loadCartridge({bytes: rom}), 3);
  assert.throws(() => core.build({project, commit: true}), /detached build/);
  assert.throws(() => core.build({target: 'snes'}), /unavailable/);
  assert.throws(() => core.register(adapter), /duplicate/);
});
check('Project load, info and save go through ProjectStore', async () => {
  assert.ok((await R('project.load', {json: example})).ok);
  const info = (await R('project.info')).result;
  assert.equal(info.kind, 'author'); assert.equal(info.counts.worlds, 3);
  const saved = JSON.parse((await R('project.save')).result.json);
  assert.equal(saved.projectName, info.name);
});
check('Authored project: every resource is build or reference level', async () => {
  const l = (await R('resources.list', {limit: 5000})).result;
  assert.ok(l.total > 50);
  assert.deepEqual(Object.keys(l.counts).filter(k => !['build', 'reference'].includes(k)), []);
  const scene = l.items.find(i => i.type === 'scene');
  const detail = (await R('resources.inspect', {key: scene.key})).result;
  assert.equal(detail.key, scene.key); assert.ok(Array.isArray(detail.usedBy));
});
check('Build check and build ROM agree; no native ownership on authored projects', async () => {
  const c = (await R('build.check')).result, b = (await R('build.rom')).result;
  assert.equal(c.sha256, b.sha256); assert.equal(c.bytes, b.bytes);
  const rom = Buffer.from(b.base64, 'base64');
  assert.equal(crypto.createHash('sha256').update(rom).digest('hex'), b.sha256);
  assert.equal(rom.subarray(0, 4).toString('latin1'), 'NES\x1a');
  assert.equal((await R('writer.list')).result.ownership, null);
});
check('A refused cartridge load reports failure and retains the running source', async () => {
  assert.ok((await R('project.load', {json: example})).ok);
  assert.ok((await R('emulator.loadBuilt')).ok);
  const before = h.run('emu.lastBuiltRom');
  const refused = await R('emulator.load', {bytes: [1, 2, 3]});
  assert.equal(refused.ok, false);
  assert.match(refused.error.message, /valid iNES/);
  assert.equal(h.run('emu.lastBuiltRom'), before);
  const keys = await R('input.set', {buttons: {right: true, invalid: true}});
  assert.equal(keys.ok, false);
  assert.ok(!(await R('input.set', {buttons: {}})).result.held.includes('right'));
});
check('Scripted edit is one committed change and is reported by build.changes', async () => {
  const p = JSON.parse((await R('project.save')).result.json);
  p.scenes[0].name = 'Renamed by command test';
  assert.ok((await R('project.replace', {json: JSON.stringify(p), intent: 'test'})).ok);
  const ch = (await R('build.changes')).result.changes;
  assert.ok(ch.some(c => c.type === 'scene' && c.id === p.scenes[0].id && c.change === 'edited'), JSON.stringify(ch));
  assert.ok((await R('build.check')).ok);
  assert.deepEqual((await R('build.changes')).result.changes, [], 'a passing check becomes the new buildable state');
});
check('Command edits are one Undo step; Undo and Redo are commands too', async () => {
  assert.ok((await R('project.load', {json: example})).ok);
  const p = JSON.parse((await R('project.save')).result.json), before = p.scenes[0].name;
  p.scenes[0].name = 'Undo test';
  assert.ok((await R('project.replace', {json: JSON.stringify(p), intent: 'undo-test'})).ok);
  const name = async () => JSON.parse((await R('project.save')).result.json).scenes[0].name;
  assert.equal(await name(), 'Undo test');
  assert.ok((await R('project.undo')).ok); assert.equal(await name(), before);
  assert.ok((await R('project.redo')).ok); assert.equal(await name(), 'Undo test');
});
check('Emulator and input: the same button path moves the player', async () => {
  const run = async right => {
    await R('project.load', {json: example}); assert.ok((await R('emulator.loadBuilt')).ok);
    await R('emulator.frames', {count: 120});
    await R('input.set', {buttons: {right}});
    await R('emulator.frames', {count: 60});
    await R('input.set', {buttons: {right: false}});
    return Buffer.from((await R('emulator.screen')).result.base64, 'base64');
  };
  const still = await run(false), moved = await run(true);
  let differ = 0; for (let i = 0; i < still.length; i += 4) if (still[i] !== moved[i] || still[i + 1] !== moved[i + 1] || still[i + 2] !== moved[i + 2]) differ++;
  assert.ok(differ > 20, 'holding Right changed ' + differ + ' pixels');
});
check('ROM intake and import through commands (authored test cartridge)', async () => {
  const rom = new Uint8Array(fs.readFileSync(path.join(root, 'QA/r/game.nes')));
  const i = await R('rom.inspect', {bytes: rom, name: 'game.nes'}); assert.ok(i.ok, JSON.stringify(i.error));
  assert.equal(i.result.kind, 'rom'); assert.equal(i.result.source.sha256, crypto.createHash('sha256').update(rom).digest('hex'));
  assert.ok(i.result.rows.length > 0 && i.result.rows.every(r => r.resource && r.inspect !== undefined));
  const imp = await R('rom.import', {bytes: rom, name: 'game.nes'}); assert.ok(imp.ok, JSON.stringify(imp.error));
  const info = (await R('project.info')).result; assert.ok(info.counts.scenes >= 1);
  const list = (await R('resources.list', {limit: 1})).result; assert.ok(list.total > 0);
  assert.deepEqual((await R('build.changes')).result.changes, [], 'import is the buildable baseline');
  // A preserved-source (inspection) import refuses edits at build, so nothing in it may be labelled BUILD.
  if (info.kind !== 'author') assert.equal((await R('resources.list', {level: 'build', limit: 1})).result.total, 0, 'no BUILD level on a ' + info.kind + ' project');
});
check('Events reach subscribers from every adapter', async () => {
  h.run('globalThis.__events=[];globalThis.__off=Forge.commands.subscribe(e=>__events.push(e))');
  h.run("Forge.commands.registerAdapter({id:'qa-touch',kind:'touch',title:'QA touch'})");
  await h.run("Forge.commands.run('project.info',null,{adapter:'qa-touch'})");
  const events = JSON.parse(JSON.stringify(h.run('__events')));h.run('__off()');
  assert.ok(events.some(e => e.type === 'command' && e.name === 'project.info' && e.adapter === 'qa-touch' && e.ok));
  assert.ok(JSON.parse(JSON.stringify(h.run('Forge.commands.adapters()'))).some(a => a.id === 'qa-touch' && a.kind === 'touch'));
});
check('Command line adapter runs the same commands', async () => {
  const out = execFileSync(process.execPath, [path.join(root, 'tools/forge-cli.cjs'), '--forge', editor, 'run', 'project.load',
    JSON.stringify({json: '@text:' + path.join(root, 'Examples/TwoStages.nesforge.json')}), 'build.check'], {encoding: 'utf8'});
  const lines = out.trim().split('\n').map(l => JSON.parse(l));
  assert.equal(lines.length, 2); assert.ok(lines.every(l => l.ok));
  assert.equal(lines[1].result.sha256.length, 64);
});

(async () => {
  for (const [name, fn] of checks) { try { await fn(); report.checks.push({name, passed: true}); } catch (e) { report.checks.push({name, passed: false, error: String(e.message).slice(0, 500)}); } }
  report.passed = report.checks.every(c => c.passed);
  for (const c of report.checks) console.log((c.passed ? 'PASS ' : 'FAIL ') + c.name + (c.error ? ': ' + c.error : ''));
  if (output) fs.writeFileSync(output, JSON.stringify(report, null, 2) + '\n');
  process.exitCode = report.passed ? 0 : 1;
})();

#!/usr/bin/env node
'use strict';
/*
 NES Forge Agent Lab · background capture worker (v0.5.0)

 Investigates a ROM while the developer keeps working in Forge. It runs Forge's own emulator in an isolated headless
 Chromium (its own process and profile: nothing is shared with an open Forge window), follows a capture plan, and
 writes synchronized frame-evidence records (NESForgeFrameEvidence) with screenshots, hashes, CHR associations,
 sprites, CPU/PPU/APU state and code locations. Results are imported into Forge's library from Forge itself.

   node capture_worker.cjs serve   --root DIR --forge NES_Forge.html [--port 8787]   queue + worker + local API
   node capture_worker.cjs run     --root DIR --forge NES_Forge.html [--once]        worker only (no API)
   node capture_worker.cjs enqueue --root DIR --rom game.nes [--plan generic|profile|plan.json] [--verify cold]
   node capture_worker.cjs status  --root DIR
   node capture_worker.cjs pause|resume|cancel --root DIR --job ID
   node capture_worker.cjs pair    --root DIR                                         a new pairing code for Forge
   node capture_worker.cjs clients --root DIR [--revoke CLIENT]                       paired Forge clients

 Queue: DIR/jobs/<id>/job.json, one file per job, written atomically. States: queued, running, paused, completed,
 failed, interrupted, cancelled. A job left "running" by a worker that is gone becomes "interrupted" and resumes at its
 first unfinished target; finished targets are never redone. Pause takes effect at a target boundary. Exploration polls for cancellation.
 Checkpoints: DIR/checkpoints/<key>/ where key = SHA-256 of ROM SHA-256, editor SHA-256 (the emulator build),
 mapper configuration and the boot plan. A boot checkpoint is used only after it restored to exactly the state it was
 saved from (evidence digest), and, when first created, after a cold boot reproduced that same state. Target
 checkpoints skip a target's restart sequence on later runs and are checked against the digest recorded with them.
 Limits: one job at a time, lowered CPU priority, a time limit per job, frame limits per target from the plan.
 Private: ROM copies, records and screenshots stay under DIR. DIR must not be inside a Git working tree.
 The local API listens on 127.0.0.1 only. Forge pairs once with a single-use code printed at start and then signs every
 request with a key it cannot export (see "the local API" below and docs/architecture/AGENT_LAB_SECURITY.md).
 Scripts use the admin token in DIR/token (mode 0600), which browsers cannot use.
*/
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), crypto = require('node:crypto'), zlib = require('node:zlib'), http = require('node:http');
const {performance} = require('node:perf_hooks');
const SHA256 = /^[0-9a-f]{64}$/;
const sha = b => crypto.createHash('sha256').update(b).digest('hex');
const STATES = ['queued', 'running', 'paused', 'completed', 'failed', 'interrupted', 'cancelled'];
const args = process.argv.slice(2), command = args[0];
const opt = name => { const i = args.indexOf('--' + name); return i > 0 ? args[i + 1] : undefined; };
const flag = name => args.includes('--' + name);
const now = () => new Date().toISOString();
const log = (...a) => console.log('[agent-lab ' + new Date().toISOString().slice(11, 19) + ']', ...a);

// ---------- storage ----------
function writeAtomic(file, data, mode) { fs.mkdirSync(path.dirname(file), {recursive: true, mode: 0o700}); const tmp = file + '.' + process.pid + '.tmp'; fs.writeFileSync(tmp, data, mode ? {mode} : undefined); fs.renameSync(tmp, file); }
const readJson = file => JSON.parse(fs.readFileSync(file, 'utf8'));
function insideGit(dir) { let d = path.resolve(dir); for (;;) { if (fs.existsSync(path.join(d, '.git'))) return d; const up = path.dirname(d); if (up === d) return null; d = up; } }
function openRoot(dir) {
  if (!dir) throw Error('give --root DIR (a private folder outside any Git checkout)');
  const root = path.resolve(dir), git = insideGit(root);
  if (git && !flag('allow-git')) throw Error('refusing a private output folder inside the Git working tree ' + git);
  // ROM copies, checkpoints and secrets: the folder and its subfolders are for the user only (0700 where supported)
  const created = !fs.existsSync(root);
  for (const sub of ['jobs', 'roms', 'checkpoints']) { fs.mkdirSync(path.join(root, sub), {recursive: true, mode: 0o700}); try { fs.chmodSync(path.join(root, sub), 0o700); } catch (_) {} }
  if (created) try { fs.chmodSync(root, 0o700); } catch (_) { /* Windows: the user folder's ACLs apply */ }
  else if (process.platform !== 'win32' && (fs.statSync(root).mode & 0o077)) log('note: ' + root + ' is readable by other users; its subfolders and secret files are not');
  return root;
}
const jobDir = (root, id) => path.join(root, 'jobs', id);
const jobFile = (root, id) => path.join(jobDir(root, id), 'job.json');
const loadJob = (root, id) => readJson(jobFile(root, id));
const waitLock = new Int32Array(new SharedArrayBuffer(4));
function withStore(root, fn) {
  // The interpreter and CLI may update the queue from different processes. Hold this lock only for
  // synchronous read/modify/write operations. Publish the owner atomically so a crash leaves its PID.
  const lock = path.join(root, 'queue.lock'), owner = {pid: process.pid, token: crypto.randomUUID()};
  const ticket = lock + '.' + owner.token, deadline = performance.now() + 3000;
  fs.writeFileSync(ticket, JSON.stringify(owner), {mode: 0o600});
  try {
    for (;;) {
      try { fs.linkSync(ticket, lock); break; }
      catch (error) { if (error.code !== 'EEXIST') throw error; }
      const current = readOptional(lock);
      if (current && !pidAlive(current.pid)) {
        // Only one process attempts to remove a particular abandoned owner's lock.
        const reap = lock + '.reap.' + current.token;
        let claim;
        try { claim = fs.openSync(reap, 'wx', 0o600); }
        catch (error) { if (error.code !== 'EEXIST') throw error; }
        if (claim !== undefined) {
          try {
            if (readOptional(lock)?.token === current.token) {
              fs.unlinkSync(lock);
              fs.rmSync(lock + '.' + current.token, {force: true});
            }
          }
          finally { fs.closeSync(claim); fs.unlinkSync(reap); }
        }
      }
      if (performance.now() >= deadline) throw Error('the worker queue is busy; retry the request');
      Atomics.wait(waitLock, 0, 0, 10);
    }
    try { return fn(); } finally { fs.unlinkSync(lock); }
  } finally { fs.unlinkSync(ticket); }
}
function readOptional(file) {
  try { return readJson(file); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}
function publishProgress(root, job) {
  return withStore(root, () => {
    const control = loadJob(root, job.id).control;
    if (control) job.control = control;
    else delete job.control;
    return saveJob(root, job);
  });
}
function saveJob(root, job) { job.updated = now(); writeAtomic(jobFile(root, job.id), JSON.stringify(job, null, 1), 0o600); return job; }
function listJobs(root) { return fs.readdirSync(path.join(root, 'jobs')).filter(id => fs.existsSync(jobFile(root, id))).map(id => loadJob(root, id)).sort((a, b) => a.created.localeCompare(b.created)); }
function pidAlive(pid) { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } }

// ---------- ROM identity and compatibility (nothing is repaired) ----------
function inspectRom(bytes) {
  const items = [];
  if (bytes.length < 16 || bytes[0] !== 0x4e || bytes[1] !== 0x45 || bytes[2] !== 0x53 || bytes[3] !== 0x1a) return {header: null, items: [{kind: 'container', state: 'unsupported', detail: 'not an iNES file'}]};
  const nes2 = (bytes[7] & 0x0c) === 0x08, mapper = (bytes[6] >> 4) | (bytes[7] & 0xf0), tail = [...bytes.subarray(8, 16)];
  const header = {format: nes2 ? 'NES 2.0' : 'iNES', mapperFromHeader: mapper, prgBytes: bytes[4] * 16384, chrBytes: bytes[5] * 8192, trainer: !!(bytes[6] & 4), headerSha256: sha(bytes.subarray(0, 16))};
  if (!nes2 && tail.slice(3).some(b => b !== 0)) {
    const text = Buffer.from(bytes.subarray(7, 16)).toString('latin1').replace(/[^\x20-\x7e]/g, '.'), fromByte6 = bytes[6] >> 4;
    // junk in bytes 11-15 matters only when byte 7 carries it too: byte 7 holds the mapper's upper half
    if (bytes[7] === 0) items.push({kind: 'header', state: 'junk in unused bytes', resolved: true, detail: 'iNES bytes 11-15 are not zero (' + text + '); byte 7 is 0, so the mapper (' + mapper + ') comes from byte 6 alone and is not affected. Nothing repaired.'});
    else items.push({kind: 'header', state: 'damaged header suspected', detail: 'iNES bytes 11-15 are not zero (' + text + ') and byte 7 is not zero: the mapper read with byte 7 is ' + mapper + ', from byte 6 alone it would be ' + fromByte6 + '. Not repaired.'});
  }
  return {header, items};
}

// ---------- plans ----------
const PLAN_DIR = path.join(__dirname, 'plans');
// AL-REC-01: a continuation plan for incremental recovery. It names the exploration archive it starts from (the states
// and signatures earlier explore targets left), so identical work is still recognised as identical, and a ROM that
// was investigated before gets a new plan as soon as there is something new to start from.
function archivePaths(root, romSha) { const d = path.join(root, 'archives'); return {dir: d, archive: path.join(d, romSha + '.archive.json'), known: path.join(d, romSha + '.known.json')}; }
function continuePlan(root, romSha, {mode = 'continue', frames = 20000, wallMs = 300000} = {}) {
  const a = archivePaths(root, romSha);
  const from = latestArchive(root, romSha)?.receipt.checkpoint.outputArchiveSha256 ??
    (fs.existsSync(a.archive) ? sha(fs.readFileSync(a.archive)) : null);
  return {format: 'NESForgeCapturePlan', version: 1, name: (mode === 'deep' ? 'Deep recovery' : 'Continue recovery') + (from ? ' (from archive ' + from.slice(0, 12) + ')' : ' (first run)'), profile: null, match: {any: true},
    method: 'Novelty-driven exploration (Forge RecoveryExplorer) from the states earlier runs left; records what is new: layout blocks, CHR tiles or banks, palettes, sprite patterns.',
    boot: {frames: 60, inputs: []}, targets: [{label: mode === 'deep' ? 'deep recovery' : 'continue recovery', explore: {budget: {frames, wallMs, observations: mode === 'deep' ? 400 : 150}, mode, from}}]};
}
function choosePlan(spec, romSha) {
  if (spec && spec !== 'generic' && spec !== 'profile') { const p = readJson(path.resolve(spec)); return {plan: p, source: 'file ' + path.basename(spec)}; }
  if (spec !== 'generic') for (const f of fs.readdirSync(PLAN_DIR).filter(f => f.endsWith('.json'))) { const p = readJson(path.join(PLAN_DIR, f)); if (p.match?.sha256?.includes(romSha)) return {plan: p, source: 'profile ' + f}; }
  if (spec === 'profile') throw Error('no profile plan matches this ROM; use the generic plan');
  return {plan: readJson(path.join(PLAN_DIR, 'generic.json')), source: 'generic.json'};
}
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
function fields(value, allowed, label) {
  if (!object(value)) throw Error(label + ' must be an object');
  for (const key of Object.keys(value)) if (!allowed.includes(key)) throw Error(label + ' has unsupported field: ' + key);
}
function bounded(value, min, max, label) {
  if (!Number.isInteger(value) || value < min || value > max) throw Error(label + ' is outside its limits (' + min + '–' + max + ' integers)');
}
function optionalInt(value, min, max, label) {
  if (value !== undefined) bounded(value, min, max, label);
}
function buttons(value) {
  fields(value, ['a','b','select','start','up','down','left','right'], 'buttons');
  if (Object.values(value).some(v => typeof v !== 'boolean')) throw Error('button values must be boolean');
}
function ram(value) {
  if (!object(value)) throw Error('RAM writes must be an address-to-byte object');
  for (const [address, byte] of Object.entries(value)) {
    if (!/^\d+$/.test(address)) throw Error('RAM address must be decimal');
    bounded(Number(address), 0, 2047, 'RAM address');
    bounded(byte, 0, 255, 'RAM byte');
  }
}
function list(value, label, check) {
  if (!Array.isArray(value) || value.length > 512) throw Error(label + ' must be an array of up to 512 items');
  value.forEach(check);
}
function inputs(value) {
  list(value, 'inputs', span => {
    fields(span, ['from','to','buttons','ram'], 'input span');
    bounded(span.from, 0, 36000, 'input start');
    bounded(span.to, span.from, 36000, 'input end');
    if (span.buttons !== undefined) buttons(span.buttons);
    if (span.ram !== undefined) ram(span.ram);
  });
}
function conditions(value, allowVram) {
  list(value, 'conditions', condition => {
    fields(condition, allowVram ? ['address','vram','equals','min','max'] : ['address','equals','min','max'], 'condition');
    if ((condition.address === undefined) === (condition.vram === undefined)) throw Error('a condition needs one address or VRAM offset');
    bounded(condition.address ?? condition.vram, 0, 2047, 'condition address');
    if (!['equals','min','max'].some(key => condition[key] !== undefined)) throw Error('a condition needs a comparison');
    for (const key of ['equals','min','max']) optionalInt(condition[key], 0, 255, 'condition ' + key);
  });
}
const EXPLORE_LIMITS = {frames: 200000, wallMs: 3600000, observations: 1000, cells: 1200, stateBytes: 48 * 1024 * 1024, stall: 1000};
function validatePlan(plan, romSha) {
  if (!plan || plan.format !== 'NESForgeCapturePlan' || plan.version !== 1) throw Error('not a capture plan (NESForgeCapturePlan v1)');
  fields(plan, ['format','version','name','profile','match','method','boot','targets'], 'plan');
  for (const key of ['name','method']) if (plan[key] !== undefined && typeof plan[key] !== 'string') throw Error('plan ' + key + ' must be text');
  if (plan.profile != null && typeof plan.profile !== 'string') throw Error('plan profile must be text or null');
  if (plan.match !== undefined) {
    fields(plan.match, ['any','sha256'], 'plan match');
    if (plan.match.any !== undefined && typeof plan.match.any !== 'boolean') throw Error('plan match.any must be boolean');
    if (plan.match.sha256 !== undefined) {
      list(plan.match.sha256, 'plan cartridge hashes', value => {
        if (typeof value !== 'string' || !SHA256.test(value)) throw Error('plan cartridge match requires a SHA-256');
      });
      if (romSha && !plan.match.sha256.includes(romSha)) throw Error('plan does not match the cartridge SHA-256');
    }
  }
  if (!Array.isArray(plan.targets) || !plan.targets.length || plan.targets.length > 512) throw Error('a plan needs 1-512 targets');
  if (plan.boot !== undefined) {
    fields(plan.boot, ['frames','inputs','pressUntil'], 'boot');
    optionalInt(plan.boot.frames, 0, 36000, 'boot frame count');
    if (plan.boot.inputs !== undefined) inputs(plan.boot.inputs);
    if (plan.boot.pressUntil !== undefined) {
      const press = plan.boot.pressUntil;
      fields(press, ['buttons','every','hold','conditions','maxFrames','after'], 'boot pressUntil');
      buttons(press.buttons);
      optionalInt(press.every, 1, 36000, 'press interval');
      optionalInt(press.hold, 0, press.every ?? 30, 'press duration');
      optionalInt(press.maxFrames, 1, 72000, 'press frame budget');
      optionalInt(press.after, 0, 36000, 'post-boot frame count');
      if (press.conditions !== undefined) conditions(press.conditions, true);
    }
  }
  for (const target of plan.targets) {
    if (target?.explore !== undefined) {
      fields(target, ['label','explore'], 'explore target');
      const explore = target.explore;
      fields(explore, ['budget','seed','mode','from','requireCheckpointSha256'], 'exploration');
      if (explore.mode !== undefined && !['continue','deep'].includes(explore.mode)) throw Error('unknown exploration mode');
      if (explore.from != null && (typeof explore.from !== 'string' || !SHA256.test(explore.from))) throw Error('starting archive digest must be a SHA-256 or null');
      if (explore.requireCheckpointSha256 !== undefined &&
          (typeof explore.requireCheckpointSha256 !== 'string' || !SHA256.test(explore.requireCheckpointSha256) || !explore.from))
        throw Error('a strict continuation needs both archive and checkpoint SHA-256');
      optionalInt(explore.seed, 1, 0xffffffff, 'exploration seed');
      if (explore.budget !== undefined) {
        fields(explore.budget, Object.keys(EXPLORE_LIMITS), 'exploration budget');
        for (const [key, value] of Object.entries(explore.budget)) bounded(value, 1, EXPLORE_LIMITS[key], 'exploration ' + key);
      }
    } else {
      fields(target, ['label','frames','inputs','ram','until','maxFrames'], 'capture target');
      optionalInt(target.frames, 1, 36000, 'capture frame limits');
      optionalInt(target.maxFrames, 1, 72000, 'wait frame limits');
      if (target.inputs !== undefined) inputs(target.inputs);
      if (target.ram !== undefined) ram(target.ram);
      if (target.until !== undefined) conditions(target.until, false);
    }
    if (target.label !== undefined && typeof target.label !== 'string') throw Error('target label must be text');
  }
}

// ---------- jobs ----------
// A ROM already investigated (or being investigated) with the same plan, emulator build and verification is not
// queued again: the existing job is returned. Failed and cancelled jobs do not count.
const investigationKey = (romSha, planSha, editorSha, verify) => sha(JSON.stringify({romSha, planSha, editorSha: editorSha || null, verify}));
function enqueue(root, {romBytes, romName, planSpec, plan: planObject, verify = 'restore', maxJobMs = 30 * 60 * 1000, editorSha = null, requestedBy = null, reason = null, allowDuplicate = false}) {
  const romSha = sha(romBytes), rom = inspectRom(romBytes);
  if (!rom.header) throw Error('not an iNES ROM');
  return withStore(root, () => enqueueJob(root, {romSha, rom, romBytes, romName, planSpec, planObject, verify, maxJobMs, editorSha, requestedBy, reason, allowDuplicate}));
}
function enqueueJob(root, {romSha, rom, romBytes, romName, planSpec, planObject, verify, maxJobMs, editorSha, requestedBy, reason, allowDuplicate}) {
  bounded(maxJobMs, 1, 3600000, 'job time budget');
  const chosen = planObject !== undefined ? {plan: planObject, source: 'supplied'} : (planSpec === 'continue' || planSpec === 'deep') ? {plan: continuePlan(root, romSha, {mode: planSpec}), source: 'generated (' + planSpec + ')'} : choosePlan(planSpec, romSha); validatePlan(chosen.plan, romSha);
  const key = investigationKey(romSha, sha(JSON.stringify(chosen.plan)), editorSha, verify);
  if (!allowDuplicate) { const same = listJobs(root).find(j => j.investigationKey === key && !['failed', 'cancelled'].includes(j.state)); if (same) return {job: same, duplicate: true}; }
  const initial = chosen.plan.targets[0].explore;
  if (initial?.requireCheckpointSha256) {
    const {identity} = readRecoveryCheckpoint(root, {rom: {sha256: romSha}}, editorSha, initial.from);
    requireRecoveryCheckpoint(initial, identity);
  }
  writeAtomic(path.join(root, 'roms', romSha + '.nes'), romBytes, 0o600);
  const id = new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14) + '-' + romSha.slice(0, 8) + '-' + crypto.randomBytes(3).toString('hex');
  const job = {format: 'NESForgeAgentJob', version: 1, id, state: 'queued', created: now(), updated: now(),
    rom: {name: romName || 'rom.nes', sha256: romSha, bytes: romBytes.length, header: rom.header}, compatibility: rom.items,
    plan: chosen.plan, planSource: chosen.source, planSha256: sha(JSON.stringify(chosen.plan)), verify, limits: {maxJobMs, oneJobAtATime: true, cpuPriority: 'lowered'},
    investigationKey: key, editorSha256Expected: editorSha, requestedBy, reason,
    progress: {targets: chosen.plan.targets.length, done: 0, current: null}, results: [], failures: [], interruptions: [], checkpoint: null, runs: []};
  fs.mkdirSync(jobDir(root, id), {recursive: true, mode: 0o700}); saveJob(root, job); return {job, duplicate: false};
}
function control(root, id, action) {
  return withStore(root, () => updateControl(root, id, action));
}
function updateControl(root, id, action) {
  const job = loadJob(root, id);
  if (action === 'pause') { if (['queued', 'interrupted'].includes(job.state)) job.state = 'paused'; else if (job.state === 'running' && job.control !== 'cancel') job.control = 'pause'; else throw Error('a ' + job.state + ' job cannot be paused'); }
  else if (action === 'resume') { if (!['paused', 'failed', 'interrupted'].includes(job.state)) throw Error('a ' + job.state + ' job cannot be resumed'); job.state = 'queued'; delete job.control; }
  else if (action === 'cancel') { if (job.state === 'running') job.control = 'cancel'; else if (!['completed', 'cancelled'].includes(job.state)) { job.state = 'cancelled'; delete job.control; } }
  else throw Error('unknown action ' + action);
  return saveJob(root, job);
}
function summary(job) {
  const sync = job.results.filter(r => r.synchronization === 'matched').length;
  return {id: job.id, state: job.state, control: job.control || null, rom: {name: job.rom.name, sha256: job.rom.sha256}, plan: {name: job.plan.name, source: job.planSource, sha256: job.planSha256},
    progress: job.progress, frames: job.results.length, synchronized: sync,
    unresolved: [...job.compatibility.filter(c => c.state !== 'emulated' && !c.resolved).map(c => c.kind + ': ' + c.state + (c.detail ? ' (' + c.detail + ')' : '')), ...job.results.filter(r => r.synchronization !== 'matched').map(r => r.label + ': frame not synchronization-checked (' + r.synchronizationReason + ')'), ...job.results.filter(r => !r.reached).map(r => r.label + ': target condition not reached'),
      ...(job.results.some(r => r.split) ? [job.results.filter(r => r.split).length + ' frame(s) switch CHR banks or scroll mid-frame: their sprite pattern locations are unverified'] : []),
      ...(job.results.length ? ['sprite → pose/actor relationships: not established by the worker (Forge links a frame\'s drawn sprites to the decoded poses in its library, in Resources › Library)'] : [])],
    failures: job.failures.filter(f => f.stage !== 'worker' || !/stopped while this job was running/.test(f.error)), interruptions: job.interruptions || job.failures.filter(f => f.stage === 'worker' && /stopped while this job was running/.test(f.error)).map(f => ({at: f.at, detail: f.error})),
    recovered: (job.interruptions || []).length > 0 && ['running', 'completed', 'queued'].includes(job.state), requestedBy: job.requestedBy || null, reason: job.reason || null,
    checkpoint: job.checkpoint, exploration: job.exploration || [], created: job.created, updated: job.updated, completed: job.completed || null, runs: job.runs};
}

// ---------- the isolated emulator session ----------
function loadPlaywright() { try { return require('playwright'); } catch (_) { return require(path.join(__dirname, '../../QA/node_modules/playwright')); } }
async function openSession(forgePath) {
  const {chromium} = loadPlaywright();
  const browser = await chromium.launch({headless: true, ...(process.env.CHROMIUM_PATH ? {executablePath: process.env.CHROMIUM_PATH} : {})});
  const page = await browser.newPage(); page.setDefaultTimeout(30 * 60 * 1000);
  const errors = []; page.on('pageerror', e => errors.push(e.message));
  await page.goto('file://' + path.resolve(forgePath)); await page.waitForFunction('window.Forge?.services?.FrameEvidence?.runTarget');
  const call = (fn, a) => page.evaluate(fn, a);
  const session = {browser, page, errors, call, stopReason: null};
  await page.exposeFunction('__forgeAgentLabStopReason', () => session.stopReason?.() || null);
  return session;
}
const PAGE = {
  load: async ([b64, name]) => { const bytes = Uint8Array.from(atob(b64), c => c.charCodeAt(0)); const r = await Forge.commands.run('emulator.load', {bytes, name}); if (!r.ok) throw Error(r.error.message); return {loaded: !!emu.loaded, mapper: emu.mapper}; },
  boot: async ([b64, name, plan, remaining]) => {
    const deadline = performance.now() + remaining;
    const bytes = Uint8Array.from(atob(b64), c => c.charCodeAt(0));
    await Forge.services.FrameEvidence.boot(bytes, name, plan, () => {
      if (performance.now() >= deadline) throw Error('job time budget exhausted');
    });
    return {frame: emu.frameCount};
  },
  digest: async () => (await Forge.services.FrameEvidence.capture({label: 'state', links: false})).digests.all,
  save: async name => { const T = Forge.services.EmulatorTimeline, ck = T.saveOwnedCheckpoint(name); const data = T.exportCheckpoint(ck.id); window.__agentCk = window.__agentCk || {}; window.__agentCk[name] = ck; return data; },
  import: async ([data, romSha256, name]) => { window.__agentCk = window.__agentCk || {}; window.__agentCk[name]?.release?.(); window.__agentCk[name] = await Forge.services.FrameEvidence.importCheckpoint(data, {romSha256, name}); return true; },
  restore: async name => { window.__agentCk[name].restore(); return emu.frameCount; },
  release: async name => { window.__agentCk?.[name]?.release?.(); delete window.__agentCk?.[name]; return true; },
  target: async ([target, remaining]) => {
    const deadline = performance.now() + remaining;
    return Forge.services.FrameEvidence.runTarget(target, () => {
      if (performance.now() >= deadline) throw Error('job time budget exhausted');
    });
  },
  capture: async label => Forge.services.FrameEvidence.capture({label, links: false, pixels: true, scene: true}),
  explore: async ([b64, explore, archiveText, knownText, expectedSha256]) => { window.__forgeAgentLabPage = true; const E = Forge.services.RecoveryExplorer, bytes = Uint8Array.from(atob(b64), c => c.charCodeAt(0));
    const deadline = performance.now() + explore.budget.wallMs;
    const source = await crypto.subtle.digest('SHA-256', bytes);
    if (Array.from(new Uint8Array(source), b => b.toString(16).padStart(2, '0')).join('') !== expectedSha256) throw Error('exploration cartridge SHA-256 mismatch');
    const archive = archiveText ? E.decodeArchive(archiveText) : null, known = knownText ? JSON.parse(knownText) : null;
    const r = await E.run({rom: bytes, budget: {...explore.budget, wallMs: Math.max(0, Math.floor(deadline - performance.now()))}, seed: explore.seed || 1, known, archive: archive ? {cells: archive.cells, steps: archive.steps} : null, capture: true, pixels: true, pollStop: window.__forgeAgentLabStopReason});
    return {stopReason: r.stopReason, stopCode: r.stopCode, frames: r.frames, ms: r.ms, steps: r.steps, cells: r.cells, budget: r.budget, gained: r.gained, observations: r.observations.map(o => ({frame: o.frame, why: o.why, macro: o.macro, record: o.record})),
      archive: E.encodeArchive(r.archive), known: JSON.stringify(r.known)}; },
  recognize: async sha => { const m = Forge.services.RecoveryCoverage?.match?.(sha); return m ? {title: m.title || null, name: m.name || null} : null; }
};
function png(rgba) {
  const raw = Buffer.alloc(240 * (256 * 4 + 1)); for (let y = 0; y < 240; y++) rgba.copy(raw, y * 1025 + 1, y * 1024, y * 1024 + 1024);
  const crcT = Array.from({length: 256}, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
  const crc = b => { let c = 0xffffffff; for (const x of b) c = crcT[(c ^ x) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const chunk = (t, d) => { const n = Buffer.from(t), l = Buffer.alloc(4), c = Buffer.alloc(4); l.writeUInt32BE(d.length); c.writeUInt32BE(crc(Buffer.concat([n, d]))); return Buffer.concat([l, n, d, c]); };
  const ih = Buffer.alloc(13); ih.writeUInt32BE(256, 0); ih.writeUInt32BE(240, 4); ih[8] = 8; ih[9] = 6;
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', ih), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

// ---------- recovery checkpoints and receipts ----------
function checkpointFile(root, romSha, jobId, target, generation) {
  return path.join(archivePaths(root, romSha).dir, romSha + '.' + jobId + '.' + target + '.' + generation + '.json');
}
function latestArchive(root, romSha, jobId) {
  let latest = null;
  for (const job of listJobs(root)) {
    if (job.rom.sha256 !== romSha || (jobId && job.id !== jobId)) continue;
    for (const receipt of job.exploration || []) {
      if (receipt.checkpoint?.generation > (latest?.receipt.checkpoint.generation || 0)) latest = {jobId: job.id, receipt};
    }
  }
  return latest;
}
function readRecoveryCheckpoint(root, job, editorSha, requested) {
  const latest = latestArchive(root, job.rom.sha256), own = latestArchive(root, job.rom.sha256, job.id);
  const prior = own || latest, generation = (latest?.receipt.checkpoint.generation || 0) + 1;
  const identity = {requestedArchiveSha256: requested, inputArchiveSha256: null, knownSha256: null,
    disposition: 'cold-start', reason: null, generation};
  if (!prior) {
    const paths = archivePaths(root, job.rom.sha256);
    if (fs.existsSync(paths.archive) || fs.existsSync(paths.known)) {
      identity.disposition = 'recomputed';
      identity.reason = 'legacy archive has no ROM/build-bound integrity receipt';
    }
    return {identity, archive: null, known: null, previous: own};
  }
  try {
    const file = checkpointFile(root, job.rom.sha256, prior.jobId, prior.receipt.target, prior.receipt.checkpoint.generation);
    const content = fs.readFileSync(file, 'utf8'), recorded = prior.receipt.checkpoint;
    if (sha(content) !== recorded.sha256) throw Error('checkpoint file digest mismatch');
    const data = JSON.parse(content);
    if (data.format !== 'NESForgeRecoveryCheckpoint' || data.version !== 1 ||
        data.romSha256 !== job.rom.sha256 || data.editorSha256 !== editorSha) throw Error('checkpoint cartridge or editor build mismatch');
    if (typeof data.archive !== 'string' || typeof data.known !== 'string' ||
        sha(data.archive) !== recorded.outputArchiveSha256 || sha(data.known) !== recorded.outputKnownSha256) throw Error('archive or known-signature digest mismatch');
    identity.inputArchiveSha256 = recorded.outputArchiveSha256;
    identity.inputCheckpointSha256 = recorded.sha256;
    identity.knownSha256 = recorded.outputKnownSha256;
    identity.disposition = 'restored';
    return {identity, archive: data.archive, known: data.known, previous: own};
  } catch (error) {
    identity.disposition = 'recomputed';
    identity.reason = error.code === 'ENOENT' ? 'committed checkpoint file missing' : error.message;
    return {identity, archive: null, known: null, previous: own};
  }
}
function requireRecoveryCheckpoint(explore, identity) {
  if (explore.requireCheckpointSha256 && (identity.inputArchiveSha256 !== explore.from ||
      identity.inputCheckpointSha256 !== explore.requireCheckpointSha256))
    throw Error('authorized recovery checkpoint changed or is unavailable');
}
function executionStop(root, job, stop, deadline) {
  if (loadJob(root, job.id).control === 'cancel') return 'cancelled by the user';
  if (stop()) return 'worker interrupted';
  if (performance.now() >= deadline) return 'job time budget exhausted';
  return null;
}
async function exploreTarget(root, job, i, session, b64, editorSha, stop, deadline) {
  const target = job.plan.targets[i], t0 = performance.now();
  const {identity, archive, known, previous} = readRecoveryCheckpoint(root, job, editorSha, target.explore.from ?? null);
  const stale = Object.hasOwn(target.explore, 'from') && identity.requestedArchiveSha256 !== identity.inputArchiveSha256;
  identity.stale = stale;
  requireRecoveryCheckpoint(target.explore, identity);
  const targetWallMs = target.explore.budget?.wallMs ?? 180000;
  const remainingJobMs = Math.max(0, Math.floor(deadline - performance.now()));
  const wallMs = Math.min(targetWallMs, remainingJobMs);
  const explore = {...target.explore, budget: {...target.explore.budget, wallMs}};
  session.stopReason = () => executionStop(root, job, stop, deadline);
  let r;
  try { r = await session.call(PAGE.explore, [b64, explore, archive, known, job.rom.sha256]); }
  finally { session.stopReason = null; }
  const recordOutcome = r.stopReason === 'cancelled by the user' ? 'cancelled' :
    r.stopReason === 'worker interrupted' || (r.stopCode === 'wall-limit' && remainingJobMs <= targetWallMs) ? 'interrupted' : 'completed';
  const targetSha256 = sha(JSON.stringify(target));
  const dir = jobDir(root, job.id); let k = 0;
  for (const o of r.observations) {
    const record = o.record; if (!record || record.error || !record.rendered?.rgba) continue;
    const name = String(i).padStart(3, '0') + '-r' + identity.generation + '-' + String(k++).padStart(4, '0'), rgba = Buffer.from(record.rendered.rgba, 'base64');
    if (record.rom.sha256 !== job.rom.sha256) throw Error('evidence cartridge SHA-256 mismatch');
    if (sha(rgba) !== record.rendered.framebufferSha256) throw Error('screenshot pixels differ from the record');
    const {rgba: _drop, ...rendered} = record.rendered;
    const stored = {...record, rendered, provenance: {job: job.id, plan: {name: job.plan.name, sha256: job.planSha256, target: i, targetSha256}, emulatorBuild: editorSha, execution: {source: 'exploration', why: o.why, macro: o.macro, inputArchiveSha256: identity.inputArchiveSha256, worker: 'agent-lab capture_worker AL-REC-02'}}};
    writeAtomic(path.join(dir, 'frames', name + '.png'), png(rgba)); writeAtomic(path.join(dir, 'frames', name + '.json'), JSON.stringify(stored));
    job.results.push({index: i, sub: k - 1, label: target.label + ' · ' + o.why.join(', ').slice(0, 80), file: 'frames/' + name + '.json', png: 'frames/' + name + '.png', digest: record.digests.all, frame: record.frame, ms: 0, source: 'exploration', reached: true,
      synchronization: record.synchronization?.state || 'unknown', synchronizationReason: record.synchronization?.reason || null, scene: !!record.scene, split: false});
  }
  // A wall limit or cancellation before frame one cannot discard the input checkpoint.
  identity.carriedForward = Boolean(archive && r.frames === 0);
  const outputArchive = identity.carriedForward ? archive : r.archive;
  const outputKnown = identity.carriedForward ? known : r.known;
  const checkpoint = JSON.stringify({format: 'NESForgeRecoveryCheckpoint', version: 1,
    romSha256: job.rom.sha256, editorSha256: editorSha, archive: outputArchive, known: outputKnown});
  const file = checkpointFile(root, job.rom.sha256, job.id, i, identity.generation);
  // Evidence and checkpoint are staged first. Readers only use a checkpoint referenced by the
  // atomic job snapshot. A crash before that publication leaves an unreferenced file.
  writeAtomic(file, checkpoint, 0o600);
  Object.assign(identity, {sha256: sha(checkpoint), outputArchiveSha256: sha(outputArchive), outputKnownSha256: sha(outputKnown)});
  const receipt = {format: 'NESForgeRecoveryContinuationReceipt', version: 1, jobId: job.id,
    target: i, label: target.label || null, romSha256: job.rom.sha256, editorSha256: editorSha, planSha256: job.planSha256,
    targetSha256, outcome: recordOutcome, stopReason: r.stopReason, stopCode: r.stopCode, frames: r.frames,
    budget: {...r.budget, wallMs}, executionMs: r.ms, ms: Math.round(performance.now() - t0), steps: r.steps, cells: r.cells, gained: r.gained,
    observed: r.observations.length, recorded: k, archive: identity.outputArchiveSha256.slice(0, 16), checkpoint: identity};
  job.exploration = [...(job.exploration || []), receipt];
  job.progress.done = job.results.filter(x => x.sub === undefined).length + job.exploration.filter(x => !x.outcome || x.outcome === 'completed').length;
  publishProgress(root, job);
  if (previous) fs.rmSync(checkpointFile(root, job.rom.sha256, job.id, previous.receipt.target, previous.receipt.checkpoint.generation), {force: true});
}
function settleJob(root, job, run, stop, clock, deadline, finish = null) {
  return withStore(root, () => {
    const control = loadJob(root, job.id).control;
    const timedOut = performance.now() >= deadline;
    const next = control === 'cancel' ? 'cancelled' : control === 'pause' ? 'paused' :
      stop() ? 'interrupted' : finish || (timedOut ? 'paused' : null);
    if (!next) return null;
    if (timedOut && !control && !finish) job.failures.push({at: now(), stage: 'limit', error: 'paused at the job time limit; resume to continue'});
    job.state = next;
    job.progress.current = null;
    delete job.control;
    run.ended = now();
    run.ms = Math.round(performance.now() - clock);
    if (next === 'completed') job.completed = now();
    return saveJob(root, job);
  });
}
function checkedCheckpoint(file, valid, job, stage) {
  try {
    const data = readOptional(file);
    if (data && (!valid(data) || data.format !== 'NESForgeAgentCheckpoint' || data.version !== 1)) throw Error('checkpoint identity mismatch');
    return data;
  } catch (error) {
    job.failures.push({at: now(), stage, error: 'not used: ' + error.message});
    fs.rmSync(file, {force: true});
    return null;
  }
}
async function prepareBoot(root, job, run, session, b64, editorSha, mapper, step) {
  const {call} = session;
  // ---- boot checkpoint: from disk when it restores exactly; otherwise boot, save, and verify ----
  const key = sha(JSON.stringify({rom: job.rom.sha256, editor: editorSha, mapper, header: job.rom.header.headerSha256, boot: job.plan.boot})), ckDir = path.join(root, 'checkpoints', key), bootFile = path.join(ckDir, 'boot.json');
  job.checkpoint = {key, keyedBy: 'ROM SHA-256, editor SHA-256 (emulator build), mapper, header, boot plan'};
  let boot = checkedCheckpoint(bootFile, data => data.key === key && data.rom === job.rom.sha256 && data.editor === editorSha && data.mapper === mapper, job, 'boot checkpoint');
  if (boot) {
    try { await call(PAGE.import, [boot.checkpoint, job.rom.sha256, 'boot']); await call(PAGE.restore, 'boot'); const d = await call(PAGE.digest);
      if (d !== boot.digest) throw Error('restored state differs from the state it was saved from');
      run.restoredFromDisk = true; job.checkpoint.boot = {source: 'disk', verified: boot.verified, frame: boot.frame, digest: d};
    } catch (e) { job.failures.push({at: now(), stage: 'boot checkpoint', error: 'not used: ' + e.message}); boot = null; fs.rmSync(bootFile, {force: true}); }
  }
  if (!boot) {
    await step('boot', [b64, job.rom.name, job.plan.boot ?? {frames: 60}]); run.boots++;
    const d1 = await call(PAGE.digest), data = await call(PAGE.save, 'boot');
    // verified: the saved checkpoint restores to the same state, and a cold boot reproduces it
    await call(PAGE.load, [b64, job.rom.name]); await call(PAGE.import, [data, job.rom.sha256, 'boot']); await call(PAGE.restore, 'boot');
    const d2 = await call(PAGE.digest);
    await step('boot', [b64, job.rom.name, job.plan.boot ?? {frames: 60}]); run.boots++; const d3 = await call(PAGE.digest);
    if (d2 !== d1 || d3 !== d1) throw Error('the boot is not reproducible (saved ' + d1.slice(0, 12) + ', restored ' + d2.slice(0, 12) + ', cold ' + d3.slice(0, 12) + ')');
    boot = {format: 'NESForgeAgentCheckpoint', version: 1, key, rom: job.rom.sha256, editor: editorSha, mapper, frame: data.frame, digest: d1, checkpoint: data,
      verified: {method: 'restored state and a cold boot both equal the saved state (evidence digest)', at: now()}, created: now()};
    writeAtomic(bootFile, JSON.stringify(boot));
    await call(PAGE.import, [data, job.rom.sha256, 'boot']);
    job.checkpoint.boot = {source: 'created', verified: boot.verified, frame: boot.frame, digest: d1};
  }
  publishProgress(root, job);
  return {key, ckDir, boot};
}
async function runJob(root, selected, session, editorSha, stop) {
  const clock = performance.now(), job = withStore(root, () => {
    const fresh = loadJob(root, selected.id);
    if (!['queued','interrupted'].includes(fresh.state)) return null;
    fresh.state = 'running';
    return saveJob(root, fresh);
  });
  if (!job) return loadJob(root, selected.id);
  const deadline = clock + job.limits.maxJobMs, dir = jobDir(root, job.id);
  const run = {started: now(), worker: process.pid, editorSha256: editorSha, boots: 0, restoredFromDisk: false, targetsFromCheckpoint: 0, targetsComputed: 0};
  job.runs.push(run);
  const finish = (state = null) => settleJob(root, job, run, stop, clock, deadline, state);
  const {call} = session;
  const step = (name, args) => call(PAGE[name], [...args, Math.max(0, Math.floor(deadline - performance.now()))]);
  try {
    const romBytes = fs.readFileSync(path.join(root, 'roms', job.rom.sha256 + '.nes'));
    if (sha(romBytes) !== job.rom.sha256) throw Error('stored cartridge SHA-256 mismatch');
    if (sha(JSON.stringify(job.plan)) !== job.planSha256) throw Error('stored plan SHA-256 mismatch');
    validatePlan(job.plan, job.rom.sha256);
    if ((job.editorSha256Expected && job.editorSha256Expected !== editorSha) ||
        (job.editorSha256 && job.editorSha256 !== editorSha)) throw Error('job belongs to another editor build');
    job.editorSha256 = editorSha;
    publishProgress(root, job);
    const stopped = finish(); if (stopped) return stopped;
    const b64 = romBytes.toString('base64');
    const loaded = await call(PAGE.load, [b64, job.rom.name]).catch(e => ({error: e.message}));
    if (loaded.error || !loaded.loaded) throw Error('the emulator could not load this ROM: ' + (loaded.error || 'mapper ' + job.rom.header.mapperFromHeader));
    job.rom.mapperEmulated = loaded.mapper;
    // a dump Forge recognizes by its SHA-256 is named (identity only: the header is still reported as it is)
    if (!job.compatibility.some(c => c.kind === 'identity')) {
      const known = await call(PAGE.recognize, job.rom.sha256).catch(() => null);
      if (known) { const label = known.name || known.title; job.compatibility.push({kind: 'identity', state: 'recognized dump', resolved: true, detail: 'this exact file (SHA-256) is a dump Forge recognizes: ' + label});
        for (const c of job.compatibility) if (c.kind === 'header') c.detail += ' The file is a recognized dump (' + label + ').'; }
    }
    if (!job.compatibility.some(c => c.kind === 'mapper')) job.compatibility.push({kind: 'mapper', state: loaded.mapper === job.rom.header.mapperFromHeader ? 'emulated' : 'emulated as ' + loaded.mapper, detail: 'the emulator runs mapper ' + loaded.mapper});
    let bootState;
    for (let i = 0; i < job.plan.targets.length; i++) {
      if (job.results.some(r => r.index === i && r.sub === undefined) || job.exploration?.some(e => e.target === i && (!e.outcome || e.outcome === 'completed'))) continue;
      const stopped = finish(); if (stopped) return stopped;
      job.progress.current = job.plan.targets[i].label || 'Target ' + (i + 1);
      publishProgress(root, job);
      if (job.plan.targets[i].explore) {
        await exploreTarget(root, job, i, session, b64, editorSha, stop, deadline);
        const stoppedAfterTarget = finish(); if (stoppedAfterTarget) return stoppedAfterTarget;
        bootState = null; // A cold exploration can reset the browser's checkpoint handles.
        continue;
      }
      bootState ??= await prepareBoot(root, job, run, session, b64, editorSha, loaded.mapper, step);
      const {key, ckDir, boot} = bootState;
      const target = job.plan.targets[i], tHash = sha(JSON.stringify(target)).slice(0, 24), tFile = path.join(ckDir, 'targets', tHash + '.json'), t0 = Date.now();
      let record = null, source = 'computed', reached = {reached: true, frames: 0};
      const saved = checkedCheckpoint(tFile, data => data.key === key && data.target === tHash, job, target.label);
      if (saved) {
        try { await call(PAGE.import, [saved.checkpoint, job.rom.sha256, 'target']); await call(PAGE.restore, 'target'); record = await call(PAGE.capture, target.label);
          if (record.digests.all !== saved.digest) throw Error('restored target differs from its recorded capture');
          source = 'target checkpoint'; reached = saved.reached; run.targetsFromCheckpoint++;
        } catch (e) { job.failures.push({at: now(), stage: target.label, error: 'target checkpoint not used: ' + e.message}); record = null; fs.rmSync(tFile, {force: true}); }
        await call(PAGE.release, 'target');
      }
      if (!record) {
        try { await call(PAGE.restore, 'boot'); reached = await step('target', [target]); record = await call(PAGE.capture, target.label); run.targetsComputed++;
          const data = await call(PAGE.save, 'target-save');
          await call(PAGE.release, 'target-save');
          if (job.verify === 'cold') { await step('boot', [b64, job.rom.name, job.plan.boot ?? {frames: 60}]); run.boots++; await step('target', [target]); const cold = await call(PAGE.digest);
            if (cold !== record.digests.all) throw Error('a cold boot did not reproduce this target (' + cold.slice(0, 12) + ' vs ' + record.digests.all.slice(0, 12) + ')');
            await call(PAGE.import, [boot.checkpoint, job.rom.sha256, 'boot']); }
          writeAtomic(tFile, JSON.stringify({format: 'NESForgeAgentCheckpoint', version: 1, key, target: tHash, label: target.label, digest: record.digests.all, reached, checkpoint: data, created: now(),
            verified: {method: 'state at capture, reached from the verified boot checkpoint; reuse requires the same capture digest'}}));
        } catch (e) {
          const stopped = finish(); if (stopped) return stopped;
          job.failures.push({at: now(), stage: target.label, error: String(e.message).slice(0, 300)});
          job.progress.failed = (job.progress.failed || 0) + 1;
          publishProgress(root, job);
          continue;
        }
      }
      const name = String(i).padStart(3, '0'), rgba = Buffer.from(record.rendered.rgba, 'base64');
      if (sha(rgba) !== record.rendered.framebufferSha256) throw Error('screenshot pixels differ from the record');
      const {rgba: _drop, ...rendered} = record.rendered; const stored = {...record, rendered, provenance: {job: job.id, plan: {name: job.plan.name, sha256: job.planSha256, target: i, targetSha256: tHash},
        emulatorBuild: editorSha, execution: {source, reached, boots: run.boots, checkpointKey: key, worker: 'agent-lab capture_worker v0.4'}}};
      writeAtomic(path.join(dir, 'frames', name + '.png'), png(rgba));
      writeAtomic(path.join(dir, 'frames', name + '.json'), JSON.stringify(stored));
      job.results.push({index: i, label: target.label, file: 'frames/' + name + '.json', png: 'frames/' + name + '.png', digest: record.digests.all, frame: record.frame, ms: Date.now() - t0, source, reached: reached.reached,
        synchronization: record.synchronization.state, synchronizationReason: record.synchronization.reason || null, scene: !!record.scene, split: !!record.ppu.split && !['fetch', 'chr-ram'].includes(record.spritePatternsAt)});
      job.results.sort((a, b) => a.index - b.index);
      job.progress.done = job.results.filter(x => x.sub === undefined).length +
        (job.exploration || []).filter(x => !x.outcome || x.outcome === 'completed').length;
      publishProgress(root, job);
    }
    const completed = job.progress.done > 0;
    return finish(completed ? 'completed' : 'failed');
  } catch (error) {
    job.failures.push({at: now(), stage: 'worker', error: String(error.message).slice(0, 400)});
    return finish() || finish('failed');
  }
}
// the results bundle Forge imports (validated there again)
function bundle(root, id) {
  const job = loadJob(root, id), dir = jobDir(root, id);
  return {format: 'NESForgeInvestigationResults', version: 1, job: {id: job.id, state: job.state, rom: job.rom, plan: {name: job.plan.name, source: job.planSource, sha256: job.planSha256, method: job.plan.method || null},
    editorSha256: job.editorSha256, checkpoint: job.checkpoint, exploration: job.exploration || [], compatibility: job.compatibility, failures: job.failures, runs: job.runs, created: job.created, completed: job.completed || null},
    records: job.results.map(r => ({record: readJson(path.join(dir, r.file)), png: fs.readFileSync(path.join(dir, r.png)).toString('base64')}))};
}

// ---------- the worker loop ----------
async function workerLoop(root, forgePath, {once = false, state}) {
  const lock = path.join(root, 'worker.lock');
  withStore(root, () => {
    const other = readOptional(lock);
    if (other && pidAlive(other.pid)) throw Error('another worker (pid ' + other.pid + ') is using ' + root);
    writeAtomic(lock, JSON.stringify({pid: process.pid, started: now(), host: os.hostname()}));
    for (const job of listJobs(root)) {
      if (job.state !== 'running') continue;
      job.progress.current = null;
      job.state = job.control === 'cancel' ? 'cancelled' : job.control === 'pause' ? 'paused' : 'interrupted';
      delete job.control;
      (job.interruptions ||= []).push({at: now(), atTarget: job.progress.done, detail: 'the worker stopped while this job was running; unfinished targets can be resumed'});
      saveJob(root, job);
    }
  });
  try { os.setPriority(0, 10); } catch (_) { /* priority is a courtesy */ }
  let session = null;
  const stop = () => state.stopping;
  try {
    const editorSha = sha(fs.readFileSync(forgePath));
    while (!state.stopping) {
      const next = listJobs(root).find(j => j.state === 'queued' || j.state === 'interrupted');
      if (!next) { state.current = null; if (once) break; await new Promise(r => setTimeout(r, 1000)); continue; }
      state.current = next.id; log('job', next.id, next.state === 'interrupted' ? '(resuming)' : '', next.rom.name, '·', next.plan.name);
      if (!session) session = await openSession(forgePath);
      const done = await runJob(root, next, session, editorSha, stop);
      log('job', done.id, done.state, done.progress.done + '/' + done.progress.targets, 'targets');
      if (once && !listJobs(root).some(j => j.state === 'queued' || j.state === 'interrupted')) break;
    }
  } finally { try { await session?.browser.close(); } catch (_) {} withStore(root, () => { if (readOptional(lock)?.pid === process.pid) fs.unlinkSync(lock); }); state.current = null; }
}

// ---------- the local API (loopback only; paired, signed requests) ----------
// Forge is a standalone HTML file, usually opened from file://, so its requests carry `Origin: null`, which any
// sandboxed frame or data: page can also send: an Origin header cannot identify Forge. Authority comes from a pairing
// instead. The worker prints a short single-use pairing code; Forge exchanges it once (POST /pair) for a client id and
// a 256-bit secret, imports the secret as a non-extractable WebCrypto HMAC key kept in IndexedDB, and signs every
// request (method, path, time, nonce, body hash). The worker checks the signature, a 2-minute time window and
// single-use nonces. The Host header must name the loopback address (DNS rebinding), browser origins outside the
// allow-list are refused outright, and the admin token (for scripts) is accepted only from non-browser clients.
// Secrets live in files readable only by the user (0600) inside a 0700 folder where the OS supports it.
const PAIR_TTL = 10 * 60 * 1000, SKEW = 120 * 1000, MAX_BODY = 16 * 1024 * 1024, SIGNED = ['x-forge-client', 'x-forge-time', 'x-forge-nonce', 'x-forge-signature'];
const b64url = buf => Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const signature = (secret, method, pathName, time, nonce, body) => b64url(crypto.createHmac('sha256', secret).update([method.toUpperCase(), pathName, String(time), nonce, sha(body || '')].join('\n')).digest());
function secureWrite(file, data) { writeAtomic(file, data, 0o600); try { fs.chmodSync(file, 0o600); } catch (_) { /* Windows: ACLs of the user's folder apply */ } }
function pairingCode() { const a = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789', b = crypto.randomBytes(8); let s = ''; for (let i = 0; i < 8; i++) s += a[b[i] % a.length]; return s.slice(0, 4) + '-' + s.slice(4); }
function newPairing(root) { const code = pairingCode(); secureWrite(path.join(root, 'pairing.json'), JSON.stringify({codeSha256: sha(code.replace('-', '')), expires: Date.now() + PAIR_TTL, attempts: 0})); return code; }
function security(root, {port, allowOrigins = [], adminToken}) {
  const clientsFile = path.join(root, 'clients.json'), pairingFile = path.join(root, 'pairing.json');
  const clients = () => { try { return readJson(clientsFile); } catch (_) { return []; } };
  const saveClients = list => secureWrite(clientsFile, JSON.stringify(list, null, 1));
  const origins = new Set(['null', ...allowOrigins]), hosts = new Set(['127.0.0.1:' + port, 'localhost:' + port, '[::1]:' + port]);
  const nonces = new Map(); let failures = [];
  const equal = (a, b) => { const x = Buffer.from(String(a)), y = Buffer.from(String(b)); return x.length === y.length && crypto.timingSafeEqual(x, y); };
  function screen(req) {
    if (!hosts.has(String(req.headers.host || '').toLowerCase())) return {status: 421, error: 'this worker answers only to its loopback address'};
    const origin = req.headers.origin;
    if (origin !== undefined && !origins.has(origin)) return {status: 403, error: 'origin not allowed'};
    failures = failures.filter(t => Date.now() - t < 60000); if (failures.length >= 30) return {status: 429, error: 'too many failed requests; wait a minute'};
    return null;
  }
  function cors(req) {
    const origin = req.headers.origin; if (origin === undefined || !origins.has(origin)) return {};
    return {'access-control-allow-origin': origin, vary: 'Origin', 'access-control-allow-headers': ['content-type', ...SIGNED].join(', '), 'access-control-allow-methods': 'GET, POST, DELETE, OPTIONS', 'access-control-allow-private-network': 'true', 'access-control-max-age': '600'};
  }
  function authorize(req, pathName, body) {
    const h = req.headers;
    if (h['x-forge-agent-token'] !== undefined) {
      if (h.origin !== undefined) { failures.push(Date.now()); return {status: 401, error: 'the admin token is for scripts, not browsers; pair Forge instead'}; }
      if (adminToken && equal(h['x-forge-agent-token'], adminToken)) return {who: 'admin'};
      failures.push(Date.now()); return {status: 401, error: 'invalid token'};
    }
    if (SIGNED.some(k => typeof h[k] !== 'string')) return {status: 401, error: 'pairing required'};
    const client = clients().find(c => c.id === h['x-forge-client']), time = Number(h['x-forge-time']), nonce = h['x-forge-nonce'];
    if (!client) { failures.push(Date.now()); return {status: 401, error: 'unknown or revoked client; pair again'}; }
    if (!Number.isFinite(time) || Math.abs(Date.now() - time) > SKEW) return {status: 401, error: 'request time outside the allowed window (check the clock)'};
    if (!/^[A-Za-z0-9_-]{16,64}$/.test(nonce)) return {status: 401, error: 'invalid nonce'};
    for (const [n, t] of nonces) if (Date.now() - t > 2 * SKEW) nonces.delete(n);
    if (nonces.has(client.id + ':' + nonce)) { failures.push(Date.now()); return {status: 401, error: 'replayed request'}; }
    if (!equal(h['x-forge-signature'], signature(Buffer.from(client.secret, 'base64'), req.method, pathName, time, nonce, body))) { failures.push(Date.now()); return {status: 401, error: 'invalid signature'}; }
    nonces.set(client.id + ':' + nonce, Date.now());
    if (Date.now() - (client.lastSeen || 0) > 60000) { const list = clients(); const c = list.find(x => x.id === client.id); if (c) { c.lastSeen = Date.now(); saveClients(list); } }
    return {who: 'client', client};
  }
  function pair(code, name, origin) {
    let p; try { p = readJson(pairingFile); } catch (_) { p = null; }
    if (!p || Date.now() > p.expires) { failures.push(Date.now()); throw Object.assign(Error('no valid pairing code; run "capture_worker.cjs pair --root <folder>" for a new one'), {status: 401}); }
    if (!equal(sha(String(code || '').toUpperCase().replace(/[^A-Z0-9]/g, '')), p.codeSha256)) {
      p.attempts++; failures.push(Date.now());
      if (p.attempts >= 5) { fs.rmSync(pairingFile, {force: true}); throw Object.assign(Error('wrong pairing code; the code is now invalid (too many attempts)'), {status: 401}); }
      secureWrite(pairingFile, JSON.stringify(p)); throw Object.assign(Error('wrong pairing code'), {status: 401});
    }
    fs.rmSync(pairingFile, {force: true});
    const client = {id: 'c-' + crypto.randomBytes(6).toString('hex'), name: String(name || 'Forge').slice(0, 80), origin: origin ?? null, secret: crypto.randomBytes(32).toString('base64'), created: now(), lastSeen: Date.now()};
    saveClients([...clients(), client]);
    return client;
  }
  function revoke(id) { const list = clients(), left = list.filter(c => c.id !== id); saveClients(left); return list.length !== left.length; }
  return {screen, cors, authorize, pair, revoke, clients: () => clients().map(({secret, ...c}) => c)};
}
function serve(root, forgePath, port) {
  const tokenFile = path.join(root, 'token'), idFile = path.join(root, 'worker-id');
  const adminToken = opt('token') || (fs.existsSync(tokenFile) ? fs.readFileSync(tokenFile, 'utf8').trim() : crypto.randomBytes(24).toString('hex'));
  secureWrite(tokenFile, adminToken);
  const workerId = fs.existsSync(idFile) ? fs.readFileSync(idFile, 'utf8').trim() : 'w-' + crypto.randomBytes(5).toString('hex'); secureWrite(idFile, workerId);
  const allowOrigins = String(opt('allow-origin') || '').split(',').map(s => s.trim()).filter(Boolean);
  const sec = security(root, {port, allowOrigins, adminToken}), editorSha = sha(fs.readFileSync(forgePath));
  const state = {stopping: false, current: null, started: now()};
  const server = http.createServer((req, res) => {
    const reply = (code, body) => { res.writeHead(code, {'content-type': 'application/json', 'cache-control': 'no-store', ...sec.cors(req)}); res.end(JSON.stringify(body)); };
    const refused = sec.screen(req); if (refused) { res.writeHead(refused.status, {'content-type': 'application/json'}); return res.end(JSON.stringify({error: refused.error})); }
    if (req.method === 'OPTIONS') return reply(204, {});
    const chunks = []; let size = 0;
    req.on('data', c => { size += c.length; if (size > MAX_BODY) { reply(413, {error: 'request too large'}); req.destroy(); } else chunks.push(c); });
    req.on('end', () => {
      if (size > MAX_BODY) return;
      const body = Buffer.concat(chunks).toString('utf8');
      try {
        const url = new URL(req.url, 'http://127.0.0.1'), parts = url.pathname.split('/').filter(Boolean);
        if (req.method === 'POST' && url.pathname === '/pair') { const a = JSON.parse(body || '{}'); const c = sec.pair(a.code, a.name, req.headers.origin); log('paired client', c.id, c.name); return reply(200, {clientId: c.id, secret: c.secret, workerId}); }
        const auth = sec.authorize(req, url.pathname + url.search, body); if (auth.status) return reply(auth.status, {error: auth.error});
        if (req.method === 'GET' && url.pathname === '/status') return reply(200, {format: 'NESForgeAgentStatus', version: 2, worker: {id: workerId, pid: process.pid, started: state.started, state: state.current ? 'running' : 'idle', current: state.current, editorSha256: editorSha}, client: auth.client ? {id: auth.client.id, name: auth.client.name} : null, jobs: listJobs(root).map(summary)});
        if (req.method === 'POST' && url.pathname === '/jobs') { const a = JSON.parse(body || '{}');
          if (a.plan !== undefined && typeof a.plan !== 'string' && !object(a.plan)) throw Error('plan must be a selector or an object');
          const r = enqueue(root, {romBytes: Buffer.from(String(a.rom || ''), 'base64'), romName: a.name, planSpec: typeof a.plan === 'string' ? a.plan : undefined, plan: typeof a.plan === 'object' ? a.plan : undefined, verify: a.verify === 'cold' ? 'cold' : 'restore', editorSha, requestedBy: auth.client?.id || 'admin', reason: typeof a.reason === 'string' ? a.reason.slice(0, 40) : null, allowDuplicate: a.rerun === true}); return reply(r.duplicate ? 200 : 201, {...summary(r.job), duplicate: !!r.duplicate}); }
        if (req.method === 'POST' && parts[0] === 'jobs' && parts[1] && ['pause', 'resume', 'cancel'].includes(parts[2]) && parts.length === 3) return reply(200, summary(control(root, parts[1], parts[2])));
        if (req.method === 'GET' && parts[0] === 'jobs' && parts[1] && parts[2] === 'bundle') return reply(200, bundle(root, parts[1]));
        if (req.method === 'GET' && parts[0] === 'jobs' && parts[1] && parts[2] === 'rom') { const job = loadJob(root, parts[1]); const bytes = fs.readFileSync(path.join(root, 'roms', job.rom.sha256 + '.nes')); if (sha(bytes) !== job.rom.sha256) throw Error('stored cartridge SHA-256 mismatch'); return reply(200, {name: job.rom.name, sha256: job.rom.sha256, rom: bytes.toString('base64')}); }
        if (req.method === 'DELETE' && parts[0] === 'clients' && parts[1] && (auth.who === 'admin' || auth.client?.id === parts[1])) return reply(200, {revoked: sec.revoke(parts[1])});
        return reply(404, {error: 'unknown request'});
      } catch (e) { return reply(e.status || 400, {error: String(e.message).slice(0, 300)}); }
    });
  });
  server.listen(port, '127.0.0.1', () => {
    log('listening on http://127.0.0.1:' + port + ' (loopback only) · worker ' + workerId);
    log('pairing code ' + newPairing(root) + ' · valid 10 minutes, single use · enter it in Forge › Background investigation › Pair');
    log('scripts: admin token in ' + tokenFile + ' (readable only by you); ' + sec.clients().length + ' paired client(s)' + (allowOrigins.length ? ' · extra allowed origins: ' + allowOrigins.join(', ') : ''));
  });
  const shutdown = () => { state.stopping = true; server.close(); setTimeout(() => process.exit(0), 15000).unref(); };
  process.on('SIGINT', shutdown); process.on('SIGTERM', shutdown);
  workerLoop(root, forgePath, {state}).catch(e => { log('worker stopped:', e.message); process.exitCode = 1; server.close(); });
  return {server, sec, workerId};
}

// ---------- command line ----------
if (require.main === module) (async () => {
  try {
    if (command === 'serve') return serve(openRoot(opt('root')), path.resolve(opt('forge') || 'NES_Forge.html'), Number(opt('port') || 8787));
    const root = openRoot(opt('root'));
    if (command === 'pair') { console.log('pairing code ' + newPairing(root) + ' · valid 10 minutes, single use (a running worker accepts it)'); return; }
    if (command === 'clients') { const sec = security(root, {port: 0}); if (opt('revoke')) console.log(sec.revoke(opt('revoke')) ? 'revoked ' + opt('revoke') : 'no such client'); else console.log(JSON.stringify(sec.clients(), null, 1)); return; }
    if (command === 'enqueue') { const rom = opt('rom'); if (!rom) throw Error('give --rom'); const editor = path.resolve(opt('forge') || 'NES_Forge.html'); const {job} = enqueue(root, {romBytes: fs.readFileSync(rom), editorSha: fs.existsSync(editor) ? sha(fs.readFileSync(editor)) : null, romName: path.basename(rom), planSpec: opt('plan'), verify: opt('verify') === 'cold' ? 'cold' : 'restore', maxJobMs: opt('max-job-ms') ? Number(opt('max-job-ms')) : undefined}); console.log(JSON.stringify(summary(job), null, 1)); }
    else if (command === 'run') { const state = {stopping: false}; process.on('SIGINT', () => { state.stopping = true; }); process.on('SIGTERM', () => { state.stopping = true; }); await workerLoop(root, path.resolve(opt('forge') || 'NES_Forge.html'), {once: flag('once'), state}); }
    else if (command === 'status') console.log(JSON.stringify(listJobs(root).map(summary), null, 1));
    else if (['pause', 'resume', 'cancel'].includes(command)) console.log(JSON.stringify(summary(control(root, opt('job'), command)), null, 1));
    else { console.error('commands: serve, run, enqueue, status, pause, resume, cancel (see the header of this file)'); process.exitCode = 2; }
  } catch (e) { console.error('agent-lab:', e.message); process.exitCode = 1; }
})();
module.exports = {inspectRom, choosePlan, validatePlan, openRoot, enqueue, control, summary, listJobs, bundle, security, signature, newPairing, serve, STATES};

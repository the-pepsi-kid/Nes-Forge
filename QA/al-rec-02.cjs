#!/usr/bin/env node
'use strict';
// AL-REC-02 integration gate. Uses only the authored public game.nes fixture.
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {spawn} = require('node:child_process');
const {pathToFileURL} = require('node:url');
const {chromium} = require('playwright');
const W = require('../tools/agent-lab/capture_worker.cjs');

const repo = path.resolve(__dirname, '..');
const editor = path.resolve(process.argv[2] || path.join(repo, 'NES_Forge.html'));
const output = process.argv[3];
const worker = path.join(repo, 'tools/agent-lab/capture_worker.cjs');
const sha = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const rom = fs.readFileSync(path.join(__dirname, 'r/game.nes'));
const romSha256 = sha(rom);
const editorSha256 = sha(fs.readFileSync(editor));
const results = [];
const roots = [], children = new Set();
const root = () => {
  const dir = W.openRoot(fs.mkdtempSync(path.join(os.tmpdir(), 'forge-al-rec-02-')));
  roots.push(dir);
  return dir;
};
const plan = (frames = [300, 31]) => ({
  format: 'NESForgeCapturePlan', version: 1, name: 'Authored recovery fixture', match: {sha256: [romSha256]},
  boot: {frames: 60}, // Explore-only jobs do not pay for an unused capture boot.
  targets: frames.map((count, i) => ({label: 'Explore ' + i, explore: {
    seed: i + 7, budget: {frames: count, wallMs: 20000, observations: 20, cells: 10}
  }}))
});
const submit = (dir, p) => W.enqueue(dir, {romBytes: rom, romName: 'game.nes', plan: p, editorSha: editorSha256});
const status = (dir, id) => W.listJobs(dir).find(j => j.id === id);
function launch(dir) {
  const child = spawn(process.execPath, [worker, 'run', '--root', dir, '--forge', editor, '--once'], {cwd: repo});
  children.add(child);
  let logs = '';
  child.stdout.on('data', data => { logs += data; });
  child.stderr.on('data', data => { logs += data; });
  const done = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', code => {
      children.delete(child);
      if (code === 0) resolve();
      else reject(Error('worker exited ' + code + ': ' + logs));
    });
  });
  done.catch(() => {}); // The caller may be waiting for a transition before awaiting exit.
  return done;
}
async function runningTarget(dir, id, label) {
  for (let i = 0; i < 1000; i++) {
    const j = status(dir, id);
    if (j.state === 'running' && j.progress.current === label) return;
    if (['failed','completed','cancelled'].includes(j.state)) throw Error('target ended before control: ' + JSON.stringify(j.failures));
    await new Promise(resolve => setTimeout(resolve, 15));
  }
  throw Error('worker did not reach ' + label);
}
async function check(name, fn) {
  const result = await fn();
  results.push({name, passed: true, result});
  console.log('PASS ' + name);
  return result;
}
const checkpointFile = (dir, receipt) => path.join(dir, 'archives',
  [receipt.romSha256, receipt.jobId, receipt.target, receipt.checkpoint.generation, 'json'].join('.'));
const evidenceDigests = job => job.results.map(item => item.digest);

let browser;
async function main() {
  const dir = root(), p = plan();
  await check('Reject wrong ROM, unsupported fields and non-integer or out-of-range limits before enqueue', () => {
    const wrong = plan(); wrong.match.sha256[0] = 'a'.repeat(64);
    assert.throws(() => submit(dir, wrong), /cartridge SHA-256/);
    const unknown = plan(); unknown.targets[0].explore.other = true;
    assert.throws(() => submit(dir, unknown), /unsupported field/);
    for (const frames of [0, -1, 2.5, '20', 200001]) assert.throws(() => submit(dir, plan([frames])), /exploration frames/);
    assert.deepEqual(W.listJobs(dir), []);
  });

  const {job} = submit(dir, p);
  let first, finished, bundle;
  await check('Pause during target one survives the progress write, then a new worker resumes once', async () => {
    assert.equal(submit(dir, p).job.id, job.id);
    const run = launch(dir);
    await runningTarget(dir, job.id, 'Explore 0');
    assert.equal(W.control(dir, job.id, 'pause').control, 'pause');
    await run;
    first = status(dir, job.id);
    assert.equal(first.state, 'paused');
    assert.equal(first.progress.done, 1);
    assert.equal(first.exploration.length, 1);
    assert.equal(first.exploration[0].frames, 300);
    assert.equal(first.exploration[0].stopCode, 'frame-limit');
    assert.equal(first.exploration[0].checkpoint.disposition, 'cold-start');
    assert.ok(first.results.length);
    // Simulate a staged file from a crash before its job snapshot was committed.
    const staged = {...first.exploration[0], target: 1, checkpoint: {generation: first.exploration[0].checkpoint.generation + 1}};
    fs.writeFileSync(checkpointFile(dir, staged), 'orphan');
    assert.equal(W.control(dir, job.id, 'resume').state, 'queued');
    await launch(dir);
    finished = status(dir, job.id);
    assert.equal(finished.state, 'completed');
    assert.equal(finished.progress.done, 2);
    assert.deepEqual(finished.exploration.map(r => r.target), [0, 1]);
    assert.equal(finished.exploration[1].frames, 31);
    assert.equal(finished.exploration[1].checkpoint.disposition, 'restored');
    assert.equal(finished.exploration[1].checkpoint.inputArchiveSha256, first.exploration[0].checkpoint.outputArchiveSha256);
    assert.deepEqual(finished.results.filter(r => r.index === 0).map(r => r.digest), evidenceDigests(first));
    assert.ok(finished.runs.every(run => run.boots === 0));
    bundle = W.bundle(dir, job.id);
    assert.deepEqual(bundle.job.exploration, W.summary(finished).exploration);
    for (const receipt of bundle.job.exploration) {
      assert.equal(receipt.format, 'NESForgeRecoveryContinuationReceipt');
      assert.equal(receipt.romSha256, romSha256);
      assert.equal(receipt.editorSha256, editorSha256);
      assert.equal(receipt.planSha256, job.planSha256);
      assert.ok(receipt.frames <= receipt.budget.frames);
    }
    return {receipts: bundle.job.exploration, digests: evidenceDigests(finished)};
  });

  await check('Cold Forge replay with the same input reproduces frame evidence and archive digests', async () => {
    const replayRoot = root(), repeat = submit(replayRoot, p).job;
    await launch(replayRoot);
    const replayed = status(replayRoot, repeat.id);
    assert.equal(replayed.state, 'completed');
    assert.deepEqual(evidenceDigests(replayed), evidenceDigests(finished));
    assert.deepEqual(replayed.exploration.map(r => r.checkpoint.outputArchiveSha256),
      finished.exploration.map(r => r.checkpoint.outputArchiveSha256));
    return {engine: 'Forge replay', digests: evidenceDigests(replayed)};
  });

  await check('Corrupted checkpoint is recomputed and stale starting archive is reported', async () => {
    const last = finished.exploration.at(-1);
    fs.appendFileSync(checkpointFile(dir, last), '\n');
    const changed = plan([1]);
    changed.targets[0].explore.from = last.checkpoint.outputArchiveSha256;
    const {job: retry} = submit(dir, changed);
    await launch(dir);
    const result = status(dir, retry.id);
    assert.equal(result.state, 'completed');
    const [receipt] = result.exploration;
    assert.equal(receipt.frames, 1);
    assert.equal(receipt.cells, 0);
    assert.equal(receipt.checkpoint.disposition, 'recomputed');
    assert.equal(receipt.checkpoint.stale, true);
    assert.match(receipt.checkpoint.reason, /digest mismatch/);
    assert.equal(receipt.checkpoint.inputArchiveSha256, null);
    return receipt;
  });

  await check('Cancel while running is terminal and prevents the next target from starting', async () => {
    const cancelRoot = root(), {job: cancelled} = submit(cancelRoot, plan([12000, 10]));
    const run = launch(cancelRoot);
    await runningTarget(cancelRoot, cancelled.id, 'Explore 0');
    assert.equal(W.control(cancelRoot, cancelled.id, 'cancel').control, 'cancel');
    await run;
    const result = status(cancelRoot, cancelled.id);
    assert.equal(result.state, 'cancelled');
    assert.equal(result.progress.done, 0);
    assert.deepEqual(result.exploration.map(r => r.outcome), ['cancelled']);
    assert.ok(result.exploration[0].frames < 12000);
    assert.throws(() => W.control(cancelRoot, cancelled.id, 'resume'), /cannot be resumed/);
    return result.exploration[0];
  });

  await check('A hard wall budget yields a stop receipt and a tiny state-byte limit never admits a cell', async () => {
    const limits = root(), wall = plan([300]);
    wall.targets[0].explore.budget.wallMs = 1;
    const {job: limited} = submit(limits, wall);
    await launch(limits);
    const [timed] = status(limits, limited.id).exploration;
    assert.equal(timed.stopCode, 'wall-limit');
    assert.ok(timed.frames < timed.budget.frames);
    const memory = plan([120]);
    memory.targets[0].explore.budget.stateBytes = 1;
    const {job: bounded} = submit(limits, memory);
    await launch(limits);
    const [small] = status(limits, bounded.id).exploration;
    assert.equal(small.cells, 0);
    assert.equal(small.frames, 120);
    return {timed, small};
  });

  await check('Stored cartridge is verified before emulation and a changed file produces no evidence', async () => {
    const corrupt = root(), bad = submit(corrupt, plan([1])).job;
    const file = path.join(corrupt, 'roms', romSha256 + '.nes');
    const altered = Buffer.from(rom); altered[altered.length - 1] ^= 1;
    fs.writeFileSync(file, altered);
    await launch(corrupt);
    const result = status(corrupt, bad.id);
    assert.equal(result.state, 'failed');
    assert.equal(result.results.length, 0);
    assert.match(result.failures[0].error, /stored cartridge SHA-256 mismatch/);
    return {state: result.state, failures: result.failures};
  });

  browser = await chromium.launch({headless: true, ...(process.env.CHROMIUM_PATH ? {executablePath: process.env.CHROMIUM_PATH} : {})});
  const page = await browser.newPage();
  await page.goto(pathToFileURL(editor).href);
  await page.waitForFunction('window.Forge?.services?.ImportRecoveryUI');
  await page.setInputFiles('#projectGatewayFile', {name: 'game.nes', mimeType: 'application/octet-stream', buffer: rom});
  await page.waitForFunction(sha256 => Forge.services.ImportRecoveryUI.getState().inventory?.sha256 === sha256, romSha256);
  await check('Live intake and agent command agree on metadata, and schemas preserve authorization', async () => {
    const observed = await page.evaluate(async sha256 => {
      const C = Forge.commands, services = Forge.services;
      const intake = services.ImportRecoveryUI.getState().inventory;
      const inventory = await C.run('recovery.inventory', {sha256}, {adapter: 'agent'});
      const invalid = await C.run('recovery.inventory', {sha256: 'bad'});
      const invalidFrames = await C.run('recovery.continue', {sha256, frames: 2.5});
      const bounded = await C.run('recovery.continue', {sha256, frames: 1}, {adapter: 'agent'});
      const manual = await C.run('library.completeCatalog', {sha256, manual: true});
      const record = await C.run('recovery.record', {on: false});
      const bytes = Array.from(services.RomImports.bytes(sha256));
      const refusal = await C.run('experiment.discoverMetatiles', {bytes, training: {}, holdout: {}, approve: false});
      const approval = await C.run('experiment.discoverMetatiles', {bytes, training: {}, holdout: {}, approve: true});
      return {intake, inventory, invalid, invalidFrames, bounded, manual, record, refusal, approval};
    }, romSha256);
    assert.ok(observed.inventory.ok, JSON.stringify(observed.inventory));
    assert.equal(observed.inventory.result.sha256, romSha256);
    assert.deepEqual(observed.inventory.result.categories, observed.intake.categories);
    const unresolved = observed.inventory.result.categories.find(c => c.state === 'unresolved');
    assert.ok(unresolved);
    assert.match(observed.invalid.error.message, /SHA-256/);
    assert.match(observed.invalidFrames.error.message, /whole number/);
    assert.ok(observed.bounded.ok, JSON.stringify(observed.bounded));
    assert.equal(observed.bounded.result.run.frames, 1);
    assert.equal(observed.bounded.result.run.stopCode, 'frame-limit');
    assert.ok(observed.manual.ok, JSON.stringify(observed.manual));
    assert.ok(observed.record.ok);
    assert.match(observed.refusal.error.message, /approve this locally supplied cartridge/);
    assert.ok(!observed.approval.ok && !/approve this locally supplied cartridge|T\[s\.type\]/.test(observed.approval.error.message));
    return {unresolved: unresolved.category, approvalReached: observed.approval.error.message};
  });

  const reviewPage = await browser.newPage();
  await reviewPage.goto(pathToFileURL(editor).href);
  await reviewPage.waitForFunction('window.Forge?.services?.ImportRecoveryUI');
  await reviewPage.setInputFiles('#projectGatewayFile', {name: 'game.nes', mimeType: 'application/octet-stream', buffer: rom});
  await reviewPage.waitForFunction(sha256 => Forge.services.ImportRecoveryUI.getState().inventory?.sha256 === sha256, romSha256);
  await check('Existing importer verifies provenance and remains idempotent without changing the project or ROM', async () => {
    const review = await reviewPage.evaluate(async ({bundle, sha256}) => {
      const {services} = Forge;
      const before = services.ProjectStore.serialize();
      const first = await services.FrameEvidence.importInvestigation(bundle);
      const repeated = await services.FrameEvidence.importInvestigation(bundle);
      return {first, repeated, projectUnchanged: before === services.ProjectStore.serialize(),
        source: await services.RomImports.sha256(services.RomImports.bytes(sha256))};
    }, {bundle, sha256: romSha256});
    assert.equal(review.first.rejected.length, 0);
    assert.ok(review.first.imported > 0);
    assert.equal(review.repeated.imported, 0);
    assert.equal(review.repeated.already, review.first.imported);
    assert.equal(review.source, romSha256);
    assert.ok(review.projectUnchanged);
    return review;
  });
}
main().catch(error => {
  results.push({name: 'acceptance gate', passed: false, error: String(error.stack || error)});
  console.error(error);
  process.exitCode = 1;
}).finally(async () => {
  await browser?.close();
  await Promise.all([...children].map(child => new Promise(resolve => {
    if (child.exitCode !== null || child.signalCode !== null) return resolve();
    child.once('exit', resolve);
    child.kill('SIGTERM');
  })));
  for (const dir of roots) fs.rmSync(dir, {recursive: true, force: true});
  const passed = results.every(r => r.passed);
  if (output) fs.writeFileSync(output, JSON.stringify({suite:'al-rec-02', editorSha256, romSha256, passed,
    total: results.length, checksPassed: results.filter(r => r.passed).length, results}, null, 2) + '\n');
});

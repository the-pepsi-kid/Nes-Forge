#!/usr/bin/env node
'use strict';
// Fixed stdio operations for the owner-started demonstration.
const fs = require('node:fs');
const {createHash, randomBytes} = require('node:crypto');
const {createInterface} = require('node:readline');
const {pathToFileURL} = require('node:url');
const policy = require('./AGENT_POLICY.json').closed_loop_demo;
const {fixture_sha256: rom, eligible_categories: eligible, budgets} = policy;
const hex = /^[a-f0-9]{64}$/;
const hash = value => createHash('sha256').update(value).digest('hex');
const seal = value => hash(JSON.stringify(value));
const jobId = /^\d{14}-[a-f0-9]{8}-[a-f0-9]{6}$/;
const statuses = new Set(['queued', 'running', 'paused', 'interrupted', 'completed', 'failed', 'cancelled']);
const categories = {
  'CHR graphics': 'chr_graphics', palettes: 'palettes', metatiles: 'metatiles', screens: 'screens',
  'level layouts': 'level_layouts', 'world transitions': 'world_transitions', sprites: 'sprites',
  metasprites: 'metasprites', animations: 'animations', entities: 'entities', collision: 'collision',
  audio: 'audio', 'gameplay logic': 'gameplay_logic', 'native ROM writeback': 'native_rom_writeback'
};
const check = (condition, message, code) => { if (!condition) throw Object.assign(Error(message), {code}); };

function observedReceipt(receipt) {
  const {format, version, jobId, target, romSha256, editorSha256, planSha256, targetSha256, outcome, stopCode,
    frames, budget, cells, observed, recorded, checkpoint: cp} = receipt;
  return {format, version, jobId, target, romSha256, editorSha256, planSha256, targetSha256, outcome, stopCode,
    frames, budget, cells, observed, recorded, checkpoint: {requestedArchiveSha256: cp.requestedArchiveSha256,
      inputArchiveSha256: cp.inputArchiveSha256, inputCheckpointSha256: cp.inputCheckpointSha256,
      outputArchiveSha256: cp.outputArchiveSha256, sha256: cp.sha256, stale: cp.stale, disposition: cp.disposition}};
}

function latestCheckpoint(status, editor) {
  const candidates = status.jobs.flatMap(j => j.exploration).filter(r =>
    r.romSha256 === rom && Number.isSafeInteger(r.checkpoint?.generation));
  candidates.sort((a, b) => b.checkpoint.generation - a.checkpoint.generation);
  const latest = candidates[0];
  check(latest?.editorSha256 === editor && latest.outcome === 'completed' &&
    hex.test(latest.checkpoint.outputArchiveSha256) && hex.test(latest.checkpoint.sha256),
  'no committed checkpoint for this editor; run the authored fixture setup first');
  return {archive: latest.checkpoint.outputArchiveSha256, checkpoint: latest.checkpoint.sha256};
}

class DemoBrowser {
  async start({editorFile, editor, cartridge, profile, url, headless}) {
    check(!this.browser && hex.test(editor) && hash(fs.readFileSync(editorFile)) === editor, 'editor identity changed');
    check(hash(fs.readFileSync(cartridge)) === rom, 'only the authored demo fixture is authorized');
    check(/^http:\/\/127\.0\.0\.1:[0-9]{1,5}$/.test(url) && Number(new URL(url).port) > 0, 'worker requires 127.0.0.1 and an explicit port');
    let playwright;
    try { playwright = require('playwright'); }
    catch (_) { playwright = require('../../QA/node_modules/playwright'); }
    this.editor = editor;
    this.url = url;
    this.browser = await playwright.chromium.launchPersistentContext(profile, {headless,
      ...(process.env.CHROMIUM_PATH ? {executablePath: process.env.CHROMIUM_PATH} : {})});
    this.page = this.browser.pages()[0] ?? await this.browser.newPage();
    this.page.setDefaultTimeout(10000);
    await this.page.goto(pathToFileURL(editorFile).href);
    await this.page.waitForFunction(() => window.Forge?.services?.InvestigationPanel);
    await this.page.evaluate(async () => {
      await Forge.services.InvestigationPanel.whenReady();
      document.getElementById('agentLabPanel').open = true;
    });
    await this.page.locator('#agentLabUrl').fill(url);
    await this.page.locator('#projectGatewayFile').setInputFiles(cartridge);
    await this.page.waitForFunction(sha => Forge.services.ImportRecoveryUI.getState().inventory?.sha256 === sha, rom);
    this.project = await this.page.evaluate(() => Forge.services.ProjectStore.serialize());
    return {rom, editor};
  }

  async pair({code}) {
    check(typeof code === 'string' && /^[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(code), 'invalid pairing code format');
    return this.page.evaluate(({url, code}) => Forge.services.InvestigationPanel.pair(url, code), {url: this.url, code});
  }

  async status() {
    const data = await this.page.evaluate(({url, rom}) => Forge.services.InvestigationPanel.agentStatus(url, rom), {url: this.url, rom});
    check(data.worker.editorSha256 === this.editor, 'worker editor build differs from the authorized build');
    return data;
  }

  async inventory() {
    const data = await this.page.evaluate(async sha256 => {
      const result = await Forge.commands.run('recovery.inventory', {sha256}, {adapter: 'agent-lab'});
      if (!result.ok) throw Error('could not read recovery inventory');
      return result.result;
    }, rom);
    check(data.format === 'NESForgeRecoveryInventory' && data.version === 1 && data.sha256 === rom, 'unexpected recovery inventory');
    const rows = data.categories.filter(r => Object.hasOwn(categories, r.category)).map(r => ({
      category: categories[r.category], state: r.state, captured: r.captured, decoded: r.decoded,
      editable: r.editable, verified: r.verified
    }));
    const fields = {frames: data.frames.total, categories: rows};
    const evidenceIds = data.frames.latest.map(item => item.id).sort();
    return {snapshotId: seal({rom, ...fields, evidenceIds}), ...fields};
  }

  scope(status) { return {url: this.url, worker: status.worker.id, client: status.client.id}; }

  approvalFor(kind, operation) {
    const operationSha256 = seal({kind, operation});
    const approval = seal({operationSha256, nonce: randomBytes(24).toString('hex')});
    this.pending = {kind, operation, operationSha256, approval};
    return {operationSha256, approval};
  }

  consume(kind, approval) {
    const pending = this.pending;
    this.pending = null;
    check(pending?.kind === kind && pending.approval === approval &&
      pending.operationSha256 === seal({kind, operation: pending.operation}), 'no matching single-use approval');
    return pending.operation;
  }

  async prepare({snapshotId, category, frames}) {
    this.pending = null;
    check(!this.dispatched && policy.model_proposed_jobs === 1, 'the demonstration allows one dispatch');
    const status = await this.status();
    const snapshot = await this.inventory();
    check(snapshotId === snapshot.snapshotId && eligible.includes(category) &&
      snapshot.categories.some(r => r.category === category && r.state === 'unresolved'), 'selected resource or inventory changed');
    check(Number.isInteger(frames) && frames >= 1 && frames <= budgets.frames, 'frame request outside the demonstration limit');
    const prior = latestCheckpoint(status, this.editor);
    const target = {label: 'Agent Lab bounded recovery', explore: {mode: 'continue', from: prior.archive,
      requireCheckpointSha256: prior.checkpoint, seed: policy.seed, budget: {...budgets, frames}}};
    const plan = {format: 'NESForgeCapturePlan', version: 1, name: 'Agent Lab bounded recovery',
      match: {sha256: [rom]}, targets: [target]};
    const operation = {scope: this.scope(status), editor: this.editor, rom, snapshotId, category, prior, plan,
      planSha256: seal(plan), targetSha256: seal(target)};
    return {...this.approvalFor('execute', operation), editor: this.editor, rom, prior, category,
      plan, planSha256: operation.planSha256, targetSha256: operation.targetSha256, budget: target.explore.budget};
  }

  async execute({approval}) {
    const operation = this.consume('execute', approval);
    check(!this.dispatched, 'execution already attempted');
    this.dispatched = true;
    const status = await this.status();
    check(seal(this.scope(status)) === seal(operation.scope), 'paired worker changed after approval');
    check(seal(latestCheckpoint(status, this.editor)) === seal(operation.prior), 'checkpoint changed after approval');
    check((await this.inventory()).snapshotId === operation.snapshotId, 'inventory changed after approval');
    // Never resend POST. Reconcile the approved attempt using an authenticated read.
    const reason = 'al-agent-01-' + approval.slice(0, 24);
    const match = j => j.rom === rom && j.plan === operation.planSha256 &&
      j.requestedBy === operation.scope.client && j.reason === reason && jobId.test(j.id);
    let result, recoveredAcknowledgement = false;
    try {
      const j = await this.page.evaluate(({scope, rom, plan, reason}) =>
        Forge.services.InvestigationPanel.agentEnqueue(scope, rom, plan, reason),
      {scope: operation.scope, rom, plan: operation.plan, reason});
      const acknowledgement = {rom: j.rom.sha256, plan: j.plan.sha256, requestedBy: j.requestedBy, reason: j.reason, id: j.id};
      check(!j.duplicate && match(acknowledgement), 'worker acknowledged a different operation');
      result = acknowledgement;
    } catch (error) {
      for (let n = 0; n < 4 && !result; n++) {
        const current = await this.status();
        check(seal(this.scope(current)) === seal(operation.scope), 'pairing changed while reconciling enqueue');
        result = current.jobs.find(match);
        if (!result) await new Promise(resolve => setTimeout(resolve, 200));
      }
      if (!result && /authorized recovery checkpoint changed or is unavailable/.test(error.message))
        check(false, 'authorized recovery checkpoint changed or is unavailable', 'checkpoint_changed');
      check(result, 'enqueue refused or its outcome could not be reconciled; inspect the worker', 'enqueue_unconfirmed');
      recoveredAcknowledgement = true;
    }
    this.execution = {operation, reason, id: result.id};
    return {jobId: result.id, recoveredAcknowledgement};
  }

  async observe() {
    const run = this.execution;
    check(run, 'no authorized job');
    const status = await this.status();
    check(seal(this.scope(status)) === seal(run.operation.scope), 'paired worker changed after execution');
    const job = status.jobs.find(j => j.id === run.id);
    check(job && statuses.has(job.state) && job.plan === run.operation.planSha256 &&
      job.requestedBy === run.operation.scope.client && job.reason === run.reason, 'authorized job identity changed');
    if (job.state !== 'completed') return {jobId: job.id, state: job.state,
      ...(job.checkpointBlocked ? {code: 'checkpoint_changed'} : {}),
      ...(job.exploration.length ? {receipt: observedReceipt(job.exploration.at(-1))} : {})};
    const receipt = job.exploration[0], expected = run.operation, max = expected.plan.targets[0].explore.budget;
    check(job.exploration.length === 1 && receipt.format === 'NESForgeRecoveryContinuationReceipt' &&
      receipt.version === 1 && receipt.jobId === run.id && receipt.romSha256 === rom &&
      receipt.editorSha256 === this.editor && receipt.planSha256 === expected.planSha256 &&
      receipt.target === 0 && receipt.targetSha256 === expected.targetSha256 && receipt.outcome === 'completed' &&
      receipt.checkpoint.requestedArchiveSha256 === expected.prior.archive &&
      receipt.checkpoint.inputArchiveSha256 === expected.prior.archive &&
      receipt.checkpoint.inputCheckpointSha256 === expected.prior.checkpoint &&
      receipt.checkpoint.stale === false && receipt.checkpoint.disposition === 'restored' &&
      hex.test(receipt.checkpoint.outputArchiveSha256) && hex.test(receipt.checkpoint.sha256) &&
      Object.keys(max).every(k => Number.isInteger(receipt.budget[k]) && receipt.budget[k] === max[k]) &&
      [[receipt.frames, max.frames], [receipt.cells, max.cells], [receipt.observed, max.observations],
        [receipt.recorded, receipt.observed]].every(([v, cap]) => Number.isInteger(v) && v >= 0 && v <= cap) &&
      job.frames === receipt.recorded, 'worker receipt differs from the authorized continuation');
    run.receipt = receipt;
    return {jobId: job.id, state: 'completed', receipt: observedReceipt(receipt)};
  }

  async stage() {
    this.pending = null;
    check(!this.intakeAttempted, 'intake already attempted');
    const observed = await this.observe(), run = this.execution;
    check(observed.state === 'completed' && run.receipt.recorded > 0, 'no completed evidence to stage');
    const expect = {scope: run.operation.scope, id: run.id, rom, editor: this.editor, plan: run.operation.planSha256};
    const staged = await this.page.evaluate(({expect, receipt}) =>
      Forge.services.InvestigationPanel.agentStage(expect, receipt), {expect, receipt: run.receipt});
    const operation = {scope: expect.scope, jobId: run.id, bundleSha256: staged.bundleSha256,
      receiptSha256: seal(run.receipt), entries: staged.entries};
    return {...staged, ...this.approvalFor('import', operation)};
  }

  async importEvidence({approval}) {
    const op = this.consume('import', approval);
    check(!this.intakeAttempted, 'intake already attempted');
    this.intakeAttempted = true;
    const observed = await this.observe();
    check(observed.state === 'completed' && seal(this.execution.receipt) === op.receiptSha256, 'receipt changed after approval');
    const qa = await this.page.evaluate(({scope, jobId, bundleSha256}) =>
      Forge.services.InvestigationPanel.agentImport(scope, jobId, bundleSha256), op);
    check(qa.job === op.jobId && qa.rom === rom &&
      qa.imported + qa.already + qa.rejected.length === op.entries.length, 'QA returned a different intake');
    const integrity = await this.page.evaluate(async sha => ({
      originalSha256: await Forge.services.RomImports.sha256(Forge.services.RomImports.bytes(sha)),
      project: Forge.services.ProjectStore.serialize()
    }), rom);
    return {...qa, originalSha256: integrity.originalSha256, projectUnchanged: integrity.project === this.project};
  }
}

const operations = {
  start: ['editorFile', 'editor', 'cartridge', 'profile', 'url', 'headless'], pair: ['code'],
  status: [], inventory: [], prepare: ['snapshotId', 'category', 'frames'], execute: ['approval'],
  observe: [], stage: [], importEvidence: ['approval']
};
async function main() {
  const adapter = new DemoBrowser();
  try {
    for await (const line of createInterface({input: process.stdin, crlfDelay: Infinity})) {
      try {
        check(line.length <= 16384, 'oversize adapter request');
        const {op, args} = JSON.parse(line);
        check(Object.hasOwn(operations, op) && args && !Array.isArray(args) &&
          JSON.stringify(Object.keys(args).sort()) === JSON.stringify([...operations[op]].sort()), 'unknown adapter operation or arguments');
        let result = await adapter[op](args);
        if (op === 'status') result = {editor: result.worker.editorSha256, connected: true};
        process.stdout.write(JSON.stringify({ok: true, result}) + '\n');
      } catch (error) {
        const message = String(error.message).split('\n', 1)[0].replace(/^page\.evaluate: Error: /, '');
        const code = error.code || (message === 'staged evidence changed' ? 'evidence_changed' : 'adapter_refused');
        process.stdout.write(JSON.stringify({ok: false, code, error: message.slice(0, 240)}) + '\n');
      }
    }
  } finally { await adapter.browser?.close(); }
}
if (require.main === module) main().catch(() => { process.exitCode = 1; });

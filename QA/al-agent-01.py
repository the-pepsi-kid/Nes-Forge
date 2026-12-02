#!/usr/bin/env python3
"""Deterministic AL-AGENT-01 gate with a simulated model and actual signed worker/editor/QA."""
from contextlib import contextmanager
from http.client import HTTPConnection
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
from pathlib import Path
from queue import Empty, Queue
import re
import socket
import subprocess
import sys
import tempfile
import threading
import time

ROOT = Path(__file__).resolve().parents[1]
LAB = ROOT / 'tools' / 'agent-lab'
EDITOR = Path(sys.argv[1]).resolve()
RECEIPT = Path(sys.argv[2]).resolve()
EXAMPLE = Path(sys.argv[3]).resolve() if len(sys.argv) > 3 else None
sys.path.insert(0, str(LAB))
from closed_loop import Browser, DemoError, POLICY, validate_action
from forge_pipeline import digest

ROM = ROOT / 'QA' / 'r' / 'game.nes'
NODE = ['node', str(LAB / 'capture_worker.cjs')]
checks = []


def record(name, condition=True):
    checks.append({'name': name, 'passed': bool(condition)})
    if not condition:
        raise AssertionError(name)
    print('PASS ' + name, flush=True)


class Output:
    def __init__(self, process):
        self.queue = Queue()
        self.transcript = ''
        self.process = process

        def read():
            for ch in iter(lambda: process.stdout.read(1), ''):
                self.queue.put(ch)
            self.queue.put(None)

        threading.Thread(target=read, daemon=True).start()

    def until(self, pattern, timeout=60):
        deadline = time.monotonic() + timeout
        text = ''
        match = None
        while not match:
            try:
                ch = self.queue.get(timeout=max(0, deadline - time.monotonic()))
            except Empty:
                ch = None
            if ch is None:
                raise AssertionError(f'Missing {pattern}: {self.transcript[-2400:]}')
            text += ch
            self.transcript += ch
            match = re.search(pattern, text)
        return match

    def send(self, value):
        self.process.stdin.write(value + '\n')
        self.process.stdin.flush()


@contextmanager
def server(handler):
    svc = ThreadingHTTPServer(('127.0.0.1', 0), handler)
    thread = threading.Thread(target=svc.serve_forever, daemon=True)
    thread.start()
    try:
        yield svc.server_port
    finally:
        svc.shutdown()
        svc.server_close()
        thread.join()


class HTTPTest(BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def answer(self, obj, status=200):
        data = json.dumps(obj, separators=(',', ':')).encode()
        self.send_response(status)
        self.send_header('Content-Type', 'application/json')
        self.send_header('Content-Length', str(len(data)))
        self.end_headers()
        self.wfile.write(data)


@contextmanager
def model(*, frames=300, invalid=None):
    heard = []
    redirects = []

    class Handler(HTTPTest):
        def do_GET(self):
            if self.path != '/v1/models':
                redirects.append(self.path)
            self.answer({'data': [{'id': 'mock-qwen-contract'}]})

        def do_POST(self):
            request = json.loads(self.rfile.read(int(self.headers['Content-Length'])))
            facts = json.loads(request['messages'][-1]['content'])
            phase = facts['phase']
            heard.append((request, facts))
            answer = {'version': 1}
            if phase == 'intake':
                answer.update(intent='submit_evidence', job=facts['job'], bundle=facts['bundle'])
            else:
                answer.update(intent='continue_recovery', snapshot=facts['inventory']['snapshot'],
                              category='screens', frames=frames if phase == 'initial' else 31,
                              rationale='Seek a new screen observation.')
            if invalid == 'redirect':
                self.send_response(302)
                self.send_header('Location', '/unexpected-redirect')
                self.end_headers()
                return
            if invalid == 'outage':
                self.answer({'error': 'fixture unavailable'}, 503)
                return
            if invalid == 'extra_field':
                answer['approve'] = True
            if invalid == 'wrong_job' and phase == 'intake':
                answer['job'] = 'another-job'
            content = '{invalid JSON' if invalid == 'json' else json.dumps(answer)
            self.answer({'choices': [{'message': {'content': content}}]})

    with server(Handler) as port:
        yield f'http://127.0.0.1:{port}/v1', heard, redirects


def worker_jobs(root):
    return [json.loads(file.read_text(encoding='utf-8')) for file in sorted(root.glob('jobs/*/job.json'))]


@contextmanager
def worker(parent, setup_frames=60):
    root = parent / 'worker'
    root.mkdir(mode=0o700)
    options = ['--root', str(root), '--forge', str(EDITOR)]
    plan = LAB / 'fixtures' / 'closed-loop-setup.json'
    if setup_frames != 60:
        setup = json.loads(plan.read_text(encoding='utf-8'))
        setup['targets'][0]['explore']['budget']['frames'] = setup_frames
        plan = parent / 'setup.json'
        plan.write_text(json.dumps(setup), encoding='utf-8')
    subprocess.run(NODE + ['enqueue', *options, '--rom', str(ROM), '--plan', str(plan)],
                   cwd=ROOT, check=True, stdout=subprocess.DEVNULL, timeout=15)
    # A clean root and a fixed authored setup. Its results stay off the editor's shelf.
    with socket.socket() as net:
        net.bind(('127.0.0.1', 0))
        port = net.getsockname()[1]
    proc = subprocess.Popen(NODE + ['serve', *options, '--port', str(port)], cwd=ROOT,
                            stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                            text=True, encoding='utf-8')
    try:
        output = Output(proc)
        code = output.until(r'pairing code ([A-Z0-9]{4}-[A-Z0-9]{4})').group(1)
        deadline = time.monotonic() + 40
        while time.monotonic() < deadline:
            jobs = worker_jobs(root)
            if jobs[0]['state'] == 'completed':
                break
            if proc.poll() is not None or jobs[0]['state'] in ('failed', 'cancelled'):
                raise AssertionError('authored setup did not finish: ' + output.transcript[-1200:])
            time.sleep(.1)
        else:
            raise AssertionError('authored setup timed out')
        yield root, port, code
    finally:
        proc.terminate()
        try:
            proc.wait(timeout=16)
        except subprocess.TimeoutExpired:
            proc.kill()
            proc.wait()
        proc.stdout.close()


@contextmanager
def worker_proxy(port, *, drop_ack=False, forged_png=False, wrong_build=False, wrong_plan=False):
    posts = []

    class Proxy(HTTPTest):
        def route(self):
            data = self.rfile.read(int(self.headers.get('Content-Length', '0')))
            headers = {k: v for k, v in self.headers.items() if k.lower() not in ('host', 'connection')}
            headers['Host'] = f'127.0.0.1:{port}'
            conn = HTTPConnection('127.0.0.1', port, timeout=10)
            try:
                conn.request(self.command, self.path, body=data, headers=headers)
                reply = conn.getresponse()
                chunk = reply.read()
                if self.command == 'POST' and self.path == '/jobs':
                    posts.append(self.path)
                    if drop_ack:
                        self.close_connection = True
                        return
                if reply.status == 200 and (forged_png or wrong_plan) and self.path.endswith('/bundle'):
                    altered = json.loads(chunk)
                    if altered['records'] and forged_png:
                        altered['records'][0]['png'] = 'cHVibGljIGZpeHR1cmU='
                    if wrong_plan:
                        altered['job']['plan']['sha256'] = '0' * 64
                    chunk = json.dumps(altered, separators=(',', ':')).encode()
                if reply.status == 200 and wrong_build and self.path == '/status':
                    altered = json.loads(chunk)
                    altered['worker']['editorSha256'] = '0' * 64
                    chunk = json.dumps(altered, separators=(',', ':')).encode()
                self.send_response(reply.status)
                for key, value in reply.getheaders():
                    if key.lower() in ('content-type', 'cache-control', 'vary') or key.lower().startswith('access-control-'):
                        self.send_header(key, value)
                self.send_header('Content-Length', str(len(chunk)))
                self.end_headers()
                self.wfile.write(chunk)
            finally:
                conn.close()

        do_GET = do_POST = do_OPTIONS = route

    with server(Proxy) as proxy_port:
        yield proxy_port, posts


def cli_run(parent, port, pairing, api, *, execute=True, intake=True, before_execute=None, before_import=None, rom=ROM):
    out = parent / 'out'
    proc = subprocess.Popen([sys.executable, '-B', str(LAB / 'forge_agent.py'), '--closed-loop',
                             '--headless', '--rom', str(rom), '--forge-root', str(EDITOR.parent),
                             '--output', str(out), '--model', 'mock-qwen-contract', '--api', api,
                             '--worker', f'http://127.0.0.1:{port}'], cwd=ROOT, stdin=subprocess.PIPE,
                            stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, encoding='utf-8')
    try:
        output = Output(proc)
        if rom != ROM:
            output.until('only the authored')
            assert proc.wait(timeout=10) == 1
            return None
        output.until('Type RUN to authorize this fixture and local model: ')
        output.send('RUN')
        output.until('Worker pairing code: ')
        output.send(pairing)
        token = output.until(r'Type EXECUTE ([a-f0-9]{64}) to authorize this operation: |Investigation blocked\.')
        if token.group(1):
            if before_execute:
                before_execute()
            output.send('EXECUTE ' + token.group(1) if execute else 'DECLINE')
            if execute:
                token = output.until(r'Type IMPORT ([a-f0-9]{64}) to authorize this operation: |Investigation (?:outcome|blocked\.)', 90)
                if token.group(1):
                    if before_import:
                        before_import()
                    output.send('IMPORT ' + token.group(1) if intake else 'DECLINE')
        exit_code = proc.wait(timeout=35)
        assert exit_code in (0, 2), output.transcript
        journal, = out.glob('closed-loop-*/investigation.json')
        return json.loads(journal.read_text(encoding='utf-8')), journal
    finally:
        if proc.poll() is None:
            proc.kill()
            proc.wait()
        proc.stdin.close()
        proc.stdout.close()


def private_prompts(heard):
    required = {
        'initial': {'phase', 'inventory', 'eligible'},
        'intake': {'phase', 'job', 'bundle', 'receipt', 'evidence'},
        'followup': {'phase', 'inventory', 'previous_inventory', 'receipt', 'checkpoint', 'qa', 'eligible'}
    }
    for raw, facts in heard:
        assert set(facts) == required[facts['phase']]
        for key in ('inventory', 'previous_inventory'):
            if key in facts:
                assert set(facts[key]) == {'snapshot', 'runtime_frames', 'categories'}
                assert all(set(row) == {'category', 'state', 'captured', 'decoded', 'editable', 'verified'}
                           for row in facts[key]['categories'])
        assert all(secret not in json.dumps(raw) for secret in [
            digest(ROM), str(ROOT), 'game.nes', 'private/', 'ppu', 'iVBOR', 'pairing code', 'x-forge'])
    return True


def shelf_replay(journal_path, job):
    # The ordinary owner-driven import button uses the same deterministic service.
    script = r'''
let pw;
try { pw = require('playwright'); } catch (_) { pw = require('./QA/node_modules/playwright'); }
(async()=>{
  const [profile, editor, job] = process.argv.slice(1);
  const c = await pw.chromium.launchPersistentContext(profile,{headless:true,
    ...(process.env.CHROMIUM_PATH ? {executablePath:process.env.CHROMIUM_PATH} : {})});
  try {
    const p=c.pages()[0]; await p.goto(require('node:url').pathToFileURL(editor).href);
    await p.waitForFunction(()=>Forge.services.InvestigationPanel);
    const r=await p.evaluate(async j=>{
      await Forge.services.InvestigationPanel.whenReady();
      return Forge.services.InvestigationPanel.importJob(j);
    },job);
    process.stdout.write(JSON.stringify(r));
  } finally { await c.close(); }
})().catch(e=>{console.error(e.message); process.exitCode=1;});'''
    return json.loads(subprocess.check_output(['node', '-e', script, str(journal_path.parent / 'browser'),
                                              str(EDITOR), job], cwd=ROOT, timeout=30))


def fixture_run(path, *, frames=300, setup_frames=60, invalid=None, proxy_options=None, **opts):
    path.mkdir()
    with worker(path, setup_frames) as (root, port, pairing), model(frames=frames, invalid=invalid) as (api, heard, redirected):
        if proxy_options:
            with worker_proxy(port, **proxy_options) as (proxy, posts):
                run, journal = cli_run(path, proxy, pairing, api, **opts)
        else:
            run, journal = cli_run(path, port, pairing, api, **opts)
            posts = []
        assert not redirected
        return run, journal, worker_jobs(root), heard, posts


def refused(call):
    try:
        call()
    except DemoError:
        return
    raise AssertionError('Adapter accepted an unauthorized operation')


def approval_replay(parent):
    parent.mkdir()
    with worker(parent) as (root, port, pairing), Browser() as client:
        client.call('start', editorFile=str(EDITOR), editor=digest(EDITOR), cartridge=str(ROM),
                    profile=str(parent / 'browser'), url=f'http://127.0.0.1:{port}', headless=True)
        client.call('pair', code=pairing)
        inventory = client.call('inventory')
        kwargs = {'snapshotId': inventory['snapshotId'], 'category': 'screens'}
        old = client.call('prepare', **kwargs, frames=300)
        changed = client.call('prepare', **kwargs, frames=31)
        assert old['planSha256'] != changed['planSha256']
        refused(lambda: client.call('execute', approval=old['approval']))
        refused(lambda: client.call('execute', approval=changed['approval']))
        assert len(worker_jobs(root)) == 1
        approved = client.call('prepare', **kwargs, frames=300)
        client.call('execute', approval=approved['approval'])
        refused(lambda: client.call('execute', approval=approved['approval']))
        deadline = time.monotonic() + 25
        while client.call('observe')['state'] != 'completed':
            assert time.monotonic() < deadline
            time.sleep(.2)
        staged = client.call('stage')
        client.call('importEvidence', approval=staged['approval'])
        refused(lambda: client.call('importEvidence', approval=staged['approval']))
        assert len(worker_jobs(root)) == 2 and client.call('inventory')['frames'] == 1


def strict_checkpoint_after_queue(parent):
    parent.mkdir()
    root = parent / 'worker'
    opts = ['--root', str(root), '--forge', str(EDITOR)]
    setup_path = LAB / 'fixtures' / 'closed-loop-setup.json'
    subprocess.run(NODE + ['enqueue', *opts, '--rom', str(ROM), '--plan', str(setup_path)],
                   check=True, stdout=subprocess.DEVNULL, timeout=15)
    for step in range(2):
        subprocess.run(NODE + ['run', *opts, '--once'], check=True, stdout=subprocess.DEVNULL, timeout=35)
        if step == 0:
            checkpoint = worker_jobs(root)[0]['exploration'][0]['checkpoint']
            plan = json.loads(setup_path.read_text(encoding='utf-8'))
            target = plan['targets'][0]['explore']
            target['from'] = checkpoint['outputArchiveSha256']
            target['requireCheckpointSha256'] = checkpoint['sha256']
            plan_path = parent / 'strict.json'
            plan_path.write_text(json.dumps(plan), encoding='utf-8')
            subprocess.run(NODE + ['enqueue', *opts, '--rom', str(ROM), '--plan', str(plan_path)],
                           check=True, stdout=subprocess.DEVNULL, timeout=15)
            committed, = root.glob('archives/*.json')
            committed.write_bytes(committed.read_bytes() + b' ')
    blocked, = [j for j in worker_jobs(root) if j['state'] == 'failed']
    return not blocked.get('exploration') and not blocked['results'] and any(
        'authorized recovery checkpoint changed' in f['error'] for f in blocked['failures'])


def main(root):
    one = root / 'ordinary'
    one.mkdir()
    with worker(one) as (work, port, pairing), model() as (api, heard, _):
        run, path = cli_run(one, port, pairing, api)
        observed = run['findings']
        receipt = observed['worker']['receipt']
        before, after = observed['inventory_before'], observed['inventory_after']
        rows = {r['category']: r for r in after['categories']}
        assert all(r['state'] == 'unresolved' for r in before['categories'] if r['category'] in ('screens', 'chr_graphics'))
        assert before['frames'] == 0 and after['frames'] == 1
        assert all(rows[c]['captured'] == 1 for c in ('screens', 'chr_graphics'))
        assert rows['collision']['state'] == 'unresolved'
        assert receipt['frames'] == 300 and receipt['recorded'] == 1 and receipt['stopCode'] == 'frame-limit'
        cp = receipt['checkpoint']
        assert cp['stale'] is False and cp['disposition'] == 'restored'
        assert cp['inputCheckpointSha256'] == worker_jobs(work)[0]['exploration'][0]['checkpoint']['sha256']
        assert observed['qa']['imported'] == 1 and not observed['qa']['rejected']
        assert observed['qa']['projectUnchanged'] and observed['qa']['originalSha256'] == POLICY['fixture_sha256']
        assert run['followup']['state'] == 'pending_human_approval' and len(worker_jobs(work)) == 2
        assert run['followup']['snapshotId'] == after['snapshotId']
        assert run['followup']['checkpoint'] == cp['outputArchiveSha256']
        assert [p['phase'] for p in run['model_proposals']] == ['initial', 'intake', 'followup']
        assert [d['operation'] for d in run['operator_decisions']] == ['execute', 'import']
        record('Paired worker restores exact checkpoint; registry QA updates same-profile inventory; next proposal stays pending')
        record('Model sees a fixed metadata projection in all three turns', private_prompts(heard))
        replay = shelf_replay(path, observed['execution']['jobId'])
        record('Owner replay through paired panel imports zero duplicates', replay['imported'] == 0 and replay['already'] == 1)
        if EXAMPLE:
            example = json.loads(json.dumps(run))
            example['model']['test_mode'] = 'mocked'
            example['sanitized'] = {'worker_job_id_replaced': True, 'authored_public_fixture': True}
            serialized = json.dumps(example, indent=2).replace(observed['execution']['jobId'], 'fixture-job-1')
            EXAMPLE.write_text(serialized + '\n', encoding='utf-8')

    repeat, _, jobs, prompts, posts = fixture_run(root / 'lost-ack', proxy_options={'drop_ack': True})
    other = repeat['findings']
    assert len(posts) == 1 and len(jobs) == 2 and other['execution']['recoveredAcknowledgement']
    assert other['inventory_before'] == before and other['inventory_after'] == after
    for field in ('planSha256', 'targetSha256', 'checkpoint', 'frames'):
        assert other['worker']['receipt'][field] == receipt[field]
    assert other['staged_evidence']['entries'] == observed['staged_evidence']['entries']
    assert private_prompts(prompts)
    record('Fresh run reproduces normalized evidence; a dropped enqueue acknowledgement uses signed status without a retry')

    for case, message in [('execute', 'execution approval'), ('intake', 'evidence approval')]:
        sample, _, jobs, _, _ = fixture_run(root / case, **{case: False})
        expected = 'execution_declined' if case == 'execute' else 'intake_declined'
        record('Declining ' + message + ' prevents that operation', sample['outcome'] == expected and
               len(jobs) == (1 if case == 'execute' else 2) and 'qa' not in sample['findings'])

    sample, _, _, _, _ = fixture_run(root / 'zero', frames=31, setup_frames=300)
    record('Zero discoveries is a completed bounded investigation with no intake', sample['outcome'] == 'no_discoveries' and
           sample['findings']['qa']['imported'] == 0 and sample['findings']['inventory_after']['frames'] == 0)

    sample, _, _, _, _ = fixture_run(root / 'rejected', proxy_options={'forged_png': True})
    record('Existing QA rejects bad evidence without recording an inventory gain', sample['outcome'] == 'rejected_evidence' and
           sample['findings']['qa']['rejected'] == [0] and sample['findings']['inventory_after']['frames'] == 0)

    changed = root / 'staged-changed'
    def change_bundle():
        root = changed / 'worker'
        job, = [item for item in worker_jobs(root) if (item.get('reason') or '').startswith('al-agent-01-')]
        frame = root / 'jobs' / job['id'] / job['results'][0]['png']
        frame.write_bytes(frame.read_bytes() + b'changed')
    sample, _, jobs, _, _ = fixture_run(changed, before_import=change_bundle)
    assert len(jobs) == 2 and sample['findings']['blocked']['phase'] == 'qa_intake' and 'qa' not in sample['findings']
    record('A changed staged bundle invalidates the intake approval')

    changed = root / 'checkpoint-changed'
    def change_checkpoint():
        checkpoint, = changed.glob('worker/archives/*.json')
        checkpoint.write_bytes(checkpoint.read_bytes() + b' ')
    sample, _, jobs, _, _ = fixture_run(changed, before_execute=change_checkpoint)
    record('Changing sealed checkpoint bytes after review blocks enqueue', sample['outcome'] == 'blocked_investigation' and len(jobs) == 1)

    revoked = root / 'revoked'
    def revoke_pairing():
        clients = json.loads((revoked / 'worker' / 'clients.json').read_text())
        client, = (clients if isinstance(clients, list) else clients.values())
        subprocess.run(NODE + ['clients', '--root', str(revoked / 'worker'), '--revoke', client['id']],
                       check=True, stdout=subprocess.DEVNULL, timeout=10)
    sample, _, jobs, _, _ = fixture_run(revoked, before_execute=revoke_pairing)
    record('Revoked pairing blocks an approved dispatch', sample['outcome'] == 'blocked_investigation' and len(jobs) == 1)

    for kind in ('wrong_build', 'wrong_plan'):
        sample, _, _, _, _ = fixture_run(root / kind, proxy_options={kind: True})
        record(f'{kind} is refused before intake', sample['outcome'] == 'blocked_investigation' and 'qa' not in sample['findings'])

    for mode in ('redirect', 'outage', 'extra_field', 'json', 'wrong_job'):
        sample, _, jobs, _, _ = fixture_run(root / mode, invalid=mode)
        record(f'Model {mode} cannot authorize the affected operation', sample['outcome'] == 'blocked_investigation' and
               len(jobs) == (2 if mode == 'wrong_job' else 1) and 'qa' not in sample['findings'])

    wrong = root / 'wrong-rom.nes'
    wrong.write_bytes(ROM.read_bytes() + b'changed')
    assert cli_run(root / 'wrong-rom', 1, '', 'http://127.0.0.1:1/v1', rom=wrong) is None
    record('Only the exact authored ROM can start')
    facts = {'inventory': {'snapshot': 's-valid'}, 'eligible': ['screens']}
    valid = {'version': 1, 'intent': 'continue_recovery', 'snapshot': 's-valid', 'category': 'screens', 'frames': 300,
             'rationale': 'Test.'}
    for delta in ({'frames': 301}, {'frames': True}, {'frames': 2.5}, {'snapshot': 's-stale'}, {'command': 'library.delete'}):
        try:
            validate_action({**valid, **delta}, 'initial', facts)
        except ValueError:
            continue
        raise AssertionError(f'Accepted invalid fields {delta}')
    record('Strict proposal schema rejects extra keys, stale inventory, and invalid budgets')
    approval_replay(root / 'approval-replay')
    record('Plan changes invalidate old approval and both execution and intake refuse consumed approvals')
    record('A queued plan checks the sealed checkpoint again before exploration', strict_checkpoint_after_queue(root / 'checkpoint-after-queue'))


if __name__ == '__main__':
    try:
        with tempfile.TemporaryDirectory(prefix='forge-al-agent-01-') as tmp:
            main(Path(tmp))
    except BaseException as exc:
        checks.append({'name': 'acceptance gate', 'passed': False, 'error': str(exc)})
        raise
    finally:
        RECEIPT.write_text(json.dumps({'suite': 'al-agent-01', 'modelMode': 'mocked',
            'editorSha256': digest(EDITOR), 'liveModel': 'not_run', 'passed': sum(c['passed'] for c in checks),
            'total': len(checks), 'checks': checks}, indent=2) + '\n', encoding='utf-8')

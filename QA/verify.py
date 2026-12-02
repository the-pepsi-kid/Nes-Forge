"""Run the project-wide suite on ONE editor. Supply --extractions DIR for private packs."""
import argparse
import hashlib
import json
import os
import subprocess
import sys
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
EDITOR = ROOT / 'NES_Forge.html'
QA = ROOT / 'QA'
APP_TESTS = ROOT / 'app' / 'tests'
parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument('--output', type=Path, default=ROOT/'Review-Results')
parser.add_argument('--extractions', type=Path, help='Folder containing native extraction ZIPs to check')
parser.add_argument('--cartridges', type=Path, help='Folder containing original .nes files for intake, playback and revision-specific writer checks')
parser.add_argument('--browser', action='store_true', help='Also run the separate real-browser smoke test')
parser.add_argument('--cadeditor', type=Path, help='A local CadEditor checkout: cad-port-01 then re-runs the translation and requires identical output')
parser.add_argument('--evidence-shots', type=Path,
                    help='Folder OUTSIDE the repository for frame-evidence screenshots; enables its screenshot-hash check '
                         '(the frames are cartridge-derived, so they never go into the working tree)')
parser.add_argument('--jobs', type=int, choices=range(1, 4), default=3,
                    help='Concurrent editor suites; use 1 on shared or slower machines')
parser.add_argument('--timeout', action='append', default=[], metavar='SUITE=SECONDS',
                    help='Time limit for one suite (repeatable); overrides the defaults below')
parser.add_argument('--timeout-scale', type=float, default=1.0,
                    help='Multiply every time limit, e.g. 2 on a slow or shared machine')
parser.add_argument('--idle-timeout', type=int, default=300,
                    help='Hang detection: stop a suite that prints nothing for this many seconds')
args = parser.parse_args()
# Time limits. Most suites finish well inside the default. The slow ones are measured (alone, 4-core container):
#   extraction         ~600 s: every record of all 18 packs through the real intake, which also registers each pack
#                      in the resource library (about half the time)
#   ninja-stage-table  ~330 s: decodes the catalog, then plays the game's own time-over restart for 22 areas
#   library-workflow   ~420 s: plays three stages in Chromium, then the whole library workflow, restart included
#   frame-evidence     ~6 min: 22 Ninja Gaiden areas and 7 other games, each by checkpoint and by cold boot
#   agent-lab-background ~4 min: background jobs (Ninja Gaiden, MMC3, UxROM), a worker restart, import, navigation
#   project-recovery   ~4 min: the 5.7 MB Ninja Gaiden project through close, refresh, kill, damage and failed writes
#   one-rom-loop       ~5 min: pairing, automatic investigation and registration (Ninja Gaiden, SMB3), restarts, security
#   catalog-recovery   ~6 min: recovered-catalog registration interrupted (kill, close), completed, validated, retried
#   library-integrity  ~6 min: copied pose vs cartridge CHR, independent copies, recognition across sessions, Zelda II
#   native-corpus, library-locations: several minutes with every cartridge
#   mmc2-sync          Punch-Out!! (MMC2) frames along the route to the bout, an independent latch model, Agent Lab jobs (PRG 1, and PRG 0 when supplied)
#   cnrom-investigation a CNROM cartridge Forge builds (3 worlds, 2 CHR banks): capture plan, Agent Lab job, import
#   pose-links         Ninja Gaiden, 22 areas x 3 moments: drawn sprites linked to library poses, checked against RAM
#   punch-out-pose-links  Punch-Out!! both revisions' catalogs, then all 14 fights (15 bouts) linked, every link checked against the game's replayed pose routine
#   zelda2-pose-links  Zelda II from a fresh save: palace, overworld, a forest battle; Link's links checked against the poses the game drew
#   al-exp-01          ~10 min, no cartridges needed: experimental discovery on 12 original synthetic fixtures (5 withheld) in the isolated sandbox, Audit 02 A01-A18 portions
#   emulation-forced-blank ~3 min: vertical scroll from v when rendering is turned on mid-frame (synthetic cartridges in NES Forge and FCEUX; Battletoads Level 1 if given)
#   ines-header        ~1 min: iNES 1.0 / NES 2.0 / archaic header recognition (synthetic; local cartridges if given), emulator runs a DiskDude-header cartridge
#   cad-port-01        ~10 min with cartridges: translated CadEditor catalog, shared decoders, recognition, import-time integration, ledger re-derived (FCEUX observation re-run)
#   cad-port-slice0    ~1 min synthetic, ~12 min with cartridges: translated-page geometry, bounds overlay, commit/save/reopen; TMNT, Mega Man, Castlevania, Ninja Gaiden and Battletoads (Record Gameplay) imported the usual way and compared with the emulator's rendered frames
#   import-recovery    ~1 min synthetic, ~20 min with cartridges: one import workflow (inventory by SHA-256, Quick recovery, open recovered scenes, reimport recognized, edits kept) for Battletoads, Mega Man and Castlevania
#   al-rec-01          ~35 min with cartridges: CHR RAM provenance and writeback, machine states, persistent continuation, controls, Battletoads tracing, linked parts, worker continuation, commercial experiments, report
#   al-exp-02          ~30 min, no cartridges needed: 22 randomized adversarial synthetic fixtures (11 withheld), independent verification in FCEUX (reported blocked if FCEUX/Xvfb are missing), packages, lifecycle
# Each limit leaves room for a loaded machine; hang detection (--idle-timeout) still stops a silent suite early.
DEFAULT_TIMEOUT = 420
TIMEOUTS = {'al-rec-01': 3600, 'extraction': 1200, 'ninja-stage-table': 900, 'library-workflow': 1500, 'library-locations': 900, 'native-corpus': 900, 'frame-evidence': 1500, 'agent-lab-background': 1200, 'project-recovery': 900, 'one-rom-loop': 1200, 'catalog-recovery': 1500, 'library-integrity': 1500, 'mmc2-sync': 3600, 'pose-links': 900, 'punch-out-pose-links': 2400, 'zelda2-pose-links': 900, 'al-exp-01': 1800, 'al-exp-02': 3000, 'cad-port-01': 1800, 'emulation-forced-blank': 900, 'cad-port-slice0': 2400, 'import-recovery': 3600}
for item in args.timeout:
    suite, _, seconds = item.partition('=')
    if not suite or not seconds.isdigit():
        parser.error('--timeout needs SUITE=SECONDS, got ' + item)
    TIMEOUTS[suite] = int(seconds)
def limit_for(name):
    return max(1, int(TIMEOUTS.get(name, DEFAULT_TIMEOUT) * args.timeout_scale))
output = args.output.resolve()
output.mkdir(parents=True, exist_ok=True)
env = dict(os.environ)
env['PYTHONDONTWRITEBYTECODE'] = '1'
env['NODE_PATH'] = os.pathsep.join(filter(None,[str(QA/'node_modules'),env.get('NODE_PATH')]))
digest = hashlib.sha256(EDITOR.read_bytes()).hexdigest()

# One Chromium for every browser suite, resolved once and recorded. CHROMIUM_PATH wins when it names a file. Otherwise
# the Chromium installed with the Node Playwright the suites run on is used (the Python Playwright of the browser suite
# may expect another build that is not installed). The binary is then launched once by each Playwright as a check.
def chromium_environment():
    info = {}
    try:
        info['nodePlaywright'] = subprocess.run(['node', '-e', "process.stdout.write(require('playwright/package.json').version)"], cwd=ROOT, env=env,
                                                capture_output=True, text=True, timeout=60).stdout.strip() or None
    except (OSError, subprocess.SubprocessError):
        info['nodePlaywright'] = None
    try:
        from importlib.metadata import version
        info['pythonPlaywright'] = version('playwright')
    except Exception:
        info['pythonPlaywright'] = None
    explicit = os.environ.get('CHROMIUM_PATH')
    if explicit and Path(explicit).is_file():
        info.update(chromiumPath=explicit, source='CHROMIUM_PATH')
    else:
        try:
            found = subprocess.run(['node', '-e', "process.stdout.write(require('playwright').chromium.executablePath())"], cwd=ROOT, env=env,
                                   capture_output=True, text=True, timeout=60).stdout.strip()
        except (OSError, subprocess.SubprocessError):
            found = ''
        if found and Path(found).is_file():
            info.update(chromiumPath=found, source='Node Playwright ' + str(info['nodePlaywright']) + ' (CHROMIUM_PATH ' + ('names no file' if explicit else 'unset') + ')')
    if info.get('chromiumPath'):
        env['CHROMIUM_PATH'] = info['chromiumPath']
        try:
            info['chromiumVersion'] = subprocess.run([info['chromiumPath'], '--version'], capture_output=True, text=True, timeout=60).stdout.strip()
        except (OSError, subprocess.SubprocessError):
            info['chromiumVersion'] = None
        checks = {'node': ['node', '-e', "require('playwright').chromium.launch({executablePath: process.env.CHROMIUM_PATH}).then(b => b.close()).then(() => process.exit(0), e => { console.error(e.message); process.exit(1); })"],
                  'python': [sys.executable, '-c', "import os\nfrom playwright.sync_api import sync_playwright\nwith sync_playwright() as p:\n    p.chromium.launch(executable_path=os.environ['CHROMIUM_PATH']).close()"]}
        info['launch'] = {}
        for who, command in checks.items():
            try:
                done = subprocess.run(command, cwd=ROOT, env=env, capture_output=True, text=True, timeout=120)
                info['launch'][who] = 'ok' if done.returncode == 0 else 'failed: ' + (done.stderr.strip().splitlines() or ['?'])[-1][:200]
            except (OSError, subprocess.SubprocessError) as error:
                info['launch'][who] = 'failed: ' + str(error)[:200]
    else:
        info['launch'] = {'node': 'no Chromium found', 'python': 'no Chromium found'}
    return info
environment = chromium_environment()
print('Chromium: ' + str(environment.get('chromiumPath')) + ' · ' + str(environment.get('chromiumVersion')) + ' · source: ' + str(environment.get('source')) +
      ' · launch ' + ', '.join(k + ' ' + v for k, v in environment['launch'].items()) + ' · Playwright node ' + str(environment.get('nodePlaywright')) +
      ', python ' + str(environment.get('pythonPlaywright')), flush=True)
args_idle = args.idle_timeout
index = {'editorSha256':digest,'environment':environment,'results':[],'limits':{'default':limit_for('default-suite'),'suites':{k:limit_for(k) for k in TIMEOUTS},'idle':args.idle_timeout}}

def execute(command, limit, idle):
    """Run one suite. Stops it when it exceeds its time limit, or prints nothing for `idle` seconds (a hang)."""
    proc = subprocess.Popen([str(arg) for arg in command], cwd=ROOT, env=env, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                            text=True, encoding='utf-8', errors='replace', bufsize=1)
    lines, last = [], [time.monotonic()]
    def pump():
        for line in proc.stdout:
            lines.append(line)
            last[0] = time.monotonic()
    reader = threading.Thread(target=pump, daemon=True)
    reader.start()
    start, stopped = time.monotonic(), None
    while proc.poll() is None:
        time.sleep(0.25)
        now = time.monotonic()
        if now - start > limit:
            stopped = 'exceeded its time limit of %d s' % limit
        elif now - last[0] > idle:
            stopped = 'printed nothing for %d s (possible hang)' % idle
        if stopped:
            proc.kill()
            break
    proc.wait()
    reader.join(5)
    return proc.returncode, ''.join(lines), stopped, time.monotonic() - start

def run(name, args, receipt=None):
    limit = limit_for(name)
    try:
        if receipt:
            receipt.unlink(missing_ok=True)
        code, log, stopped, seconds = execute(args, limit, args_idle)
        (output/(name+'.log')).write_text(log.strip()+'\n',encoding='utf-8')
        row = {'suite':name,'passed':code==0 and not stopped,'exitCode':code,'seconds':round(seconds,1),'limit':limit}
        if stopped:
            row['reason']='Stopped: '+stopped+'. See '+name+'.log (output so far).'
            raise StopIteration
        if receipt:
            if not receipt.exists():
                raise ValueError('The suite did not write its evidence file.')
            data = json.loads(receipt.read_text(encoding='utf-8'))
            candidate = data.get('editorSha256',data.get('htmlSha256'))
            if candidate != digest:
                raise ValueError('The evidence file does not identify the tested editor.')
            row.update({key:data[key] for key in ('total','ok') if key in data})
            if isinstance(data.get('passed'),bool):
                row['passed'] = row['passed'] and data['passed']
            elif isinstance(data.get('passed'),int):
                row['checksPassed'] = data['passed']
                row['total'] = data.get('total',len(data.get('checks',[])))
                row['passed'] = row['passed'] and row['checksPassed']==row['total']
            if data.get('ok') is False:
                row['passed'] = False
            if data.get('retried'):
                # A suite that retried something says so in its receipt (native-corpus: a cartridge whose frame went
                # over the emulator's safety stop once). Keep it visible: in the index and on the PASS/FAIL line.
                row['retried'] = data['retried']
        if not row['passed']:
            row['reason']='See '+name+'.log and any corresponding JSON receipt.'
    except StopIteration:
        pass
    except (OSError,ValueError) as err:
        row={'suite':name,'passed':False,'reason':str(err),'limit':limit}
    retried=''.join(' · retried once: %s (%s)' % (r.get('name','?'),r.get('reason','?')) for r in row.get('retried',[]))
    print(('PASS ' if row['passed'] else 'FAIL ')+name+(' (%.0f s)' % row['seconds'] if 'seconds' in row else '')+retried+('' if row['passed'] else ' · '+row.get('reason','')),flush=True)
    return row

def editor_suite(case):
    name,script=case
    receipt=output/(name+'.json')
    return run(name,['node',script,EDITOR,receipt],receipt)

def record(row):
    index['results'].append(row)

record(run('bundle',[sys.executable,ROOT/'app/tools/bundle.py','--check']))
cases = [('DG-runtime',QA/'t/recover.cjs'),('editor',QA/'t/editor.cjs'),('zip-limits',QA/'t/zip-limits.cjs'),('pack-check',QA/'t/pack-check.cjs'),('command-core',QA/'t/command-core.cjs'),('resource-library',QA/'t/resource-library.cjs'),('rom-audit',QA/'t/rom-audit.cjs'),('release-migration',QA/'t/release-migration.cjs'),('pose-streams',QA/'t/pose-streams.cjs'),('cnrom-world',QA/'t/cnrom-world.cjs'),('world-stairs',QA/'t/world-stairs.cjs'),('world-enemies',QA/'t/world-enemies.cjs'),('ai-controls',QA/'t/ai-controls.cjs'),
         ('mmc2',QA/'t/u/mmc2-prefetch.cjs'),('audio-library',QA/'t/u/native-audio-library.cjs')]
for name in ['native-lolo-resources','native-metroid-resources','punch-out','river-city','shadowgate','lolo-audio','metroid-audio','workstation-startup-dom']:
    cases.append((name,APP_TESTS/(name+'.cjs')))
cases.extend([('platform',QA/'platform-review.cjs'),('domains',QA/'domain-review.cjs'),('stage-route',QA/'stage-route.cjs'),('placement',QA/'placement-review.cjs')])
with ThreadPoolExecutor(max_workers=args.jobs) as pool:
    for result in pool.map(editor_suite,cases):
        record(result)
record(run('physical-extractor',['node',ROOT/'tools/extract-cartridge.cjs','--self-test']))
record(run('agent-lab-worker',['node',ROOT/'tools/agent-lab/tests/capture_worker.test.cjs']))
record(run('inventory',[sys.executable,'-m','unittest','discover','-s',ROOT/'tools/inventory/tests','-v']))
# Several suites use the actual default TCP port. Keep them sequential.
for name in ['wallet_crypto','siwe_format','localhost_server','authenticity_guards','rev8_frame_presentation',
             'hosted_defeat_xp_retention','progression_gameplay','native_thrust_controls','pvp_feedback_protocol',
             'shared_sideview','rc2_host_lifecycle']:
    record(run('host-'+name,[sys.executable,ROOT/'tests'/('test_'+name+'.py')]))
if args.extractions:
    receipt=output/'extraction.json'
    record(run('extraction',['node',QA/'extraction-review.cjs',args.extractions.resolve(),receipt,EDITOR],receipt))
    receipt=output/'native-pack-roundtrip.json'
    record(run('native-pack-roundtrip',['node',QA/'native-pack-roundtrip.cjs',EDITOR,receipt,args.extractions.resolve()],receipt))
    receipt=output/'animation-pack.json'
    record(run('animation-pack',['node',QA/'animation-pack-review.cjs',EDITOR,receipt,args.extractions.resolve()],receipt))
if args.cartridges:
    receipt=output/'investigated-library.json'
    record(run('investigated-library',['node',QA/'investigated-library.cjs',EDITOR,receipt,args.cartridges.resolve()],receipt))
    receipt=output/'punch-out-pose-geometry.json'
    record(run('punch-out-pose-geometry',['node',QA/'punch-out-pose-geometry.cjs',EDITOR,receipt,args.cartridges.resolve()],receipt))
    receipt=output/'mmc2-sync.json'
    record(run('mmc2-sync',['node',QA/'mmc2-sync.cjs',EDITOR,receipt,args.cartridges.resolve()],receipt))
    receipt=output/'ninja-stage-table.json'
    record(run('ninja-stage-table',['node',QA/'ninja-stage-table.cjs',EDITOR,receipt,args.cartridges.resolve()],receipt))
    receipt=output/'cad-port-01.json'
    record(run('cad-port-01',['node',QA/'cad-port-01.cjs',EDITOR,receipt,args.cartridges.resolve()]+([str(args.cadeditor.resolve())] if args.cadeditor else []),receipt))
    if args.browser:
        receipt=output/'catalog-persistence.json'
        record(run('catalog-persistence',['node',QA/'catalog-persistence.cjs',EDITOR,receipt,args.cartridges.resolve()],receipt))
        receipt=output/'library-locations.json'
        record(run('library-locations',['node',QA/'library-locations.cjs',EDITOR,receipt,args.cartridges.resolve()]+([str(args.extractions.resolve())] if args.extractions else []),receipt))
        receipt=output/'frame-evidence.json'
        shots = []
        if args.evidence_shots:
            folder = args.evidence_shots.resolve()
            if folder == ROOT or ROOT in folder.parents:
                parser.error('--evidence-shots must be outside the repository (cartridge-derived frames)')
            folder.mkdir(parents=True, exist_ok=True)
            shots = [folder]
        record(run('frame-evidence',['node',QA/'frame-evidence.cjs',EDITOR,receipt,args.cartridges.resolve()]+shots,receipt))
        receipt=output/'agent-lab-background.json'
        record(run('agent-lab-background',['node',QA/'agent-lab-background.cjs',EDITOR,receipt,args.cartridges.resolve()],receipt))
        receipt=output/'project-recovery.json'
        record(run('project-recovery',['node',QA/'project-recovery.cjs',EDITOR,receipt,args.cartridges.resolve()],receipt))
        receipt=output/'one-rom-loop.json'
        record(run('one-rom-loop',['node',QA/'one-rom-loop.cjs',EDITOR,receipt,args.cartridges.resolve()],receipt))
        receipt=output/'catalog-recovery.json'
        # its screenshots show cartridge graphics: only into the evidence folder outside the repository
        record(run('catalog-recovery',['node',QA/'catalog-recovery.cjs',EDITOR,receipt,args.cartridges.resolve()]+([str(shots[0]/'catalog-recovery')] if shots else []),receipt))
        receipt=output/'library-integrity.json'
        record(run('library-integrity',['node',QA/'library-integrity.cjs',EDITOR,receipt,args.cartridges.resolve()]+([str(shots[0]/'library-integrity')] if shots else []),receipt))
        receipt=output/'library-workflow.json'
        record(run('library-workflow',['node',QA/'library-workflow.cjs',EDITOR,receipt,args.cartridges.resolve()],receipt))
        receipt=output/'pose-links.json'
        record(run('pose-links',['node',QA/'pose-links.cjs',EDITOR,receipt,args.cartridges.resolve()]+([str(shots[0]/'pose-links')] if shots else []),receipt))
        receipt=output/'punch-out-pose-links.json'
        record(run('punch-out-pose-links',['node',QA/'punch-out-pose-links.cjs',EDITOR,receipt,args.cartridges.resolve()]+([str(shots[0]/'punch-out-pose-links')] if shots else []),receipt))
        receipt=output/'zelda2-pose-links.json'
        record(run('zelda2-pose-links',['node',QA/'zelda2-pose-links.cjs',EDITOR,receipt,args.cartridges.resolve()]+([str(shots[0]/'zelda2-pose-links')] if shots else []),receipt))
    receipt=output/'native-corpus.json'
    raw_args=['node',QA/'native-corpus.cjs',EDITOR,receipt,args.cartridges.resolve()]
    if args.extractions:
        raw_args.append(args.extractions.resolve())
    record(run('native-corpus',raw_args,receipt))
if args.browser:
    receipt=output/'browser.json'
    record(run('browser',[sys.executable,QA/'browser_review.py','--output',receipt],receipt))
    receipt=output/'image-studio-core.json'
    record(run('image-studio-core',[sys.executable,QA/'image-studio-core.py',EDITOR,receipt],receipt))
    # repository inputs only (a CNROM cartridge Forge builds itself); Chromium for the worker and the import
    receipt=output/'cnrom-investigation.json'
    record(run('cnrom-investigation',['node',QA/'cnrom-investigation.cjs',EDITOR,receipt],receipt))
    # repository inputs only (original synthetic fixtures); its panel screenshot shows no cartridge graphics
    receipt=output/'al-exp-01.json'
    record(run('al-exp-01',['node',QA/'al-exp-01.cjs',EDITOR,receipt,str(output/'al-exp-01-shots')],receipt))
    # repository inputs only (original synthetic fixtures); FCEUX is an external test tool, checks needing it report blocked when absent
    receipt=output/'emulation-forced-blank.json'
    record(run('emulation-forced-blank',['node',QA/'emulation-forced-blank.cjs',EDITOR,receipt]+([str(args.cartridges.resolve())] if args.cartridges else []),receipt))
    receipt=output/'ines-header.json'
    record(run('ines-header',['node',QA/'ines-header.cjs',EDITOR,receipt]+([str(args.cartridges.resolve())] if args.cartridges else []),receipt))
    receipt=output/'al-exp-02.json'
    record(run('al-exp-02',['node',QA/'al-exp-02.cjs',EDITOR,receipt,str(output/'al-exp-02-artifacts')],receipt))
    # AL-REC-01: persistent recovery (synthetic checks always; cartridge checks with --cartridges / --extractions)
    receipt=output/'al-rec-01.json'
    record(run('al-rec-01',['node',QA/'al-rec-01.cjs',EDITOR,receipt]+([str(args.cartridges.resolve())] if args.cartridges else [])+([str(args.extractions.resolve())] if args.cartridges and args.extractions else []),receipt))
    # AL-REC-01 Slice 0: synthetic multi-page fixture always; commercial cartridges with --cartridges (images only with --evidence-shots, outside the repository)
    receipt=output/'cad-port-slice0.json'
    slice0_shots=[]
    if args.cartridges and args.evidence_shots:
        folder=args.evidence_shots.resolve()
        if folder == ROOT or ROOT in folder.parents:
            parser.error('--evidence-shots must be outside the repository (cartridge-derived frames)')
        slice0_shots=[str(folder/'cad-port-slice0')]
    record(run('cad-port-slice0',['node',QA/'cad-port-slice0.cjs',EDITOR,receipt]+([str(args.cartridges.resolve())] if args.cartridges else [])+slice0_shots,receipt))
    # AL-REC-01 Slice 0C: the import workflow (synthetic always; commercial cartridges with --cartridges)
    receipt=output/'import-recovery.json'
    record(run('import-recovery',['node',QA/'import-recovery.cjs',EDITOR,receipt]+([str(args.cartridges.resolve())] if args.cartridges else [])+([str(Path(slice0_shots[0]).parent/'import-recovery')] if slice0_shots else []),receipt))
    # AL-REC-02: authorized inventory, execution controls and continuation evidence, using only the public fixture.
    receipt=output/'al-rec-02.json'
    record(run('al-rec-02',['node',QA/'al-rec-02.cjs',EDITOR,receipt],receipt))
    # AL-AGENT-01: scripted loopback model plus the real paired worker and editor QA.
    receipt=output/'al-agent-01.json'
    record(run('al-agent-01',[sys.executable, QA/'al-agent-01.py', EDITOR, receipt],receipt))
    receipt=output/'library-persistence.json'
    lib_args=['node',QA/'library-persistence.cjs',EDITOR,receipt]+([str(args.extractions.resolve())] if args.extractions else [])
    record(run('library-persistence',lib_args,receipt))
    receipt=output/'library-explorer.json'
    ng_pack=args.extractions.resolve()/'Ninja_Gaiden_U.zip' if args.extractions else None
    record(run('library-explorer',['node',QA/'library-explorer.cjs',EDITOR,receipt]+([str(ng_pack)] if ng_pack and ng_pack.exists() else []),receipt))
index['passed']=all(row['passed'] for row in index['results'])
index['requested']={'privateExtractions':bool(args.extractions),'realBrowser':bool(args.browser),'originalCartridges':bool(args.cartridges),'frameEvidenceScreenshots':bool(args.evidence_shots)}
(output/'index.json').write_text(json.dumps(index,indent=2)+'\n',encoding='utf-8')
print(str(output/'index.json'))
sys.exit(0 if index['passed'] else 1)

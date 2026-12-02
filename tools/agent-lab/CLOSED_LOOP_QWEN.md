# Run the Agent Lab closed-loop demo with local Qwen

AL-AGENT-01 runs one reviewed investigation on the authored `QA/r/game.nes` fixture. The worker and editor perform recovery and QA. Qwen proposes an action, requests intake of the resulting evidence, and proposes a follow-up. The operator approves the execution plan and the evidence bundle separately. The follow-up remains pending review.

## Prerequisites

- A checkout containing the AL-AGENT-01 commit, its two bundled entry files, and `app/build-inputs.json`.
- Python 3.9 or newer and Node 20 or newer. Run commands from the checkout root.
- Node Playwright and its Chromium. Install them once with the commands below.
- An OpenAI-compatible **local HTTP** Qwen endpoint from Atomic Chat, Ollama, or another local server. The exact selected model must appear in `/v1/models`. Keep the worker, launcher and model on the same machine or OS environment. A Windows launcher calling a WSL-only server needs a reachable Windows loopback endpoint. These instructions use PowerShell on the Windows host.
- A fresh demo work directory outside Git. Use a private directory under your OS user account for the worker and browser data. The checked-in fixture is the complete input for this gate.

### 1. Install the browser tooling and check the model

In PowerShell:

```powershell
npm --prefix QA ci
npm --prefix QA install --no-save --package-lock=false playwright@1.62.1
npm --prefix QA exec -- playwright install chromium
$api = 'http://127.0.0.1:1337/v1' # Atomic Chat
(Invoke-RestMethod "$api/models").data | Select-Object -ExpandProperty id
$model = 'paste-the-exact-model-id-listed-above'
```

Load Qwen in Atomic Chat and start its local API first. For Ollama, an already installed model can be checked with:

```powershell
ollama list
$api = 'http://127.0.0.1:11434/v1'
(Invoke-RestMethod "$api/models").data | Select-Object -ExpandProperty id
$model = 'paste-the-exact-ollama-model-id-listed-above'
```

The launcher accepts `http://127.0.0.1`, `http://localhost`, or `http://[::1]` model endpoints. The existing model client uses direct loopback requests and rejects redirects. The worker remains on `127.0.0.1`.

### 2. Prime and start the existing Capture Worker

Run these commands in the first PowerShell window. Replace the demo directory name for each fresh run. The commands explicitly enqueue the fixed 60-frame authorized fixture setup and start the worker. Keep this terminal open.

```powershell
$demo = Join-Path $env:LOCALAPPDATA 'NESForge-Agent-Lab\AL-AGENT-01-demo'
$worker = Join-Path $demo 'worker'
node tools/agent-lab/capture_worker.cjs enqueue --root "$worker" --forge NES_Forge.html --rom QA/r/game.nes --plan tools/agent-lab/fixtures/closed-loop-setup.json
node tools/agent-lab/capture_worker.cjs serve --root "$worker" --forge NES_Forge.html --port 8787
```

Wait for the setup to finish. You can check in another window with `node tools/agent-lab/capture_worker.cjs status --root "$worker"` after setting `$worker` there as well. The sole setup job should be `completed` with a 60-frame receipt. Its evidence remains in the worker. The demo starts with an empty editor library.

Copy the one-time pairing code from the worker window. If it expires, issue a new one with `node tools/agent-lab/capture_worker.cjs pair --root "$worker"`.

### 3. Run and review the demonstration

In the second PowerShell window, set `$api` and `$model` from step 1, then run:

```powershell
$demo = Join-Path $env:LOCALAPPDATA 'NESForge-Agent-Lab\AL-AGENT-01-demo'
$reports = Join-Path $demo 'runs'
python tools/agent-lab/forge_agent.py --closed-loop --rom QA/r/game.nes --forge-root . --output "$reports" --worker http://127.0.0.1:8787 --api "$api" --model "$model"
```

1. Check the displayed fixture, editor hash, local model and worker. Type `RUN`.
2. In the dedicated Forge browser, enter the one-time code into **Background investigation** and select **Pair**. Leave automatic investigation, continuation and import off. Return to the terminal and press Enter. For headless operation, pass `--headless` and enter the code at the hidden terminal prompt instead.
3. Read the first hypothesis and the review showing the exact cartridge, build, plan digest, checkpoint hashes and limits. To approve, type the displayed `EXECUTE <challenge>` exactly. Any other answer declines.
4. If a result has recorded evidence and Qwen requests intake, the terminal displays the receipt-bound bundle digest and frame metadata. Type the displayed `IMPORT <challenge>` to authorize QA intake. The editor keeps the bundle in memory and checks it again before importing.
5. Read the local `closed-loop-*/investigation.json` path printed by the launcher. The `findings` section records the inventory, receipt and deterministic QA results. `model_proposals` contains structured suggestions. The second investigation appears as `followup.state = pending_human_approval`, with the fresh snapshot and checkpoint references. No approval challenge or worker enqueue is issued for it.

A 300-frame proposal from the default setup normally adds one frame for this fixture. Model responses can vary, and a bounded run can finish without usable evidence. Treat a zero-record receipt, a blocked action, and a QA rejection as separate outcomes. A follow-up proposal can remain pending after a zero-result or rejected-evidence investigation. Use the recorded job ID with the worker's existing status or the normal Forge investigation panel if execution was interrupted. The demo does not silently resend an unacknowledged enqueue or run another investigation.

## macOS and Linux command equivalents

Prepare the same Node Playwright Chromium using the `npm` commands above. Then use a private work folder:

```bash
demo_dir="$HOME/.local/share/NESForge-Agent-Lab/AL-AGENT-01-demo"
node tools/agent-lab/capture_worker.cjs enqueue --root "$demo_dir/worker" --forge NES_Forge.html --rom QA/r/game.nes --plan tools/agent-lab/fixtures/closed-loop-setup.json
node tools/agent-lab/capture_worker.cjs serve --root "$demo_dir/worker" --forge NES_Forge.html --port 8787
```

In another shell:

```bash
demo_dir="$HOME/.local/share/NESForge-Agent-Lab/AL-AGENT-01-demo"
api='http://127.0.0.1:1337/v1'
curl -fsS "$api/models"
model='paste-the-exact-model-id-listed-above'
python3 tools/agent-lab/forge_agent.py --closed-loop --rom QA/r/game.nes --forge-root . --output "$demo_dir/runs" --worker http://127.0.0.1:8787 --api "$api" --model "$model"
```

The usual `START_FORGE_AGENTS.cmd` and Windows PowerShell launcher keep their original batch workflow. This demonstration is a separate opt-in command.

## Verify with the deterministic mock-model gate

```powershell
python QA/al-agent-01.py NES_Forge.html "$env:TEMP/forge-al-agent-01.json"
```

This gate starts a scripted HTTP model and exercises the actual signed worker, real browser inventory and QA services. Use its receipt only for deterministic integration acceptance. A live demonstration requires your Qwen endpoint and its own journal. The receipt-free AL-EXP-02 panel issue remains tracked in `docs/architecture/AL_EXP_02_RECEIPT_FREE_PANEL.md`.

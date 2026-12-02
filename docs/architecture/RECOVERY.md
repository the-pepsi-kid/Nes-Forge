# AL-REC-01: persistent ROM recovery and reconstruction

Status: implemented and tested (`QA/al-rec-01.cjs`). Related: [CAD-PORT](CAD_PORT.md),
[Agent Lab experiments](AGENT_LAB_EXPERIMENTS.md), [Frame evidence](FRAME_EVIDENCE.md),
[Emulator compatibility](EMULATOR_COMPATIBILITY.md).

Recovery used to be bounded: a fixed investigation plan ran once per ROM and build, a ROM whose results were in the
library was not investigated again, and graphics counted only when they were established completely. AL-REC-01 makes
recovery persistent and incremental. Investigating a ROM before does not mean it has been recovered completely, and
a ROM whose results are already in the library can still have more to find.

## 1. Restrictions, and what replaced them

| Restriction (where) | Why it existed | Replacement |
|---|---|---|
| Experiments only on synthetic fixtures (`ExperimentRunner.run`, `MetatileDiscovery.discover`, experiment panel) | Slice 1 did not handle commercial cartridges: their banking, private data or approval | `contract.authorize`: a synthetic fixture as before; or a locally supplied cartridge that meets all of these: privacy `"private"`, a supported mapper (0, 1, 2, 3, 4, 7), and the user's explicit approval for that cartridge's SHA-256. The bus observer translates bank-switched PRG addresses to file offsets. Archaic headers are read by the shared rule. Trials still run temporary variants of the immutable original. The panel command `experiment.discoverMetatiles` takes `approve: true` from the person running it. Forge's own fixtures keep the strict header rule: a dirty header tail on a synthetic fixture is damage and is refused, as AL-EXP-01 requires. |
| Sandbox NROM only (`experiment-sandbox.js`) | as above | Supported mappers. Recovery runs (`explore` requests) accept any mapper the emulator loads. |
| A ROM whose results are in the library is not investigated again (`investigation-panel.js`) | To avoid repeating identical work | An explicit option, *Keep recovering ROMs already in the library*. With it, Forge queues a continuation plan. Without it, the notice says how to continue. A manual *Investigate selected ROM* of an already investigated ROM continues instead of returning the finished job. |
| Job reuse when the ROM, plan and build match (`capture_worker.cjs`) | Deduplication | Kept for identical work. A continuation plan names the exploration archive it starts from, so new evidence makes a new plan. A converged exploration completes, with its stop reason. |
| Fixed plans (`plans/*.json`) | No evidence to plan from | Generated continuation plans (`--plan continue`, `--plan deep`, or `plan: "continue"` from Forge) with `explore` targets. In the editor, every run plans from the ledger: it resumes the archive, and earlier signatures are not new again. |
| CAD-PORT `PROJECT_PAGES = 12` | A Forge scene carries its own 256-tile sheet, so project memory grows with pages | Every page with established graphics is editable, in linked project parts of 12 pages. The resource lists its parts. TMNT: 157 editable pages before, 308 after. |
| Graphics only from a completely established CHR table (`graphicsOf`, all 256 tiles) | A partial table cannot draw every page | Used tile by tile: a page is drawn when every tile it uses is established. Runtime captures also give translated screens *captured graphics* (below). |
| No editable copies from partially recovered resources | Same | Partial tables, captured graphics, and every runtime capture (a validated editable scene) give editable copies. Each says which kind of graphics it has. |

## 2. The recovery ledger (`src/services/recovery-ledger.js`)

There is one record per cartridge (by SHA-256), in its own IndexedDB database (`nes-forge-recovery`). Investigation
jobs are recorded apart from it. A finished job or run never marks the cartridge recovered. The record holds:

- **Known signatures:**
  - nametable 8×8-tile blocks (with attributes);
  - CHR RAM tiles, or CHR ROM 1 KiB banks;
  - palettes;
  - sprite patterns;
  - translated screens seen.
- **Observations:** library entry ids, with why each was new, whether it rebuilt without difference, and which
  translated screens it shows.
- **Graphics:** traced CHR RAM captures, with per-tile classes, the routines that wrote them, and the tiles writable
  to PRG.
- **Investigations:** every run, with its mode, budget, the states it resumed from, its stop reason and what it added.
- **Sessions:** gameplay recordings.
- **Other records:** experiments, failed hypotheses, blocking conditions, and the recommended next investigations
  with the reason for each.
- **Separate stores:**
  - *archives*: machine states of distinct game situations, as starting points, with the input path from power-on
    where one is known;
  - *displayed*: what frames displayed when translated screens were seen in them.

## 3. Incremental investigation

The **explorer** (`src/services/recovery-explorer.js`) runs in an isolated copy of the editor (the experiment sandbox,
or an Agent Lab page). It refuses the editor's own emulator, and it stops the page's emulation loop, so that input
paths replay exactly.

**Starting points.** On a cartridge's first run, five power-on input scripts are played from reset and sampled every
30 frames. Later runs start from the archive.

**Each step:**
1. Choose a state, favouring rarely visited and recently productive ones.
2. Restore it.
3. Play an input macro: walk, run, jump, climb, menus, or seeded random input.

**What counts as new:**
- 3 or more new layout blocks;
- 8 or more new CHR RAM tiles, or a new CHR ROM bank;
- a new palette;
- 4 or more new sprite patterns;
- a translated screen not seen before.

Each new observation is recorded with Forge's frame evidence: a state snapshot, plus an editable scene rebuilt from it
and compared with the rendered frame pixel for pixel.

**Budgets:** frames, wall time, states, observations and state bytes.

**Stop reasons:**
- a budget is exhausted;
- the user paused or cancelled;
- *converged*: many steps in a row found nothing new. This is reported as a stop reason, not as complete recovery.

**Controls** (ROM recovery panel, and the `recovery.*` commands):

| Control | What it does |
|---|---|
| Continue Recovery | 20,000 frames |
| Investigate Missing Resources | 30,000 frames, more states |
| Deep Recovery | 90,000 frames, with CHR RAM tracing |
| Retry Unresolved Resources | Another seed, with tracing |
| Investigate Current Emulator State | Captures what the user's emulator shows and keeps the state as a starting point. It never advances or restarts the user's emulator. |
| Record Gameplay for Recovery | While the user plays, new situations become observations and starting points. Bank changes and area transitions are counted. When recording starts at power-on, the starting points are replayable and traceable. Frames that show a translated (CAD-PORT) screen store the display state taken at the entry of the game's NMI handler. When recording stops, the translated layouts are rebuilt with those captures, and the panel names the pages that gained graphics and offers to open them. One capture is written at a time. A frame already in the library is not added again. Failed captures are reported in the panel, in the ledger's blockers and in the console. |
| Pause | Keeps the states |
| Resume | Continues from the kept states |
| Cancel | Keeps what was found |

After a run, the cartridge's CAD-PORT pack is rebuilt with the new evidence, and it replaces the earlier pack.

### The import workflow (Slice 0C, `src/ui/import-recovery.js`)

Importing a ROM with *Open ROM / project / ZIP* shows a **Recovery for this cartridge** section in the Project intake.
Every store uses the cartridge's SHA-256 as its identity: the Resource Library shelf, the recovery ledger, the
CAD-PORT pack, and the prepared ROM project (`nativeGame.sourceSha256`, `investigation.source.sha256`).

**The inventory** comes from `RecoveryLedger.inventory(sha)`. It reads the ledger, the reconstruction report, the
cartridge's translated-layout pack (`CadPortRecovery.inLibrary`) and its captured frames, and stores nothing itself.
- Each resource is *available* (editable resources exist), *partial* (evidence exists, but nothing editable or not
  every page) or *unresolved*.
- Translated definitions without graphics on a CHR RAM cartridge are named as missing runtime graphics.
- A reimport recognizes earlier recovery evidence from the persistent stores: runs, captured frames, and pages with
  captured graphics.

**Recover missing resources** offers three of the existing runs:
- *Quick*: Continue Recovery.
- *Standard*: Investigate Missing Resources.
- *Deep*: Deep Recovery.

The section shows progress, reads the inventory again when the run ends, and names what is new.

**Opening resources:**
- *Open* opens a translated layout's project part.
- *Open latest as a new scene* adds a captured frame to the open project.
- *Open ROM project* prepares and imports the project in place. It uses the RE workspace's preparation
  (`InvestigationUI.preview`) and transactional replacement (`importProject`), through the intake's `prepared-project`
  route.
  - A portable ROM project now carries the cartridge's recovered scenes (`CadPortRecovery.editableScenes`: whole
    parts, up to 24 scenes). The empty *Scratchpad · source CHR RAM unresolved* scene is created only when nothing
    is recovered.
  - Native profiles (for example Mega Man's native resources) prepare their own project, as before.

**Edits are kept:**
- Recovery never changes the open project.
- *Add new recovered scenes to the open project* adds only scenes it does not have, identified by definition,
  screen and page. It adds up to 24 per click, in one undo step, and never replaces a scene already in the project.

**What can be written back.** The section separates the two kinds of resource:
- *Captured or translated copies*: recovered pages and captured frames. No writer puts them into the cartridge.
- *Native-writable resources*: a recognized native profile writes them back.

The original ROM bytes are always preserved. Build output is the unchanged ROM unless a native writer applies.

## 4. Dynamic CHR RAM recovery (`src/re/recovery-trace.js`, `src/re/chr-provenance.js`)

The tracer wraps the instruction step, CPU read, CPU write and PPU write in the isolated copy. It follows the origin
of every byte value through:
- registers, including the carry flag (bit-stream decoders move data through it);
- internal and cartridge RAM;
- code running in RAM (Battletoads uploads graphics from RAM-resident routines);
- operands patched into that code.

For every CHR RAM byte it keeps:
- the origin of the byte's value;
- the routine that wrote it;
- how often it was written;
- how many contents the tile slot held.

It also logs upload batches and mapper writes. A capture associates the CHR RAM with what the PPU shows at that moment:
nametables, attribute tables, palettes, PPU registers and scroll, and the PRG and CHR banks with file offsets.

**Tile classes:**

| Class | Meaning |
|---|---|
| direct | Copied from PRG: one 16-byte run, two 8-byte planes, or decoded bit by bit and equal to PRG bytes |
| transformed | Inverted or mirrored copies, or 1 bpp graphics expanded with a constant plane |
| compressed | Run-length, literal bytes with generated runs, VRAM back-references, or arithmetic on PRG data |
| procedural | Generated without PRG data |
| assembled | Mixed origins in one tile |
| untraced | Written before tracing; located by content where possible |

A *rewritten* flag marks slots that held several contents during the trace.

**Writeback** (`chr-provenance.writeback`):
- Direct tiles are written into PRG whole.
- Some copied bytes are also tested by the decoder: compared with a value, bit-tested, or branched on as zero or sign.
  Battletoads' level graphics are such an escape-coded stream. These tiles are marked *checked*, and an edit is written
  only if every tested property of each byte is kept. Otherwise it is refused, with the byte and the test named. In the
  acceptance probe, the three edits that turned a byte into an escape value (`$5B` or `$5D`) broke the stream before
  this rule; with it they are refused, and the seven accepted edits all reach the game's CHR RAM.
- Plane expansions accept edits that keep the filled plane.
- Run-encoded tiles accept edits that keep their generated bytes.
- Other classes are refused, with the reason.

The acceptance suite writes back a traced Battletoads tile and replays the game. The tile the game uploads is the edit.

**Two kinds of editable graphics, kept apart:**
- **Captured graphics:** exact for the frame they were captured at, and editable as a scene. They are not traced to the
  cartridge.
- **Fully traced native graphics:** writable back into the cartridge.

## 5. Scenes and world organization

**Scenes.**
- Every runtime capture is a validated editable scene.
- CAD-PORT pages are split into linked parts.
- Translated screens seen at runtime get the capture's background CHR and palette, so they are drawn and editable.

**Displayed state.** The explorer samples what a frame *displayed* at the entry of the game's NMI handler. By the end of
the emulated frame, a game such as Battletoads has already started writing the next frame's nametables. Matching at
frame end missed Battletoads Level 1 entirely; at NMI entry it matches on every frame. Recovery runs and gameplay
recording take this state the same way (`RecoveryExplorer.displayedNow`). *Investigate Current Emulator State* still
reads the state at frame end.

**World organization.** This comes from the transitions a run observed:
- **Areas:** palettes the game used.
- **Scrolling:** scroll-register changes within an area.
- **Transitions:** changes of area, with the inputs that caused them.
- **Order:** the earliest frame from power-on at which each area was reached.

Limits: areas that share a palette are not told apart, and screens are not stitched into continuous maps.

## 6. Experiments on locally supplied cartridges

The AL-EXP-02 method runs unchanged on approved local cartridges:
- immutable original;
- isolated sandbox sessions;
- temporary mutation variants;
- sealed receipts;
- repeatability checks before any claim;
- explicit approval before promotion;
- frame, wall-time and evidence budgets.

Exported evidence for private plans carries hashes, offsets and outcomes, never cartridge bytes. Supported mappers are
0, 1, 2, 3, 4 and 7. MMC2 (Punch-Out) is refused, with the reason.

Trace comparison changed in one respect. A trace capped at 100,000 events says nothing about the events after its cap,
so two traces are now compared only up to the earliest frame both recorded. Long commercial runs reach the cap, and a run
restored from a checkpoint reaches it later. Before the change, the repeatability check failed on that artefact alone.

## 7. Reconstruction report (`RecoveryLedger.assess`, command `recovery.report`)

The report covers fourteen categories:
- CHR graphics;
- palettes;
- metatiles;
- screens;
- level layouts;
- world transitions;
- sprites;
- metasprites;
- animations;
- entities;
- collision;
- audio;
- gameplay logic;
- native ROM writeback.

**Levels counted for each category:** captured, decoded, editable, independently verified and writable, each with its
basis.

**Pixel comparison:** how many runtime captures rebuild without difference.

**Graphics coverage:**
- CHR ROM: banks seen in use, against banks in the cartridge;
- CHR RAM: tiles seen, and the latest traced classification.

**Verdict:** always starts *Not reconstructed 1:1*. It names the categories with nothing recovered. A category counts
only with evidence, never because library entries exist.

## 8. Measurements

- `tools/al-rec/measure.cjs`: library, plus one Agent Lab job with the plan the worker chooses. The pre-implementation
  baseline is in `QA/fixtures/al-rec-01/baseline.json`.
- `tools/al-rec/recover.cjs`: the same cartridges after implementation, in the real editor. It runs the usual import
  and the existing extraction pack, then Continue Recovery, then a traced continuation from the first run's states.
- Both record counts and hashes only.

## 9. Limits

- **Translated layouts:** objects, level layouts and collision from CadEditor are still not translated (CAD-PORT
  limits).
- **No game-specific knowledge:** entities, collision rules and gameplay logic have no general recovery. The ledger
  lists them as blocked, with that reason.
- **Exploration finds what its inputs reach:** stages behind passwords, item requirements or skilled play need gameplay
  recording or game-specific seeds.
- **Writeback of compressed graphics** is limited to edits that keep the encoder's generated bytes. Re-encoding needs
  the game's encoder.
- **World maps** are organized by area, scrolling and transitions. Screens are not stitched.
- **Commercial discovery:** the metatile finder's hypotheses (2×2 tables) did not explain Castlevania's or Mega Man 2's
  blocks in the inputs tried. Those runs end inconclusive, every tested hypothesis falsified, and nothing is claimed.

## AL-REC-02 agent execution contract

The existing command registry exposes `recovery.inventory({sha256})`. It returns
`NESForgeRecoveryInventory` v1 from the same ledger and library as the intake. The SHA-256 is required.
If Forge has the cartridge bytes, inventory verifies their SHA-256 before using them for mapper or
native-adapter metadata. The result contains resource states, counts, evidence identifiers and
provenance metadata. It contains no cartridge bytes. An agent needs access to the editor profile
containing the ledger and Resource Library. The isolated local CLI can describe the schema and read
its own session.

The four `recovery.continue`, `recovery.missing`, `recovery.deep` and `recovery.retry` commands
accept an optional integer `frames` from 1 through their existing mode limits of 20,000, 30,000,
90,000 and 20,000 respectively. The explorer charges cold boot scripts and continuation macros
against one frame budget. It checks the monotonic clock and stop signals before advancing frames.
The state cap counts encoded archive cells, and the observations cap is enforced before capture.
A sub-seed budget returns a valid bounded stop, including zero cells when appropriate. Browser
CHR-RAM tracing uses the same deadline and frame allowance as discovery, with part of the allowance
reserved for replay. Receipts distinguish exploration and trace frames. A frame already started
can finish before the next deadline check. Capture serialization and receipt publication are
bookkeeping and can finish after the execution deadline.

The worker independently validates `NESForgeCapturePlan` v1 and any cartridge hash match before
queueing. Local or paired authority and existing review boundaries apply. The typed
`experiment.discoverMetatiles.approve` flag still requires affirmative approval for an owner-local
cartridge. The `library.completeCatalog.manual` and `recovery.record.on` arguments are booleans.
Exploration-only worker plans skip the separate capture-plan boot. Legacy scripted capture jobs
retain their existing boot, target and cold-checkpoint paths.

| Worker operation | Behavior |
| --- | --- |
| Pause and resume | A queued pause takes effect immediately. A running pause preserves the completed target and stops before another begins. A later resume starts the first unfinished target, including after a worker restart. |
| Cancel | An active exploration polls for cancellation and can return partial evidence. A legacy scripted capture applies the control at the target boundary. Cancellation takes priority over pause. |
| Progress and terminal writes | Short serialized filesystem transactions preserve a control accepted by another worker request or CLI process. Recovery after a worker restart applies any control left in the job snapshot. |
| Continuation state | Each referenced checkpoint binds ROM and editor build and seals archive and known signatures in one snapshot. Evidence and checkpoint are staged before the atomic job receipt. An unreferenced staged file cannot become a continuation. Missing, damaged or mismatched checkpoints cause a reported cold recomputation. Unsealed AL-REC-01 archive files remain on disk for inspection. |
| Receipt | `jobs[].exploration` in `/status` and `job.exploration` in a `NESForgeInvestigationResults` v1 bundle carry additive `NESForgeRecoveryContinuationReceipt` v1 objects. They contain ROM, build, plan and target digests, outcome, stop code and reason, executed frames and budget, and observed/recorded counts. The checkpoint records the requested and actual input archive digests, staleness, disposition, reason and output digests. A zero-frame stop can carry the input checkpoint forward. A job retains the latest committed checkpoint file and keeps earlier receipts. |

The editor applies the existing `library.importInvestigation` validation and idempotent import rules.
Worker execution and Forge replay are same-engine evidence. Independent verification and any
promotion still require their own review. The standalone editor uses offline bundled modules.
Forge Image Engine remains the shared graphics processing direction. See the separate
[AL-EXP-02 receipt-free panel issue](AL_EXP_02_RECEIPT_FREE_PANEL.md).

### Owner-pinned continuations

AL-AGENT-01 uses the existing one-target explore plan with an exact cartridge match. An optional
`explore.requireCheckpointSha256` binds the continuation to both `explore.from` (the archive digest)
and the sealed checkpoint digest. The worker checks the first target at enqueue and checks each
pinned target again before exploration. A mismatch blocks the authorized run. Unpinned recovery
plans retain their existing checkpoint recovery behavior. A restored receipt includes
`checkpoint.inputCheckpointSha256` alongside the input archive digest.

The Agent Lab demo observes the approved job through the existing pairing, stages its exact bundle
inside the editor, and submits it with separate operator approval through `library.importInvestigation`.
Model proposals and deterministic evidence remain separate in the local investigation journal.
See [the local demo guide](../../tools/agent-lab/CLOSED_LOOP_QWEN.md).

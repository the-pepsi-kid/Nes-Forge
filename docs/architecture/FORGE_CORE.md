# Forge Core

Forge Core gives the studio and CLI a shared project, build and cartridge workflow. The NES target uses the existing `NESForge` project format, compiler, source intake and emulator. Existing project JSON and extraction-pack project entries continue to open through the same project store.

## Source baseline

- `7fed139` is the public Studio Restore baseline.
- `a2e50a8`, `0d94044` and `4519116` are the saved Slice 0C, AL-REC-02 and AL-AGENT-01 source checkpoints included here.
- Image Studio Extension 13 contributes the image optimizer, seven artwork profiles, Method Brush, native attribute and sprite edits, layer locks, and the integrated Scene preview.

## Targets

The workflow lives in `app/src/core/workspace.js`. A target registers its project reader, compiler and cartridge operations. Project recognition runs on the document format. When the caller supplies cartridge bytes without a target, registered targets recognize the container. An ambiguous match requires a target selection.

`app/src/platforms/nes/target.js` connects the NES store, compilers and runtime to those operations. The NES artwork modules live beside the adapter and keep their own mapper, graphics, palette and sprite rules. Detached builds return cartridge bytes without replacing the open project's compiled artifact. Agent Lab still uses its existing provenance, worker and review contracts.

NES is the installed target. SNES, GB, GBC, GBA, Genesis and Game Gear can each register their own project reader, compiler and emulator when those implementations are ready.

## Artwork workflow

In Edit, choose **Upload Image** to fit and optimize a source image in Image Studio. Choose **Image Studio** to open the selected artwork scene. **Apply to project** validates the draft and records one undoable edit. **Save As**, **Build** and **Play** use the same saved scene data. NES gameplay projects can use **Tools → Artwork → Quick tile import** for ordinary tile graphics. The advanced artwork profiles compile a static cartridge viewer.

## Checks

```sh
npm ci --prefix QA
python3 app/tools/bundle.py --check
node QA/t/command-core.cjs NES_Forge.html
python3 QA/verify.py --browser
```

The browser artwork check downloads a portable project, reopens it, downloads the rebuilt ROM and compares the output frame to the draft. It also boots the downloaded MMC3 cartridge in JSNES. Forge's MMC5 emulator path covers its own extended-art cartridge profile.

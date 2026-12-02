/* NES owns the .nesforge schema, mapper decisions, compilers and emulator state. */
(() => {
  'use strict';
  const services = Forge.services;
  const buttons = Object.freeze({a: 1, b: 2, select: 4, start: 8, up: 16, down: 32, left: 64, right: 128});
  const keys = {a: 'KeyZ', b: 'KeyX', select: 'ShiftLeft', start: 'Enter',
    up: 'ArrowUp', down: 'ArrowDown', left: 'ArrowLeft', right: 'ArrowRight'};

  function load(bytes, {name, initialFrames}) {
    const header = parseRomHeader(bytes);
    if (!services.EmulatorBridge.loadRom(bytes, name, initialFrames)) {
      throw Error('The NES emulator could not load ' + (name || 'this cartridge'));
    }
    return {loaded: true, mapper: header.mapper, prgBytes: header.prgSize};
  }

  function frames(count) {
    if (!emu.loaded) throw Error('No ROM loaded in the emulator.');
    const tab = S.tab;
    S.tab = 'emu';
    try {
      for (let i = 0; i < count; i++) emuRunFrame();
    } finally {
      S.tab = tab;
    }
    return {frame: emu.frameCount ?? null};
  }

  function screen() {
    const frame = emu.frameBuffer;
    if (!frame) throw Error('No frame yet.');
    return {width: 256, height: 240, format: 'rgba',
      bytes: new Uint8Array(frame.buffer, frame.byteOffset, frame.byteLength)};
  }

  function setInput(input) {
    const entries = Object.entries(input);
    for (const [name, down] of entries) {
      if (!Object.hasOwn(keys, name)) throw Error('Unknown button ' + name);
      if (typeof down !== 'boolean') throw Error(name + ' must be true or false');
    }
    for (const [name, down] of entries) {
      if (down) emuKeys[keys[name]] = true;
      else delete emuKeys[keys[name]];
    }
    return {held: Object.keys(buttons).filter(name => emuKeys[keys[name]])};
  }

  Forge.core.register({
    id: 'nes',
    title: 'Nintendo Entertainment System',
    extension: '.nes',
    project: {
      matches: project => project?.format === 'NESForge' ||
        (project?.format === undefined && Array.isArray(project?.scenes)),
      open: (project, options) => services.ProjectStore.load(project, options),
      save: options => services.ProjectStore.serialize(options)
    },
    build: {
      compile: ({project, options}) => project === undefined ?
        services.RuntimeCompiler.compile(options) : services.RuntimeCompiler.compileDetached(project, options),
      commit: artifact => services.RuntimeCompiler.commit(artifact)
    },
    cartridge: {
      matches: bytes => InesHeader.inspect(bytes).valid,
      inspect: (bytes, name) => services.ProjectGateway.inspect(bytes, {name}),
      load
    },
    emulator: Object.freeze({
      buttons, frames, screen, setInput,
      reset() {
        services.EmulatorBridge.reset();
        return {reset: true};
      }
    })
  });
})();

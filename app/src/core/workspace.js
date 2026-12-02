/* Project and cartridge workflow shared by the studio, CLI and installed targets. */
(function (root, createWorkspace) {
  if (typeof module !== 'undefined' && module.exports) module.exports = createWorkspace;
  else (root.Forge ||= {}).core = createWorkspace();
})(globalThis, function createWorkspace() {
  'use strict';

  const targets = new Map();
  const documentLimit = 64 * 1024 * 1024;

  function register(adapter) {
    if (!/^[a-z][a-z0-9-]*$/.test(adapter?.id || '') || !adapter.title ||
        !/^\.[a-z0-9]+$/.test(adapter.extension || '') || targets.has(adapter.id)) {
      throw Error('Invalid or duplicate Forge target');
    }
    for (const [group, methods] of Object.entries({
      project: ['matches', 'open', 'save'],
      build: ['compile', 'commit'],
      cartridge: ['matches', 'inspect', 'load']
    })) {
      if (methods.some(method => typeof adapter[group]?.[method] !== 'function')) {
        throw Error(`Target ${adapter.id} is missing a ${group} operation`);
      }
    }
    const installed = Object.freeze({
      ...adapter,
      project: Object.freeze({...adapter.project}),
      build: Object.freeze({...adapter.build}),
      cartridge: Object.freeze({...adapter.cartridge})
    });
    targets.set(installed.id, installed);
    return installed;
  }

  function target(id) {
    const installed = targets.get(id);
    if (!installed) throw Error(`Forge target "${id}" is unavailable`);
    return installed;
  }

  function match(group, input) {
    const matches = [...targets.values()].filter(adapter => adapter[group].matches(input));
    if (!matches.length) throw Error(`No installed Forge target recognizes this ${group}`);
    if (matches.length > 1) throw Error(`Multiple Forge targets recognize this ${group}. Select a target.`);
    return matches[0];
  }

  function projectTarget(id, project) {
    if (id !== undefined) return target(id);
    if (typeof project === 'string') {
      if (project.length > documentLimit) throw Error('Project exceeds the workspace read limit');
      project = JSON.parse(project);
    }
    return match('project', project);
  }

  function openProject({target: id, project, options}) {
    return projectTarget(id, project).project.open(project, options);
  }

  function saveProject(id, options) {
    return target(id).project.save(options);
  }

  function build({target: id, project, options, commit = false} = {}) {
    if (commit && project !== undefined) throw Error('A detached build cannot replace the workspace artifact');
    const adapter = projectTarget(id, project);
    const artifact = adapter.build.compile({project, options});
    if (!(artifact?.rom instanceof Uint8Array) || !artifact.rom.length) {
      throw Error(`${adapter.title} did not emit cartridge bytes`);
    }
    if (commit) adapter.build.commit(artifact);
    return artifact;
  }

  function cartridgeTarget(id, bytes) {
    if (!(bytes instanceof Uint8Array)) throw Error('Cartridge input must be bytes');
    return id === undefined ? match('cartridge', bytes) : target(id);
  }

  function inspectCartridge({target: id, bytes, name}) {
    return cartridgeTarget(id, bytes).cartridge.inspect(bytes, name);
  }

  function loadCartridge({target: id, bytes, name, initialFrames = 0}) {
    return cartridgeTarget(id, bytes).cartridge.load(bytes, {name, initialFrames});
  }

  return Object.freeze({
    register, target, openProject, saveProject, build, inspectCartridge, loadCartridge,
    targets: () => [...targets.values()].map(({id, title, extension}) => ({id, title, extension}))
  });
});

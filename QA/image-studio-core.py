"""Test the standalone editor's artwork import, edit, portable save and cartridge playback."""
import hashlib
import json
import os
from pathlib import Path
import struct
import subprocess
import sys
import tempfile
import zlib

from playwright.sync_api import sync_playwright


def fixture_png():
    def chunk(kind, data):
        return struct.pack('>I', len(data)) + kind + data + struct.pack('>I', zlib.crc32(kind + data))

    width, height = 320, 200
    rows = []
    for y in range(height):
        pixels = bytearray()
        for x in range(width):
            pixels.extend((x % 256, y % 256, 28 + ((x // 20 + y // 16) % 2) * 172))
        rows.append(b'\0' + pixels)
    header = struct.pack('>IIBBBBB', width, height, 8, 2, 0, 0, 0)
    return b'\x89PNG\r\n\x1a\n' + chunk(b'IHDR', header) + chunk(b'IDAT', zlib.compress(b''.join(rows))) + chunk(b'IEND', b'')


def command(page, name, args=None):
    reply = page.evaluate('([name,args]) => Forge.commands.run(name, args)', [name, args])
    assert reply['ok'], reply.get('error')
    return reply['result']


def open_editor(context, editor, errors):
    page = context.new_page()
    page.on('pageerror', lambda error: errors.append(str(error)))
    page.on('dialog', lambda dialog: dialog.accept())
    page.goto(editor.as_uri(), wait_until='load')
    page.wait_for_function('window.Forge?.commands && document.querySelector("#studioBar")')
    return page


def test(editor, directory):
    errors = []
    options = {'executable_path': os.environ['CHROMIUM_PATH']} if os.environ.get('CHROMIUM_PATH') else {}
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(**options)
        context = browser.new_context(viewport={'width': 1440, 'height': 1050}, accept_downloads=True)
        # Exercise the editor's browser-download path in a headless session.
        context.add_init_script("Object.defineProperty(window, 'showSaveFilePicker', {value: undefined})")
        page = open_editor(context, editor, errors)
        old_project = command(page, 'project.save')['json']
        page.locator('#fileIn').set_input_files({'name': 'native-art.png', 'mimeType': 'image/png', 'buffer': fixture_png()})
        dialog = page.locator('#forgeImageStudio')
        dialog.get_by_role('button', name='Apply to project').wait_for()
        page.wait_for_function("document.querySelector('#imageStudioStatus').textContent.startsWith('Candidate rebuilt')", timeout=120000)
        assert command(page, 'project.save')['json'] == old_project
        dialog.get_by_label('Build selected scene only').check()
        dialog.locator('#imageStudioNativeTool').select_option('attribute')
        dialog.locator('#imageStudioAttributeInk').select_option('3')
        canvas = dialog.locator('#imageStudioCandidate')
        canvas.scroll_into_view_if_needed()
        bounds = canvas.bounding_box()
        page.mouse.click(bounds['x'] + bounds['width'] * 0.51, bounds['y'] + bounds['height'] * 0.51)
        assert 'Attribute stroke:' in dialog.locator('#imageStudioStatus').inner_text()
        dialog.locator('#imageStudioLayer').select_option('composite')
        preview = canvas.evaluate('(canvas) => canvas.toDataURL()')
        dialog.get_by_role('button', name='Apply to project').click()
        dialog.wait_for(state='hidden')
        project = json.loads(command(page, 'project.save')['json'])
        artwork = project['scenes'][project['activeScene']]
        assert artwork['captureMeta']['imageStudio']['originalFilename'] == 'native-art.png'
        assert artwork['captureMeta']['imageStudio']['sourcePNG'].startswith('data:image/png;base64,')
        command(page, 'project.undo')
        assert len(json.loads(command(page, 'project.save')['json'])['scenes']) == len(json.loads(old_project)['scenes'])
        command(page, 'project.redo')
        before = command(page, 'build.check')
        assert before['backend'] == 'native-art'

        # Read the actual portable file produced by the Save As workflow.
        page.locator('#studioSaveAs').click()
        with page.expect_download() as download:
            page.locator('#forgeSaveBrowser').click()
        project_file = directory / download.value.suggested_filename
        download.value.save_as(project_file)

        fresh = open_editor(context, editor, errors)
        fresh.locator('#projectGatewayFile').set_input_files(project_file)
        fresh.locator('#projectGateway-project').click()
        fresh.locator('#studioMode-build').click()
        fresh.locator('.bd-ok').wait_for()
        assert command(fresh, 'build.check')['sha256'] == before['sha256']
        with fresh.expect_download() as download:
            fresh.get_by_role('button', name='Download ROM', exact=True).click()
        cartridge = directory / download.value.suggested_filename
        download.value.save_as(cartridge)
        assert hashlib.sha256(cartridge.read_bytes()).hexdigest() == before['sha256']
        fresh.locator('#studioMode-play').click()
        fresh.wait_for_function('emu.loaded && emu.mapper === 4 && emu.frameCount > 30')
        output_frame = fresh.evaluate('''() => {
            const canvas = document.createElement('canvas');
            canvas.width = 256;
            canvas.height = 240;
            canvas.getContext('2d').putImageData(new ImageData(emu.frameBuffer, 256, 240), 0, 0);
            return canvas.toDataURL();
        }''')
        assert output_frame == preview
        assert not errors, errors
        browser.close()

    # An independent emulator runs the exact downloaded mapper-4 cartridge.
    subprocess.run(['node', '-e', '''
        const fs = require('node:fs');
        const assert = require('node:assert/strict');
        const {NES} = require('./QA/node_modules/jsnes');
        let frame;
        const nes = new NES({onFrame: pixels => { frame = pixels; }});
        nes.loadROM(fs.readFileSync(process.argv[1]));
        for (let i = 0; i < 45; i++) nes.frame();
        assert.ok(new Set(frame).size > 4, 'Independent emulator did not render the artwork');
    ''', str(cartridge)], cwd=Path(__file__).resolve().parents[1], check=True)
    return before['sha256']


if __name__ == '__main__':
    editor, receipt = (Path(arg).resolve() for arg in sys.argv[1:])
    with tempfile.TemporaryDirectory(prefix='forge-artwork-') as temporary:
        rom_hash = test(editor, Path(temporary))
    result = {'editorSha256': hashlib.sha256(editor.read_bytes()).hexdigest(),
              'passed': True, 'romSha256': rom_hash}
    receipt.write_text(json.dumps(result, indent=2) + '\n')
    print('PASS Upload → attribute edit → apply → undo/redo → portable save/reopen → build/download → Forge and JSNES')

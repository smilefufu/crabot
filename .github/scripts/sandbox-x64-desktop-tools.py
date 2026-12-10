"""Fixed, private QA client and pinned SSH transport for one disposable VM."""
from pathlib import Path
import hashlib
import json
import os
import shutil
import socket
import subprocess
import tarfile
import urllib.request


def prepare(temporary, stage, archive, scripts):
    uid, gid = temporary.stat().st_uid, temporary.stat().st_gid
    assert uid > 0
    chrome = Path('/usr/bin/google-chrome')
    assert chrome.is_file() and os.access(chrome, os.X_OK)
    chrome_real = chrome.resolve(strict=True).stat()
    # This is only the unprivileged QA client; it never executes as Root.
    chrome_identity = {'uid': chrome_real.st_uid, 'gid': chrome_real.st_gid,
                       'mode': oct(chrome_real.st_mode & 0o7777)}
    print('CRABOT_X64_QA_BROWSER_FILE ' + json.dumps(chrome_identity), flush=True)
    viewer = temporary / 'crabot-x64-viewer'
    viewer.mkdir(mode=0o700)
    os.chown(viewer, uid, gid)
    driver = viewer / 'driver-source'
    driver.mkdir(mode=0o700)
    driver_archive = viewer / 'driver.tgz'
    with urllib.request.urlopen('https://registry.npmjs.org/playwright-core/-/playwright-core-1.63.0.tgz', timeout=45) as response:
        data = response.read(4 * 1024**2)
    assert len(data) == 3123044 and hashlib.sha256(data).hexdigest() == '208593d4e1bcd8f8fe5f869cad1cc332dc7f1d70dc1d58c102dc3ac36e30f26c'
    driver_archive.write_bytes(data)
    with tarfile.open(driver_archive) as bundle:
        members = bundle.getmembers()
        assert len(members) < 2000 and sum(m.size for m in members) < 40 * 1024**2
        assert all(not m.issym() and not m.islnk() and m.name.startswith('package/')
                   and '..' not in Path(m.name).parts for m in members)
        bundle.extractall(driver, filter='data')
    assert json.loads((driver / 'package/package.json').read_bytes())['version'] == '1.63.0'
    driver_archive.unlink()
    # Reuse only the exact Node already inside the qualified archive for the QA driver.
    node = viewer / 'node'
    with tarfile.open(archive, 'r|gz') as bundle:
        for member in bundle:
            if member.name.removeprefix('./') == '.product-runtime/node/bin/node':
                assert member.isfile() and 0 < member.size < 256 * 1024**2
                with node.open('xb') as output:
                    shutil.copyfileobj(bundle.extractfile(member), output)
                break
    assert node.is_file()
    node.chmod(0o755)
    assert subprocess.check_output([str(node), '--version'], text=True, timeout=10).strip() == 'v22.22.3'
    shutil.copyfile(scripts / 'sandbox-x64-desktop-ui.mjs', viewer / 'ui.mjs')
    (viewer / 'temp').mkdir(mode=0o700)
    client, server = viewer / 'client-key', stage / 'server-host-key'
    for key in [client, server]:
        subprocess.run(['/usr/bin/ssh-keygen', '-q', '-t', 'ed25519', '-N', '', '-f', str(key)],
                       check=True, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, timeout=10)
    with socket.socket() as endpoint:
        endpoint.bind(('127.0.0.1', 0))
        port = endpoint.getsockname()[1]
    known = viewer / 'known-hosts'
    known.write_text('[127.0.0.1]:' + str(port) + ' ' + server.with_suffix('.pub').read_text())
    for entry in viewer.rglob('*'):
        assert not entry.is_symlink()
        os.chown(entry, uid, gid)
    probe = """import {chromium} from './driver-source/package/index.mjs';
const browser = await chromium.launch({executablePath:process.env.CRABOT_QA_CHROME,
  headless:true,chromiumSandbox:true});
try {
  const page = await browser.newPage();
  await page.setContent('<title>private-qa-preflight</title>');
  if(await page.title() !== 'private-qa-preflight')throw Error('QA browser page failed');
  console.log(JSON.stringify({version:browser.version(),ordinary_uid:true,sandbox_requested:true}));
} finally { await browser.close(); }
"""
    browser = json.loads(subprocess.check_output([str(node), '--input-type=module', '-e', probe],
        user=uid, group=gid, extra_groups=[], cwd=viewer,
        env={'PATH': '/usr/sbin:/usr/bin:/sbin:/bin', 'LANG': 'C.UTF-8', 'HOME': str(viewer),
             'TMPDIR': str(viewer / 'temp'), 'CRABOT_QA_CHROME': str(chrome)},
        stdin=subprocess.DEVNULL, stderr=subprocess.PIPE, text=True, timeout=30))
    browser['QA_client_file'] = chrome_identity
    print('CRABOT_X64_QA_BROWSER_PREFLIGHT ' + json.dumps(browser), flush=True)
    ssh = ['/usr/bin/ssh', '-F', '/dev/null', '-i', str(client), '-p', str(port),
           '-o', 'BatchMode=yes', '-o', 'IdentitiesOnly=yes', '-o', 'StrictHostKeyChecking=yes',
           '-o', 'UserKnownHostsFile=' + str(known), '-o', 'ClearAllForwardings=yes',
           '-o', 'ConnectTimeout=5', 'ubuntu@127.0.0.1']
    return {'viewer': viewer, 'uid': uid, 'gid': gid, 'chrome': chrome, 'browser': browser, 'port': port, 'ssh': ssh,
            'cloud': {'ssh_authorized_keys': [client.with_suffix('.pub').read_text()],
                      'ssh_keys': {'ed25519_private': server.read_text(), 'ed25519_public': server.with_suffix('.pub').read_text()},
                      'ssh_quiet_keygen': True, 'disable_root': True, 'ssh_pwauth': False}}

"""Fixed OpenSandbox process, reached only after the native/Node release bootstrap."""
from pathlib import Path
import logging
import os
import sys

ROOT = Path(__file__).resolve().parent.parent
STATE = Path('/var/lib/crabot-execution')
FAILURE = '[crabot-execution] server_start_failed；请检查匹配的内置 OpenSandbox 依赖、原 server.toml/platform.json、专用 engine 和私有存储权限。未自动拉取依赖或重做业务。\n'

try:
    if sys.platform != 'linux' or os.getuid() != 0 or os.geteuid() != 0 or len(sys.argv) != 1:
        raise RuntimeError('unverified invocation')
    os.environ.clear()
    os.environ.update({'PATH': str(ROOT / '.execution-runtime/bin') + ':/usr/sbin:/usr/bin:/sbin:/bin', 'LANG': 'C.UTF-8',
                       'HOME': str(STATE), 'DOCKER_HOST': 'unix:///run/crabot-execution-engine/engine.sock',
                       'SANDBOX_CONFIG_PATH': str(STATE / 'server.toml'), 'CRABOT_EXECUTION_PLATFORM': str(STATE / 'platform.json'),
                       'CRABOT_EXECUTION_CORE_ID': ROOT.name,
                       'PYTHONDONTWRITEBYTECODE': '1'})
    # Upstream logging can contain exception/request bodies. Only fixed bootstrap diagnostics reach the journal.
    logging.disable(logging.CRITICAL)
    sys.path[:0] = [str(ROOT / '.execution-runtime/server'), str(ROOT / '.execution-runtime/python/site-packages')]
    import uvicorn
    uvicorn.run('opensandbox_server.main:app', host='127.0.0.1', port=18011, workers=1, access_log=False,
                proxy_headers=False, log_config=None, log_level='critical')
except SystemExit as error:
    if error.code not in (None, 0):
        sys.stderr.write(FAILURE)
    raise
except Exception:
    sys.stderr.write(FAILURE)
    sys.exit(1)

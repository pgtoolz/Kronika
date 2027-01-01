"""Check Web reads and exports before and after RustFS shuts down."""

import json
import os
import select
import socket
import subprocess
import sys
import time
from pathlib import Path
from urllib.request import urlopen

web, endpoint, directory, mode = sys.argv[1:]
scratch = Path(directory)
cache = scratch / ('hybrid-cache' if mode == 'hybrid' else 'web-cache')
segment = '1788634798821275'
start = 1788634800000000  # 2026-09-05 19:00 UTC, the older demo fixture
interval = f'from={start}&to={start + 3599999999}'
limit = 3 * 1024 * 1024
with socket.socket() as sock:
    sock.bind(('127.0.0.1', 0))
    listen = '127.0.0.1:%d' % sock.getsockname()[1]
args = [web, '--listen', listen, '--archive-provider', 's3', '--archive-endpoint', endpoint,
        '--archive-bucket', 'kronika-archive-test', '--archive-region', 'us-east-1',
        '--archive-prefix', 'integration/collector', '--cache-dir', str(cache),
        '--cache-max-bytes', str(limit)]
if mode == 'hybrid':
    args.extend(['--storage-dir', str(scratch / 'hybrid')])


def get(path):
    with urlopen(f'http://{listen}/api/{path}', timeout=30) as reply:
        return reply.read()


def sources():
    return json.loads(get('archive-sources'))


def source(status):
    return [h['source'] for h in status['hours'] if h['from'] <= start <= h['to']]


env = {k: os.environ[k] for k in ('AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'AWS_EC2_METADATA_DISABLED', 'NO_PROXY', 'PATH')}
env['HOME'] = str(scratch / 'home')
with subprocess.Popen(args, stdout=subprocess.PIPE, env=env) as process:
    try:
        assert select.select([process.stdout], [], [], 10)[0] and process.stdout.readline().startswith(b'ready')
        status = sources()
        if mode != 'offline':
            deadline = time.monotonic() + 15
            while status['archive']['catalog'] != 'ready' and time.monotonic() < deadline:
                time.sleep(0.1)
                status = sources()
            assert status['archive']['catalog'] == 'ready', status
            assert not list(cache.rglob('*.zms')), 'calendar downloaded ZMS'
        assert source(status) == [{'archive': 'remote', 'hybrid': 'local', 'offline': 'cache'}[mode]], status
        base = get(f'hour?{interval}&part=base')
        assert json.loads(base.splitlines()[0])['record'] == 'hour'
        assert segment.encode() in base
        assert get(f'hour?{interval}&part=lanes&segments={segment}')
        assert get(f'export?from={start // 1000000}&to={start // 1000000 + 60}').lower().startswith(b'<!doctype html')
        progress = json.loads(get(f'archive-progress?{interval}'))
        assert progress['ready'] == progress['total'], progress
        assert progress['ready']['files'] == (0 if mode == 'hybrid' else 1), progress
        assert source(sources()) == ['local' if mode == 'hybrid' else 'cache']
        assert [p.stem for p in cache.rglob('*.zms')] == ([] if mode == 'hybrid' else [segment])
        assert sum(p.stat().st_size for p in cache.rglob('*') if p.is_file()) <= limit
        if mode == 'offline':
            assert not list(cache.rglob('*.idx')), 'persisted an index built from partial history'
        print(f'Web {mode}: hour, lanes, export, sources and cache passed.')
    finally:
        process.terminate()

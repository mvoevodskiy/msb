#!/usr/bin/env python3
"""Install the verified MSB artifact on both JAR1 bots, with code-only rollback."""
import argparse
from contextlib import contextmanager
from datetime import datetime, timezone
import fcntl
import hashlib
import json
import os
from pathlib import Path, PurePosixPath
import pwd
import re
import signal
import socket
import stat
import time

from deploy import command, verify_checks, check_external_runtime
from manifest import ROOT_FILES, digest, inventory, managed, plan, safe_file, validate_release, verify_plan
from transaction import atomic_copy, backup_code, install_code, restore_code, validate_backup

LIVE = Path('/home/client/.msb')
HOME = Path('/home/client')
BACKUPS = Path('/var/lib/msb-ops/releases')
UNITS = ('msb-bot@default.service', 'msb-bot@mistrjarvis.service')
UNIT_TEMPLATE = '/etc/systemd/system/msb-bot@.service'
UPDATERS = ('msb-sync.service', 'msb-tick@puller.service', 'msb-pull-now.service',
            'msb-engine.path', 'msb-engine.service', 'msb-engine-tick.timer', 'msb-engine-tick.service')
DROPIN = Path('/etc/systemd/system/msb-bot@.service.d/60-ext-entry.conf')
DROP_SHA = 'adc4c9e9291136782ebf330b203e9919ec74b1606d9146a4890da38798009914'
READY = re.compile(r'^\[msb/bot\] (@[A-Za-z0-9_]{1,32}) ready$', re.MULTILINE)
PROTECTED = [LIVE / '.env', LIVE / 'monitor/config.json', HOME / '.codex/auth.json', HOME / '.codex/config.toml'] + [
    LIVE / 'bots' / bot / name for bot in ('default', 'mistrjarvis')
    for name in ('.env', 'state.json', 'ext-providers.json')]


def host():
    if os.geteuid() != 0 or socket.gethostname() != 'VM-422100':
        raise RuntimeError('Requires root on VM-422100')


def properties(unit):
    result = command(['systemctl', 'show', unit, '-p', 'ActiveState', '-p', 'SubState',
                      '-p', 'MainPID', '-p', 'ControlGroup', '-p', 'InvocationID',
                      '-p', 'User', '-p', 'FragmentPath', '-p', 'UnitFileState'])
    return dict(line.split('=', 1) for line in result.splitlines() if '=' in line)


def process(unit, masked=False):
    row = properties(unit)
    pid = int(row.get('MainPID', '0'))
    if (row.get('ActiveState') != 'active' or row.get('SubState') != 'running' or not pid or
            (not masked and (row.get('User') != 'client' or row.get('FragmentPath') != UNIT_TEMPLATE))):
        raise RuntimeError('Unexpected service: ' + unit)
    return row, pid


def entry_point(new):
    return LIVE / 'bot' / ('index.js' if new else 'run.mjs')


def identity(unit, require_boot=False):
    row, pid = process(unit)
    invocation = row.get('InvocationID', '')
    if not re.fullmatch(r'[0-9a-f]{32}', invocation):
        raise RuntimeError('Missing invocation identity: ' + unit)
    if os.fsencode(entry_point(require_boot)) not in (Path('/proc') / str(pid) / 'cmdline').read_bytes().split(b'\0'):
        raise RuntimeError('Unexpected active entry point: ' + unit)
    logs = command(['journalctl', '_SYSTEMD_UNIT=' + unit, '_PID=' + str(pid),
                    '_SYSTEMD_INVOCATION_ID=' + invocation, '-o', 'cat', '--no-pager',
                    '--grep', r'^\[msb/(bot\] @[A-Za-z0-9_]+ ready$|open\] boot version=)'])
    matches = {v.lower() for v in READY.findall(logs)}
    if len(matches) != 1 or (require_boot and not re.search(r'^\[msb/open\] boot version=', logs, re.MULTILINE)):
        raise RuntimeError('Missing or ambiguous startup markers: ' + unit)
    return hashlib.sha256(matches.pop().encode()).hexdigest()


def identities(require_boot=False):
    result = {unit: identity(unit, require_boot) for unit in UNITS}
    if len(set(result.values())) != len(UNITS):
        raise RuntimeError('Polling identities are not distinct')
    return result


def protected():
    result = {}
    for path in PROTECTED:
        if path.is_symlink() or (path.exists() and not path.is_file()):
            raise RuntimeError('Unexpected protected path: ' + str(path))
        result[str(path)] = digest(path)
    return result


def idle_once(masked=False):
    for unit in UNITS:
        row, pid = process(unit, masked=masked)
        group = Path(row.get('ControlGroup', ''))
        if not group.is_absolute() or '..' in group.parts or group.name != unit:
            raise RuntimeError('Unexpected cgroup: ' + unit)
        group = Path('/sys/fs/cgroup') / group.relative_to('/')
        for entry in (group / 'cgroup.procs', *group.rglob('cgroup.procs')):
            if any(int(value) != pid for value in entry.read_text().split()):
                return False
    for unit in UPDATERS:
        state = command(['systemctl', 'show', unit, '-p', 'ActiveState', '--value'])
        if state in ('active', 'activating', 'deactivating'):
            return False
    jobs = command(['systemctl', 'list-jobs', '--no-legend'])
    return not any(unit in jobs for unit in UPDATERS)


def wait_idle():
    deadline = time.monotonic() + 300
    while time.monotonic() < deadline:
        if idle_once():
            time.sleep(2)
            if idle_once():
                return
        time.sleep(2)
    raise RuntimeError('Bots or updater did not become idle')


def drop_ok():
    if DROPIN.is_symlink() or not DROPIN.is_file():
        raise RuntimeError('Expected drop-in missing or unsafe')
    st = DROPIN.stat()
    if (st.st_uid, st.st_gid, stat.S_IMODE(st.st_mode), digest(DROPIN)) != (0, 0, 0o644, DROP_SHA):
        raise RuntimeError('Unexpected drop-in content or owner')
    check_template()


def check_template():
    template = Path(UNIT_TEMPLATE)
    if template.is_symlink() or template.stat().st_uid != 0:
        raise RuntimeError('Unexpected service template')
    declarations = [line for line in template.read_text().splitlines() if line.startswith('ExecStart=')]
    if declarations != [f'ExecStart=/usr/bin/node {entry_point(True)}']:
        raise RuntimeError('Service template does not select the open-core entry point')



def baseline_check(baseline_sha):
    """Verify the selected installed release, or the known pre-open-core launch."""
    if baseline_sha is None:
        drop_ok()
        return False
    if not re.fullmatch(r'[0-9a-f]{64}', baseline_sha):
        raise RuntimeError('Invalid baseline SHA')
    if os.path.lexists(DROPIN):
        raise RuntimeError('Unexpected old entry drop-in')
    check_template()
    embedded = safe_file(LIVE, 'bot/release.json')
    if digest(embedded) != baseline_sha:
        raise RuntimeError('Installed baseline SHA mismatch')
    release = json.loads(embedded.read_bytes())
    runtime = release.get('external_runtime', {})
    if (release.get('schema') != 1 or release.get('profile') != 'msb' or
            not re.fullmatch(r'[a-f0-9]{40}', release.get('source_commit', '')) or
            runtime.get('root') != str(LIVE) or runtime.get('services') != list(UNITS)):
        raise RuntimeError('Unexpected installed baseline contract')
    expected = {}
    for item in release.get('files', []):
        name = item.get('target', '')
        parts = PurePosixPath(name).parts
        if (not name or PurePosixPath(name).is_absolute() or any(part in ('.', '..') for part in parts)
                or str(PurePosixPath(name)) != name or not managed(name) or name in expected
                or name == 'bot/release.json' or item.get('mode') not in ('0644', '0755')
                or not re.fullmatch(r'[a-f0-9]{64}', item.get('sha256', ''))):
            raise RuntimeError('Unsafe installed baseline manifest')
        safe_file(LIVE, name)
        expected[name] = {'sha256': item['sha256'], 'mode': item['mode']}
    if not ROOT_FILES - {'bot/release.json'} <= expected.keys():
        raise RuntimeError('Incomplete installed baseline manifest')
    expected['bot/release.json'] = {'sha256': baseline_sha, 'mode': '0644'}
    if inventory(LIVE) != dict(sorted(expected.items())):
        raise RuntimeError('Installed baseline inventory mismatch')
    if json.loads(safe_file(LIVE, 'bot/runtime-profile.json').read_text()) != {'profile': 'msb'}:
        raise RuntimeError('Installed baseline profile mismatch')
    return True

def require_unmasked():
    for unit in UNITS:
        path = Path('/etc/systemd/system') / unit
        if os.path.lexists(path) or properties(unit).get('UnitFileState') != 'enabled':
            raise RuntimeError('Unexpected existing unit override or mask: ' + unit)


def mask_stop(recover=False):
    for unit in UNITS:
        path = Path('/etc/systemd/system') / unit
        if os.path.lexists(path):
            if not (recover and path.is_symlink() and os.readlink(path) == '/dev/null'):
                raise RuntimeError('Unexpected unit mask: ' + unit)
        else:
            command(['systemctl', 'mask', unit])
    if not recover and not idle_once(masked=True):
        raise RuntimeError('Activity appeared before stop')
    command(['systemctl', 'stop', *UNITS], timeout=120)
    for unit in UNITS:
        row = properties(unit)
        if row.get('ActiveState') not in ('inactive', 'failed') or row.get('MainPID') != '0':
            raise RuntimeError('Unit did not stop: ' + unit)


def start_all(expected, new):
    errors = []
    for unit in UNITS:
        try:
            path = Path('/etc/systemd/system') / unit
            if path.is_symlink() and os.readlink(path) == '/dev/null':
                command(['systemctl', 'unmask', unit])
            elif os.path.lexists(path):
                raise RuntimeError('Unexpected unit override')
            effective = command(['systemctl', 'show', unit, '-p', 'ExecStart', '--value'])
            entries = [part.strip() for part in re.findall(r'argv\[\]=([^;]+)', effective)]
            if entries != [f'/usr/bin/node {entry_point(new)}']:
                raise RuntimeError('Unexpected effective ExecStart')
            command(['systemctl', 'start', unit])
        except Exception:
            errors.append(unit)
    deadline = time.monotonic() + 60
    waiting = set(UNITS) - set(errors)
    while waiting and time.monotonic() < deadline:
        for unit in tuple(waiting):
            try:
                found = identity(unit, require_boot=new)
            except (OSError, RuntimeError):
                continue
            waiting.remove(unit)
            if found != expected[unit]:
                errors.append(unit)
        if waiting:
            time.sleep(1)
    if errors or waiting:
        raise RuntimeError('Polling startup failed: ' + ', '.join(sorted(set(errors) | waiting)))


def release_check(stage, release_sha, scope):
    if stage.is_symlink() or stage.resolve().parent != Path('/var/tmp') or not stage.name.startswith('jar1-open-core-'):
        raise RuntimeError('Unexpected fleet stage path')
    if stage.stat().st_uid != 0 or stat.S_IMODE(stage.stat().st_mode) & 0o022:
        raise RuntimeError('Fleet stage must be controlled by root')
    if not re.fullmatch(r'[0-9a-f]{64}', release_sha or '') or digest(stage / 'release.json') != release_sha:
        raise RuntimeError('Release SHA mismatch')
    release, expected = validate_release(stage)
    runtime = release['external_runtime']
    if release['profile'] != 'msb' or runtime['root'] != str(LIVE) or runtime['services'] != list(UNITS):
        raise RuntimeError('Unexpected fleet release contract')
    checks = verify_checks(stage, release, scope)
    versions = check_external_runtime(stage, release, checks, live=LIVE)
    node = command(['runuser', '-u', 'client', '--', 'node', '--version'])
    if node != checks['environment']['node']:
        raise RuntimeError('Client Node differs from verified version')
    return release, expected, versions


@contextmanager
def lock():
    if BACKUPS.is_symlink() or BACKUPS.stat().st_uid != 0 or BACKUPS.stat().st_mode & 0o022:
        raise RuntimeError('Untrusted release backup directory')
    fd = os.open(BACKUPS, os.O_NOFOLLOW | os.O_DIRECTORY)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        yield
    finally:
        os.close(fd)


def restore_drop(backup):
    saved = backup / 'drop-in.conf'
    if saved.is_symlink() or digest(saved) != DROP_SHA:
        raise RuntimeError('Drop-in backup corrupt')
    if os.path.lexists(DROPIN):
        drop_ok()
    else:
        atomic_copy(saved, DROPIN, 0, 0, 0o644)
    command(['systemctl', 'daemon-reload'])
    drop_ok()


def apply(stage, release_sha, scope, baseline_sha=None):
    release, expected, versions = release_check(stage, release_sha, scope)
    value = json.loads((stage / 'install-plan.json').read_text())
    verify_plan(stage, LIVE, value)
    if value.get('baseline_sha') != baseline_sha:
        raise RuntimeError('Baseline differs from reviewed plan')
    integrated = baseline_check(baseline_sha)
    require_unmasked()
    wait_idle()
    old = identities(require_boot=integrated)
    snapshot = protected()
    backup = BACKUPS / (datetime.now(timezone.utc).strftime('%Y%m%dT%H%M%SZ') + '-' + release['source_commit'][:12])
    ownership = backup_code(LIVE, backup, value)
    if not integrated:
        atomic_copy(DROPIN, backup / 'drop-in.conf', 0, 0, 0o600)
    for module in ('deploy_fleet.py', 'deploy.py', 'manifest.py', 'transaction.py', 'verify.py'):
        atomic_copy(stage / 'ops' / module, backup / 'ops' / module, 0, 0, 0o600)
    (backup / 'fleet.json').write_text(json.dumps({'identity': old, 'release_sha256': release_sha, 'baseline': 'integrated' if integrated else 'legacy'}) + '\n')
    (backup / 'fleet.json').chmod(0o600)
    validate_backup(LIVE, backup)
    changed = False
    try:
        mask_stop()
        verify_plan(stage, LIVE, value)
        baseline_check(baseline_sha)
        if protected() != snapshot:
            raise RuntimeError('Protected data changed before installation')
        changed = True
        user = pwd.getpwnam('client')
        install_code(stage, LIVE, value, ownership, user.pw_uid, user.pw_gid)
        if not integrated:
            DROPIN.unlink()
            command(['systemctl', 'daemon-reload'])
        elif os.path.lexists(DROPIN):
            raise RuntimeError('Unexpected old entry drop-in')
        if protected() != snapshot or inventory(LIVE) != expected:
            raise RuntimeError('Protected data or installed inventory changed')
        start_all(old, new=True)
        if inventory(LIVE) != expected:
            raise RuntimeError('Installed inventory changed after startup')
        if identities(require_boot=True) != old:
            raise RuntimeError('Polling changed after startup')
    except BaseException as error:
        try:
            if changed:
                mask_stop(recover=True)
                restore_code(LIVE, backup)
                if not integrated:
                    restore_drop(backup)
                elif os.path.lexists(DROPIN):
                    raise RuntimeError('Unexpected old entry drop-in during recovery')
            start_all(old, new=integrated)
        except BaseException as recovery:
            raise RuntimeError(f'Installation failed ({error}); recovery incomplete ({recovery}); backup {backup}') from error
        raise RuntimeError(f'Installation failed and previous code was restored: {error}; backup {backup}') from error
    result = {'source_commit': release['source_commit'], 'verification_scope': scope, 'backup': str(backup), 'units': list(UNITS),
              'runtime': versions, 'runtime_files': len(expected), 'polling_ready': True,
              'protected_unchanged': protected() == snapshot}
    (backup / 'applied.json').write_text(json.dumps(result, indent=2) + '\n')
    print(json.dumps(result))


def rollback(backup):
    if backup.is_symlink() or backup.resolve().parent != BACKUPS.resolve():
        raise RuntimeError('Backup must be a direct release directory')
    backup = backup.resolve()
    record = validate_backup(LIVE, backup)
    metadata = json.loads((backup / 'fleet.json').read_text())
    old = metadata['identity']
    mode = metadata.get('baseline', 'legacy')
    if mode not in ('legacy', 'integrated'):
        raise RuntimeError('Invalid baseline mode')
    integrated = mode == 'integrated'
    if set(old) != set(UNITS) or any(not re.fullmatch(r'[0-9a-f]{64}', value) for value in old.values()):
        raise RuntimeError('Invalid saved polling identities')
    if inventory(LIVE) != record['plan']['after'] or os.path.lexists(DROPIN):
        raise RuntimeError('Live release or drop-in drift; inspect before rollback')
    if not integrated and digest(backup / 'drop-in.conf') != DROP_SHA:
        raise RuntimeError('Invalid drop-in backup')
    if integrated and os.path.lexists(backup / 'drop-in.conf'):
        raise RuntimeError('Unexpected integrated backup drop-in')
    require_unmasked()
    wait_idle()
    if identities(require_boot=True) != old:
        raise RuntimeError('Polling identity changed')
    snapshot = protected()
    changed = False
    try:
        mask_stop()
        if protected() != snapshot:
            raise RuntimeError('Protected data changed before rollback')
        changed = True
        restore_code(LIVE, backup)
        if not integrated:
            restore_drop(backup)
        elif os.path.lexists(DROPIN):
            raise RuntimeError('Unexpected old entry drop-in during rollback')
        if protected() != snapshot:
            raise RuntimeError('Protected data changed during rollback')
        start_all(old, new=integrated)
    except BaseException as error:
        if not changed:
            start_all(old, new=True)
            raise
        raise RuntimeError(f'Rollback incomplete; services may remain masked; inspect before recovery using {backup}: {error}') from error
    print(json.dumps({'rolled_back': str(backup), 'units': list(UNITS), 'profile_preserved': True}))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--stage', type=Path)
    parser.add_argument('--release-sha')
    parser.add_argument('--baseline-sha', help='SHA-256 of the installed integrated release manifest')
    parser.add_argument('--accept-targeted', action='store_true', help='accept the fleet-topics report with explicit owner authorization')
    actions = parser.add_mutually_exclusive_group(required=True)
    actions.add_argument('--plan', action='store_true')
    actions.add_argument('--apply', action='store_true')
    actions.add_argument('--rollback', type=Path)
    args = parser.parse_args()
    if not args.rollback and (not args.stage or not args.release_sha):
        parser.error('--stage and --release-sha are required')
    if args.rollback and args.baseline_sha:
        parser.error('--baseline-sha is only used for plan/apply')
    scope = 'fleet-topics' if args.accept_targeted else 'full'
    host()
    with lock():
        if args.rollback:
            rollback(args.rollback)
        elif args.plan:
            release, _, versions = release_check(args.stage, args.release_sha, scope)
            integrated = baseline_check(args.baseline_sha)
            require_unmasked()
            identities(require_boot=integrated)
            value = plan(args.stage, LIVE)
            value['baseline_sha'] = args.baseline_sha
            (args.stage / 'install-plan.json').write_text(json.dumps(value, indent=2) + '\n')
            print(json.dumps({'source_commit': release['source_commit'], 'changes': len(value['changes']),
                              'removals': len(value['removals']), 'drop_in_removed': None if integrated else str(DROPIN), 'runtime': versions}))
        else:
            apply(args.stage, args.release_sha, scope, args.baseline_sha)


if __name__ == '__main__':
    def interrupted(number, frame):
        raise InterruptedError('Interrupted')
    for signum in (signal.SIGTERM, signal.SIGHUP):
        signal.signal(signum, interrupted)
    main()

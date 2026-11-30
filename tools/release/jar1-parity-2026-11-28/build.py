#!/usr/bin/env python3
"""Build the private-topic provider handoff on the accepted JAR1 release."""
import argparse
import gzip
import hashlib
import json
import os
from pathlib import Path
import subprocess
import tarfile
import tempfile

SCOPE = 'jar1-private-topic-provider-handoff-2026-11-30-v1'
BASE_SCOPE = 'jar1-private-telegram-topics-fixes-2026-11-30-v1'
BASE_COMMIT = 'e8fecfdb6149c8fd071522362460a610f20b5539'
BASE_MANIFEST = '4802a8f09bb578e7d4b0c05d5dbeb98833f14c971a854fd715c46d481481f342'
BASE_PROOF = '1750c5327884e865eddfd00c749fab202b2869f6dd9922d4b7ca5b13a2751dc6'
BASE_INVENTORY = '9cbf63f7d8d6ecd0e384de4f957770f24ea69d2b43c9399e5421dd0ee3c4d05f'
ROOT = 'tools/release/jar1-parity-2026-11-28/'
UX = 'tools/release/jar1-ux/'
ATTACHMENT = 'tools/release/jar1-attachment-delivery/'
AUDIT = 'tools/release/jar1-audit-2026-11-20/'
ADDED = ('src/agent/topic-summary.mjs', 'src/sessions/topic-transfer.mjs',
         'src/telegram/topic-transfer-menu.mjs')
FILES = (
    'shared/session-starts.mjs',
    'src/agent/claude.mjs',
    'src/agent/codex-bootstrap.mjs',
    'src/agent/turn.mjs',
    'src/agent/topic-summary.mjs',
    'src/engines/codex-sleep.mjs',
    'src/engines/sleep-gate.mjs',
    'src/sessions/private-topic.mjs',
    'src/sessions/selection.mjs',
    'src/sessions/topic-transfer.mjs',
    'src/telegram/bot.mjs',
    'src/telegram/inbox.mjs',
    'src/telegram/private-topic-menu.mjs',
    'src/telegram/private-topics.mjs',
    'src/telegram/topic-transfer-menu.mjs',
    'src/telegram/routes/sessions.mjs',
    'ext/adapters/codex.mjs',
    'ext/adapters/cursor.mjs',
    'ext/adapters/openai.mjs',
    'ext/integration/update-hook.mjs',
    'ext/shim/run-turn.mjs',
)
CHANGED_TESTS = (
    '.msb/bot/tests/private-topic-menu.test.mjs',
    '.msb/bot/tests/private-topic-sessions.test.mjs',
    '.msb/bot/tests/private-topic-transfer.test.mjs',
    '.msb/bot/tests/session-starts.test.mjs',
    '.msb/bot/tests/steer-envelope.test.mjs',
    '.msb/bot/tests/steer-telegram.test.mjs',
    'overlay/bot/ext/tests/cursor-adapter.test.mjs',
    'overlay/bot/ext/tests/intro-summary-policy.test.mjs',
    'overlay/bot/ext/tests/openai-compat.test.mjs',
)
REGRESSIONS = CHANGED_TESTS
SUPPORTING_SOURCES = ('.msb/bot/tests/fixtures/private-topic-codex.mjs',)
PILOT_ACCEPTANCE = 'deployment/ops/jar1/parity-audit-2026-11-07/2026-11-30-private-topics.md'
TOOLS = {
    'build.py': ROOT + 'build.py',
    'verify.py': ROOT + 'verify.py',
    'deploy.py': ROOT + 'deploy.py',
    'fleet.py': ROOT + 'fleet.py',
    'topic_state.py': ROOT + 'topic_state.py',
    'deploy_ux.py': UX + 'deploy.py',
    'verify_ux.py': UX + 'verify.py',
    'launcher.py': ATTACHMENT + 'launcher.py',
    'source_guard.py': ATTACHMENT + 'verify.py',
    'profile.py': ATTACHMENT + 'profile.py',
    'launcher_base.py': AUDIT + 'launcher.py',
    'deploy_base.py': AUDIT + 'deploy.py',
    'runtime.py': AUDIT + 'runtime.py',
    'profile_backup.py': AUDIT + 'profile_backup.py',
}


def sha(data):
    return hashlib.sha256(data).hexdigest()


def git(repo, *args):
    return subprocess.check_output(['git', '-C', str(repo), *args])


def installed_inventory(raw):
    if sha(raw) != BASE_MANIFEST:
        raise ValueError('Accepted prior manifest hash mismatch')
    prior = json.loads(raw)
    if prior['source_commit'] != BASE_COMMIT or prior['scope'] != BASE_SCOPE:
        raise ValueError('Unexpected installed baseline release')
    rows = prior['baseline_inventory']
    inventory = {(row['root'], row['relative']): dict(row) for row in rows}
    if len(inventory) != len(rows):
        raise ValueError('Duplicate installed baseline path')
    applied = set()
    for row in prior['files']:
        key = row['root'], row['relative']
        current = inventory.get(key, {})
        if key in applied or current.get('sha256') != row['before_sha256']:
            raise ValueError('Unexpected accepted prior delta')
        applied.add(key)
        inventory[key] = {'root': row['root'], 'relative': row['relative'],
                          'sha256': row['after_sha256']}
    by_root = {root: sum(key[0] == root for key in inventory) for root in ('bot', 'bin', 'engine')}
    if by_root != {'bot': 348, 'bin': 1, 'engine': 11} or len(inventory) != 360 or len(prior['support_files']) != 6:
        raise ValueError('Unexpected accepted prior inventory counts')
    return list(inventory.values()), prior['support_files']


def source_path(root, relative):
    if root == 'bot':
        prefix = 'overlay/bot/' if relative.startswith('ext/') or relative == 'run.mjs' else '.msb/bot/'
        return prefix + relative
    if root == 'engine':
        return 'usr-local-lib/msb-engine/' + relative
    if root == 'bin' and relative == 'bot-ctl.sh':
        return 'usr-local-bin/' + relative
    raise ValueError('Unknown installed path')


def check_prior_proof(raw, proof_raw):
    if sha(proof_raw) != BASE_PROOF:
        raise ValueError('Accepted prior proof hash mismatch')
    prior, proof = json.loads(raw), json.loads(proof_raw)
    if proof.get('passed') is not True or proof.get('manifest_sha256') != BASE_MANIFEST or any(
            proof.get(key) != prior[key] for key in ('scope', 'source_commit', 'source_archive_sha256')):
        raise ValueError('Accepted prior proof does not describe the starting release')


def check_prior_inventory(baseline, raw):
    if sha(raw) != BASE_INVENTORY:
        raise ValueError('Accepted post-install inventory hash mismatch')
    observed = json.loads(raw)
    expected = {row['relative']: row['sha256'] for row in baseline if row['root'] == 'bot'}
    if observed['hashes']['bot'] != expected:
        raise ValueError('Installed bot tree differs from the released baseline')
    for bot in ('default', 'mistrjarvis'):
        unit = observed['units']['msb-bot@' + bot + '.service']
        if (unit['ActiveState'], unit['SubState'], unit['shared_bot_entry']) != ('active', 'running', True):
            raise ValueError('Unexpected prior service state')


def build(repo, commit, stage, prior_manifest, prior_proof, prior_inventory):
    repo, stage = Path(repo).resolve(), Path(stage).absolute()
    commit = git(repo, 'rev-parse', '--verify', commit + '^{commit}').decode().strip()
    git(repo, 'merge-base', '--is-ancestor', BASE_COMMIT, commit)
    if git(repo, 'show', f'{commit}:{ROOT}build.py') != Path(__file__).read_bytes():
        raise ValueError('Builder is not from the candidate')
    raw = Path(prior_manifest).read_bytes()
    baseline, support = installed_inventory(raw)
    proof = Path(prior_proof).read_bytes()
    inventory = Path(prior_inventory).read_bytes()
    check_prior_proof(raw, proof)
    check_prior_inventory(baseline, inventory)
    prior = json.loads(raw)
    before = {(row['root'], row['relative']): row['sha256'] for row in baseline}
    selected = {source_path('bot', name) for name in FILES}
    if not selected or not REGRESSIONS:
        raise ValueError('Release path allowlist and regressions must be pinned')
    tooling = {ROOT + name for name in ('build.py', 'verify.py', 'test_deploy.py', 'test_release.py', 'README.md')}
    required = selected | tooling | set(CHANGED_TESTS) | set(SUPPORTING_SOURCES) | {PILOT_ACCEPTANCE}
    changed = set(git(repo, 'diff', '--name-only', '--no-renames', BASE_COMMIT, commit,
                      '--').decode().splitlines())
    if changed != required:
        raise ValueError('Candidate differs from private topics allowlist: ' + repr(sorted(changed ^ required)))
    for path in required:
        fields = git(repo, 'ls-tree', commit, '--', path).split()
        if fields[:2] not in ([b'100644', b'blob'], [b'100755', b'blob']):
            raise ValueError('Candidate path is not a regular file: ' + path)
    for (root, relative), expected in before.items():
        path = source_path(root, relative)
        ref = BASE_COMMIT if path in selected else commit
        if sha(git(repo, 'show', f'{ref}:{path}')) != expected:
            raise ValueError('Candidate baseline differs from accepted installation: ' + path)
    if {name for name in FILES if ('bot', name) not in before} != set(ADDED):
        raise ValueError('Unexpected added runtime files')
    existing_directories = {Path(name).parent for root, name in before if root == 'bot'}
    if any(Path(name).parent not in existing_directories for name in ADDED):
        raise ValueError('Cannot create new runtime directories')

    stage.mkdir(mode=0o755)
    (stage / 'prior.json').write_bytes(raw)
    (stage / 'prior-proof.json').write_bytes(proof)
    (stage / 'prior-inventory.json').write_bytes(inventory)
    files = []
    for name in FILES:
        source = source_path('bot', name)
        payload = stage / 'payload/bot' / name
        payload.parent.mkdir(parents=True, exist_ok=True)
        data = git(repo, 'show', f'{commit}:{source}')
        payload.write_bytes(data)
        files.append({'root': 'bot', 'relative': name, 'source': source,
                      'before_sha256': before.get(('bot', name)), 'after_sha256': sha(data)})

    sources = ('.msb/puller.cjs', '.msb/sync.cjs', '.msb/bot/index.js', '.msb/bot/package.json',
               '.msb/bot/package-lock.json', '.msb/bot/OPEN-CORE.md', '.msb/bot/src', '.msb/bot/shared',
               '.msb/bot/tests', 'overlay/bot/run.mjs', 'overlay/bot/ext', 'overlay/bot/shared',
               'bootstrap/workspace-seed', 'tools/release')
    engine_and_bin = tuple(source_path(root, relative) for root, relative in before if root != 'bot')
    archive = git(repo, 'archive', '--format=tar.gz', commit, *sources, *engine_and_bin, *SUPPORTING_SOURCES)
    (stage / 'source.tar.gz').write_bytes(archive)
    hashes = {}
    for name, source in TOOLS.items():
        content = git(repo, 'show', f'{commit}:{source}')
        (stage / name).write_bytes(content)
        key = name.removesuffix('.py') + '_sha256'
        hashes[key] = sha(content)
        if name not in ('build.py', 'verify.py') and hashes[key] != prior[key]:
            raise ValueError('Previously accepted operator changed: ' + name)
    manifest = {'schema': 1, 'scope': SCOPE, 'source_commit': commit, 'base_commit': BASE_COMMIT,
                'prior_sha256': BASE_MANIFEST, 'prior_proof_sha256': BASE_PROOF,
                'prior_inventory_sha256': BASE_INVENTORY, 'baseline_inventory': baseline,
                'support_files': support, 'files': files, 'source_archive_sha256': sha(archive), **hashes}
    data = (json.dumps(manifest, sort_keys=True, indent=2) + '\n').encode()
    (stage / 'manifest.json').write_bytes(data)
    return {'source_commit': commit, 'manifest_sha256': sha(data), 'files': len(files)}


def pack_stage(stage, destination):
    """Package only the sealed stage with stable names, modes, ordering and timestamps."""
    stage, destination = Path(stage).resolve(), Path(destination).absolute()
    if destination.is_relative_to(stage):
        raise ValueError('Outer archive must be outside the stage directory')
    expected = {Path(name) for name in (
        *TOOLS, 'prior.json', 'prior-proof.json', 'prior-inventory.json', 'manifest.json', 'source.tar.gz')}
    expected.update(Path('payload/bot') / name for name in FILES)
    members = expected | {parent for file in expected for parent in file.parents}
    entries = {entry.relative_to(stage) for entry in stage.rglob('*')}
    if members != {Path('.'), *entries}:
        raise ValueError('Unexpected outer stage member')
    for member in members:
        path = stage / member
        if path.is_symlink() or not (path.is_file() if member in expected else path.is_dir()):
            raise ValueError('Unexpected outer stage member type')
    def normalize(member):
        member.uid = member.gid = member.mtime = 0
        member.uname = member.gname = 'root'
        member.mode = 0o755 if member.isdir() else 0o644
        return member
    with tempfile.NamedTemporaryFile(dir=destination.parent) as output:
        with gzip.GzipFile(filename='', fileobj=output, mode='wb', compresslevel=9, mtime=0) as compressed:
            with tarfile.open(fileobj=compressed, mode='w', format=tarfile.USTAR_FORMAT) as archive:
                for member in sorted(members):
                    archive.add(stage / member, Path('bot-stage') / member, recursive=False, filter=normalize)
        output.flush()
        os.fsync(output.fileno())
        os.link(output.name, destination)
    return sha(destination.read_bytes())


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    for argument in ('repo', 'commit', 'stage', 'prior-manifest', 'prior-proof', 'prior-inventory', 'archive'):
        parser.add_argument('--' + argument, required=True)
    args = parser.parse_args()
    result = build(args.repo, args.commit, args.stage, args.prior_manifest, args.prior_proof, args.prior_inventory)
    result['archive_sha256'] = pack_stage(args.stage, args.archive)
    print(json.dumps(result))

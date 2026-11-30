import json
import os
from pathlib import Path
import tarfile
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

import build
import verify


class ParityReleaseTests(unittest.TestCase):
    def test_accepted_delta_becomes_the_before_inventory(self):
        rows = [{'root': 'bot', 'relative': f'src/{index}.mjs', 'sha256': '1' * 64}
                 for index in range(348)]
        rows.extend({'root': root, 'relative': str(index), 'sha256': '1' * 64}
                    for root, size in (('bin', 1), ('engine', 11)) for index in range(size))
        existing = rows[0]
        added = [{'root': 'bot', 'relative': f'src/topic-{index}.mjs', 'sha256': '2' * 64}
                 for index in range(3)]
        prior = {'source_commit': build.BASE_COMMIT, 'scope': build.BASE_SCOPE,
                 'baseline_inventory': rows, 'support_files': list(range(6)),
                 'files': [{**existing, 'before_sha256': '1' * 64, 'after_sha256': '3' * 64},
                           *[{**row, 'before_sha256': None, 'after_sha256': row['sha256']} for row in added]]}
        raw = json.dumps(prior).encode()
        with patch.object(build, 'BASE_MANIFEST', build.sha(raw)):
            result, support = build.installed_inventory(raw)
            self.assertEqual(result, [{**existing, 'sha256': '3' * 64}, *rows[1:], *added])
            self.assertEqual(support, prior['support_files'])
            with self.assertRaisesRegex(ValueError, 'hash mismatch'):
                build.installed_inventory(raw + b'\n')

    def test_followup_pins_accepted_release_and_compact_module(self):
        self.assertEqual(build.BASE_COMMIT, '7ee3d55149469dc922f10af2b893b66a3e276f3d')
        self.assertEqual(build.SCOPE, 'jar1-private-topic-compact-queue-2026-11-30-v1')
        self.assertEqual(build.ADDED, ('src/telegram/compact-command.mjs',))
        self.assertTrue(set(build.ADDED).issubset(build.FILES))
        self.assertEqual(len(set(build.FILES)), len(build.FILES))
        self.assertIn('src/agent/session-operation.mjs', build.FILES)
        self.assertIn('.msb/bot/tests/compact-routing.test.mjs', build.REGRESSIONS)

    def test_proof_is_pinned_to_the_accepted_snapshot(self):
        prior = {'source_commit': build.BASE_COMMIT, 'scope': build.BASE_SCOPE,
                 'source_archive_sha256': 'a' * 64}
        raw = json.dumps(prior).encode()
        proof = json.dumps({**prior, 'passed': True, 'manifest_sha256': build.sha(raw)}).encode()
        with patch.object(build, 'BASE_MANIFEST', build.sha(raw)), patch.object(build, 'BASE_PROOF', build.sha(proof)):
            build.check_prior_proof(raw, proof)
            with self.assertRaisesRegex(ValueError, 'hash mismatch'):
                build.check_prior_proof(raw, proof + b'\n')

    def test_post_install_readback_checks_the_entire_installed_bot_tree_and_both_units(self):
        rows = [{'root': 'bot', 'relative': 'a', 'sha256': '1' * 64}]
        units = {'msb-bot@' + name + '.service': {'ActiveState': 'active', 'SubState': 'running', 'shared_bot_entry': True}
                 for name in ('default', 'mistrjarvis')}
        raw = json.dumps({'units': units, 'hashes': {'bot': {'a': '1' * 64}}}).encode()
        with patch.object(build, 'BASE_INVENTORY', build.sha(raw)):
            build.check_prior_inventory(rows, raw)
            with self.assertRaisesRegex(ValueError, 'inventory hash mismatch'):
                build.check_prior_inventory(rows, raw + b'\n')
            with self.assertRaisesRegex(ValueError, 'differs from the released'):
                build.check_prior_inventory([], raw)

    def test_payload_and_archived_operator_bytes_are_bound(self):
        name = 'src/fixture.mjs'
        source = build.source_path('bot', name)
        tool = 'tools/release/fixture.py'
        data = b'fixture\n'
        digest = build.sha(data)
        selected = {'root': 'bot', 'relative': name, 'source': source,
                    'before_sha256': None, 'after_sha256': digest}
        manifest = {'schema': 1, 'scope': build.SCOPE, 'base_commit': build.BASE_COMMIT,
                    'prior_sha256': build.BASE_MANIFEST, 'prior_proof_sha256': build.BASE_PROOF,
                    'prior_inventory_sha256': build.BASE_INVENTORY, 'baseline_inventory': [],
                    'support_files': [], 'files': [selected], 'fixture_sha256': digest}
        with TemporaryDirectory() as directory, patch.object(build, 'FILES', (name,)), \
             patch.object(build, 'TOOLS', {'fixture.py': tool}), \
             patch.object(build, 'installed_inventory', return_value=([], [])), \
             patch.object(build, 'check_prior_proof'), patch.object(build, 'check_prior_inventory'):
            stage = Path(directory)
            payload = stage / 'payload/bot' / name
            archived_tool = stage / 'source' / tool
            for path in (payload, archived_tool, stage / 'fixture.py', stage / 'prior.json',
                         stage / 'prior-proof.json', stage / 'prior-inventory.json'):
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_bytes(data)
            verify.verify_artifact(stage, manifest, build)
            archived_tool.write_bytes(b'wrong')
            with self.assertRaisesRegex(ValueError, 'archived source'):
                verify.verify_artifact(stage, manifest, build)
            payload.write_bytes(b'wrong')
            with self.assertRaisesRegex(ValueError, 'selected payload'):
                verify.verify_artifact(stage, manifest, build)

    def test_notification_regression_is_required(self):
        self.assertIn('.msb/bot/tests/notification-settings.test.mjs', verify.REQUIRED_CORE)

    def test_outer_archive_is_reproducible_and_rejects_unlisted_files(self):
        with TemporaryDirectory() as directory, patch.object(build, 'FILES', ('src/a.mjs',)), \
                patch.object(build, 'TOOLS', {'operator.py': 'irrelevant'}):
            root = Path(directory)
            stage = root / 'any-stage-name'
            (stage / 'payload/bot/src').mkdir(parents=True)
            paths = ('operator.py', 'source.tar.gz', 'prior.json', 'prior-proof.json', 'prior-inventory.json',
                     'manifest.json', 'payload/bot/src/a.mjs')
            for name in paths:
                (stage / name).write_bytes(name.encode())
            digest = build.pack_stage(stage, root / 'one.tar.gz')
            for name in paths:
                os.utime(stage / name, (1_000_000, 1_000_000))
                (stage / name).chmod(0o600)
            self.assertEqual(build.pack_stage(stage, root / 'two.tar.gz'), digest)
            with tarfile.open(root / 'one.tar.gz', 'r:gz') as archive:
                self.assertEqual({item.name for item in archive if item.isfile()}, {'bot-stage/' + name for name in paths})
                self.assertTrue(all(item.uid == item.gid == item.mtime == 0 for item in archive.getmembers()))
            with self.assertRaises(FileExistsError):
                build.pack_stage(stage, root / 'one.tar.gz')
            (stage / 'extra.json').write_bytes(b'{}')
            with self.assertRaisesRegex(ValueError, 'Unexpected outer stage'):
                build.pack_stage(stage, root / 'three.tar.gz')
            self.assertFalse((root / 'three.tar.gz').exists())

    def test_all_the_previously_verified_suites_and_case_counts_are_required(self):
        checks = [{'suite': suite, 'passed': total} for suite, total in verify.BASELINE_COUNTS.items()]
        verify.verify_counts({'checks': checks})
        with self.assertRaisesRegex(ValueError, 'fewer tests'):
            verify.verify_counts({'checks': checks[1:]})
        checks[0]['passed'] -= 1
        with self.assertRaisesRegex(ValueError, 'fewer tests'):
            verify.verify_counts({'checks': checks})


if __name__ == '__main__':
    unittest.main()

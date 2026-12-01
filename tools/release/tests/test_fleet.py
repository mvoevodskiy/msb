"""Fleet restart guards, without opening real units or profile paths."""
from pathlib import Path
import json
import tempfile
import sys
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import deploy_fleet as fleet


class FleetRestartTest(unittest.TestCase):
    def test_new_activity_aborts_mask_before_stopping_a_bot(self):
        with (patch.object(fleet.os.path, 'lexists', return_value=False),
              patch.object(fleet, 'idle_once', return_value=False),
              patch.object(fleet, 'command') as command):
            with self.assertRaisesRegex(RuntimeError, 'Activity appeared'):
                fleet.mask_stop()
        self.assertEqual([call.args[0][1] for call in command.call_args_list], ['mask', 'mask'])

    def test_quiet_fleet_stops_both_in_the_same_request(self):
        with (patch.object(fleet.os.path, 'lexists', return_value=False),
              patch.object(fleet, 'idle_once', return_value=True) as idle,
              patch.object(fleet, 'properties', return_value={'MainPID': '0', 'ActiveState': 'inactive'}),
              patch.object(fleet, 'command') as command):
            fleet.mask_stop()
        idle.assert_called_once_with(masked=True)
        self.assertEqual(command.call_args.args[0], ['systemctl', 'stop', *fleet.UNITS])

    def test_old_entry_point_cannot_start_the_new_release(self):
        previous = '{ path=/usr/bin/node ; argv[]=/usr/bin/node /home/client/.msb/bot/run.mjs ; }'
        with (patch.object(Path, 'is_symlink', return_value=False),
              patch.object(fleet.os.path, 'lexists', return_value=False),
              patch.object(fleet, 'command', return_value=previous) as command):
            with self.assertRaisesRegex(RuntimeError, 'Polling startup failed'):
                fleet.start_all({}, new=True)
        self.assertEqual([call.args[0][1] for call in command.call_args_list], ['show', 'show'])


class FleetBaselineTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        self.live = self.root / 'live'
        self.live.mkdir()
        self.drop = self.root / '60-ext-entry.conf'
        self.patches = [patch.object(fleet, 'LIVE', self.live), patch.object(fleet, 'DROPIN', self.drop),
                        patch.object(fleet, 'check_template')]
        for item in self.patches:
            item.start()
            self.addCleanup(item.stop)
        files = []
        for name in sorted(fleet.ROOT_FILES - {'bot/release.json'}):
            file = self.live / name
            file.parent.mkdir(parents=True, exist_ok=True)
            file.write_text(json.dumps({'profile': 'msb'}) if name == 'bot/runtime-profile.json' else name)
            file.chmod(0o644)
            files.append({'target': name, 'sha256': fleet.digest(file), 'mode': '0644'})
        self.release = {'schema': 1, 'profile': 'msb', 'source_commit': 'a' * 40,
                        'external_runtime': {'root': str(self.live), 'services': list(fleet.UNITS)}, 'files': files}
        self.write_release()

    def write_release(self):
        file = self.live / 'bot/release.json'
        file.write_text(json.dumps(self.release))
        file.chmod(0o644)
        self.sha = fleet.digest(file)

    def test_integrated_baseline_checks_complete_inventory_and_dropin(self):
        self.assertTrue(fleet.baseline_check(self.sha))
        (self.live / 'bot/index.js').write_text('drift')
        with self.assertRaisesRegex(RuntimeError, 'inventory mismatch'):
            fleet.baseline_check(self.sha)
        self.drop.write_text('unexpected')
        with self.assertRaisesRegex(RuntimeError, 'drop-in'):
            fleet.baseline_check(self.sha)

    def test_wrong_hash_and_unsafe_manifest_rejected(self):
        with self.assertRaisesRegex(RuntimeError, 'SHA mismatch'):
            fleet.baseline_check('b' * 64)
        self.release['files'].append({'target': 'bot/src/../index.js', 'sha256': 'a' * 64, 'mode': '0644'})
        self.write_release()
        with self.assertRaisesRegex(RuntimeError, 'Unsafe'):
            fleet.baseline_check(self.sha)

    def test_legacy_requires_original_dropin_check(self):
        with patch.object(fleet, 'drop_ok') as check:
            self.assertFalse(fleet.baseline_check(None))
        check.assert_called_once()

    def test_rollback_restores_correct_mode_and_keeps_profiles(self):
        backups = self.root / 'backups'
        backups.mkdir()
        backup = backups / 'release'
        backup.mkdir()
        identities = {unit: str(i + 1) * 64 for i, unit in enumerate(fleet.UNITS)}
        for mode in ('legacy', 'integrated'):
            with self.subTest(mode=mode):
                (backup / 'fleet.json').write_text(json.dumps({'identity': identities, 'baseline': mode}))
                with (patch.object(fleet, 'BACKUPS', backups),
                      patch.object(fleet, 'validate_backup', return_value={'plan': {'after': {}}}),
                      patch.object(fleet, 'inventory', return_value={}),
                      patch.object(fleet, 'digest', return_value=fleet.DROP_SHA),
                      patch.object(fleet, 'require_unmasked'), patch.object(fleet, 'wait_idle'),
                      patch.object(fleet, 'identities', return_value=identities),
                      patch.object(fleet, 'protected', return_value={'profile': 'newer'}),
                      patch.object(fleet, 'mask_stop'), patch.object(fleet, 'restore_code') as restore,
                      patch.object(fleet, 'restore_drop') as drop, patch.object(fleet, 'start_all') as start):
                    fleet.rollback(backup)
                restore.assert_called_once()
                self.assertEqual(drop.call_count, 1 if mode == 'legacy' else 0)
                start.assert_called_once_with(identities, new=mode == 'integrated')

import copy
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

import deploy
import fleet
import topic_state


def load_base():
    path = Path(__file__).resolve().parents[1] / 'jar1-audit-2026-11-20/deploy.py'
    spec = importlib.util.spec_from_file_location('audit_transaction', path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def sha(data):
    return hashlib.sha256(data).hexdigest()


class FakeHost:
    def __init__(self, home, base):
        self.home, self.base = home, base
        self.state = {}
        for bot in deploy.BOTS:
            path = home / '.msb/bots' / bot / 'state.json'
            path.parent.mkdir(parents=True)
            path.write_bytes(b'{ "ccSessionId" : "original", "unknown": [1e1000,{"x":false}] }\n')
            path.chmod(0o600)
            self.state[bot] = path
        self.running = set(deploy.BOTS)
        self.masked = set()
        self.identity = {name: sha(name.encode()) for name in deploy.BOTS}
        self.settings = {'default': 'saved-session', 'mistrjarvis': None}
        self.fail_stop = None
        self.fail_mask = None
        self.fail_ready = None
        self.events = []
        self.check_code = lambda: None

    def system_idle(self): pass
    def trusted_admin_directories(self): pass
    def marker_absent(self): pass
    def support_inventory(self, entries): pass
    def pending_status(self): return None
    def runtime_identity(self, stage): return {'node_sha256': 'node'}
    def network_inode(self, bot=True): return 100
    def bot_node_sha(self): return 'node'
    def polling_identity(self): return self.identity.copy()
    def protected(self):
        result = copy.deepcopy(self.settings)
        for bot, path in self.state.items():
            directory = self.base.open_directory(path.parent)
            try:
                result[path.relative_to(self.home).as_posix()] = self.base.read_entry(directory, path.name)[0]
            finally:
                os.close(directory)
        return result
    def valid_identity(self, identity): return identity in self.identity.values()

    def bot_idle(self):
        if self.running != set(deploy.BOTS):
            raise RuntimeError('Both bots are required to be idle and active')

    def require_unmasked(self):
        if self.masked:
            raise RuntimeError('A unit is already masked')

    def arm_all(self, recover=False):
        for unit in deploy.BOTS:
            if unit == self.fail_mask:
                raise RuntimeError('Mask failed')
            self.masked.add(unit)
        self.events.append('masked')

    def stop_all(self, recover=False):
        if self.masked != set(deploy.BOTS):
            raise RuntimeError('Must be masked before stop')
        errors = set()
        for unit in deploy.BOTS:
            if unit == self.fail_stop:
                errors.add(unit)
            else:
                self.running.discard(unit)
        self.events.append('stopped')
        if errors:
            raise RuntimeError('Stop failed')

    def start_all(self, identity):
        self.check_code()
        self.masked.clear()
        self.running.update(deploy.BOTS)
        self.events.append('started both')
        if self.fail_ready:
            raise RuntimeError('Polling failed on one bot')


class TwoBotTransactionTests(unittest.TestCase):
    def setUp(self):
        self.base = load_base()
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name).resolve()
        self.roots = {name: self.root / name for name in ('bot', 'engine', 'bin')}
        for root in self.roots.values():
            root.mkdir()
        self.stage = self.root / 'stage'
        self.backup = self.root / 'backup'
        self.existing, self.added = 'src/existing.mjs', 'src/new.mjs'
        self.base.ANCHOR = {'bot': self.existing}
        self.base.RELEASE_ORDER = [('bot', self.existing), ('bot', self.added)]
        self.base.ADDED = {('bot', self.added)}
        self.native = {'host_netns_inode': 100, 'wrapper_sha256': 'wrapper', 'binary_sha256': 'native'}
        mock = patch.object(self.base, 'cli_fingerprint', return_value={
            key: self.native[key] for key in ('wrapper_sha256', 'binary_sha256')})
        mock.start()
        self.addCleanup(mock.stop)
        self.base.bot_owner = lambda: (os.geteuid(), os.getegid(), 0o664)
        (self.stage / 'payload/bot/src').mkdir(parents=True)
        old = self.roots['bot'] / self.existing
        old.parent.mkdir()
        old.write_bytes(b'old')
        old.chmod(0o664)
        self.initial_inode = old.stat().st_ino
        tool = self.roots['bin'] / 'bot-ctl.sh'
        tool.write_bytes(b'tool')
        tool.chmod(0o755)
        files = []
        for name, before in ((self.existing, sha(b'old')), (self.added, None)):
            after = ('new:' + name).encode()
            (self.stage / 'payload/bot' / name).write_bytes(after)
            files.append({'root': 'bot', 'relative': name, 'source': '.msb/bot/' + name,
                          'before_sha256': before, 'after_sha256': sha(after)})
        manifest = {'source_commit': 'a' * 40, 'base_commit': 'b' * 40, 'support_files': [], 'files': files, 'baseline_inventory': [
            {'root': 'bot', 'relative': self.existing, 'sha256': sha(b'old')},
            {'root': 'bin', 'relative': 'bot-ctl.sh', 'sha256': sha(b'tool')},
        ]}
        self.host = FakeHost(self.root / 'home', self.base)
        self.release = deploy.deployment(self.base, topic_state)(self.stage, self.backup, self.roots, self.host,
                                                    manifest, {'node_sha256': 'node'}, self.native)
        self.host.check_code = self.check_complete_state

    def check_complete_state(self):
        root = self.roots['bot']
        prior = (root / self.existing).read_bytes() == b'old'
        self.assertEqual((root / self.added).exists(), not prior, 'never start a partial tree')

    def assert_restored(self):
        original = self.roots['bot'] / self.existing
        self.assertEqual(original.read_bytes(), b'old')
        self.assertEqual(original.stat().st_ino, self.initial_inode)
        self.assertFalse((self.roots['bot'] / self.added).exists())
        self.assertEqual(self.host.running, set(deploy.BOTS))
        self.assertFalse(self.host.masked)

    def add_existing_runtime(self, relative, mode):
        path = self.roots['bot'] / relative
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(b'original runtime')
        path.chmod(mode)
        payload = self.stage / 'payload/bot' / relative
        payload.parent.mkdir(parents=True, exist_ok=True)
        payload.write_bytes(b'updated runtime')
        source = ('overlay/bot/' if relative.startswith('ext/') else '.msb/bot/') + relative
        entry = {'root': 'bot', 'relative': relative, 'source': source,
                 'before_sha256': sha(path.read_bytes()), 'after_sha256': sha(payload.read_bytes())}
        self.release.manifest['files'].append(entry)
        self.release.manifest['baseline_inventory'].append({'root': 'bot', 'relative': relative, 'sha256': entry['before_sha256']})
        self.base.RELEASE_ORDER.append(('bot', relative))
        return path

    def test_installed_executable_shim_keeps_its_owner_and_mode_across_apply_and_rollback(self):
        path = self.add_existing_runtime('ext/shim/run-turn.mjs', 0o775)
        initial = path.stat()
        self.release.check()
        self.release.apply()
        current = path.stat()
        self.assertEqual((current.st_uid, current.st_gid, current.st_mode), (initial.st_uid, initial.st_gid, initial.st_mode))
        self.assertNotEqual(current.st_ino, initial.st_ino)
        self.assertEqual(path.read_bytes(), b'updated runtime')
        self.assertEqual(self.release.readback()['release'], 'applied')
        path.chmod(0o777)
        with self.assertRaisesRegex(RuntimeError, 'independently changed'):
            self.release.readback()
        path.chmod(0o775)
        self.release.rollback()
        restored = path.stat()
        self.assertEqual((restored.st_ino, restored.st_uid, restored.st_gid, restored.st_mode),
                         (initial.st_ino, initial.st_uid, initial.st_gid, initial.st_mode))
        self.assertEqual(path.read_bytes(), b'original runtime')
        self.assertEqual(self.release.readback()['release'], 'restored')

    def test_executable_mode_is_confined_to_the_confirmed_shim_path_owner_and_mode(self):
        shim = self.add_existing_runtime('ext/shim/run-turn.mjs', 0o775)
        for mode in (0o664, 0o755, 0o777):
            with self.subTest(mode=oct(mode)):
                shim.chmod(mode)
                with self.assertRaisesRegex(RuntimeError, 'Unexpected changed file owner or mode: ext/shim/run-turn.mjs'):
                    self.release.check()
        shim.chmod(0o775)
        info = self.base.info
        for key, replacement in (('uid', os.geteuid() + 1), ('gid', os.getegid() + 1), ('mode', 0o4775)):
            def unexpected_stat(path):
                value = info(path)
                if path == shim:
                    value[key] = replacement
                return value
            with self.subTest(key=key), patch.object(self.base, 'info', side_effect=unexpected_stat):
                with self.assertRaisesRegex(RuntimeError, 'Unexpected changed file owner or mode: ext/shim/run-turn.mjs'):
                    self.release.check()
        self.add_existing_runtime('src/another.mjs', 0o775)
        with self.assertRaisesRegex(RuntimeError, 'Unexpected changed file owner or mode: src/another.mjs'):
            self.release.check()
        self.assertEqual(self.host.events, [])

    def test_shim_mode_drift_between_plan_and_backup_aborts_before_stopping_either_bot(self):
        shim = self.add_existing_runtime('ext/shim/run-turn.mjs', 0o775)
        save = self.release.save_backup
        def concurrent_mode_change():
            shim.chmod(0o755)
            return save()
        with patch.object(self.release, 'save_backup', side_effect=concurrent_mode_change):
            with self.assertRaisesRegex(RuntimeError, 'Unexpected changed file owner or mode: ext/shim/run-turn.mjs'):
                self.release.apply()
        self.assertEqual(self.host.events, [])
        self.assertEqual(shim.read_bytes(), b'original runtime')

    def test_plan_has_no_writes_or_service_changes(self):
        self.release.check()
        self.assertFalse(self.backup.exists())
        self.assertEqual(self.host.events, [])
        self.assert_restored()

    def test_apply_and_rollback_restore_both_bots_and_original_inode(self):
        protected = self.host.protected()
        self.release.apply()
        self.assertEqual(self.host.events, ['masked', 'stopped', 'started both'])
        self.assertTrue((self.roots['bot'] / self.added).is_file())
        self.release.rollback()
        self.assert_restored()
        self.assertEqual(self.host.protected(), protected)

    def test_each_profile_snapshot_is_private_and_code_only_keeps_state_bytes(self):
        original = {bot: path.read_bytes() for bot, path in self.host.state.items()}
        self.release.apply()
        for bot, path in self.host.state.items():
            copy_path = self.backup / 'profiles' / (bot + '.json')
            self.assertEqual(copy_path.read_bytes(), original[bot])
            self.assertEqual(copy_path.stat().st_mode & 0o777, 0o600)
            self.assertEqual(path.read_bytes(), original[bot])
        status = self.release.readback()
        self.assertTrue(status['auth_env_match_snapshot'])
        self.assertFalse(any(bot['enabled'] for bot in status['profiles'].values()))
        self.host.settings['default'] = 'replaced outside release'
        self.assertFalse(self.release.readback()['auth_env_match_snapshot'])

    def test_code_only_cutover_and_rollback_preserve_both_enabled_pilot_profiles(self):
        for bot, path in self.host.state.items():
            path.write_bytes(json.dumps({
                'privateTopicPilot': True, 'ccSessionId': bot,
                'privateTopics': {'topics': {'20': {'codexSession': {'sessionId': bot + '-topic'},
                    'binding': {'providerId': 'codex', 'sessionId': bot + '-topic'}}}},
            }).encode())
        before = self.host.protected()
        self.assertFalse(self.release.apply()['enabled_topics'])
        self.assertTrue((self.roots['bot'] / self.added).is_file())
        self.assertEqual(self.host.protected(), before)
        self.assertTrue(all(bot['enabled'] and bot['has_topic_state']
                            for bot in self.release.readback()['profiles'].values()))

        for path in self.host.state.values():
            state = json.loads(path.read_bytes())
            state['ccSessionId'] += '-after-start'
            state['privateTopics']['topics']['20']['codexSession']['sessionId'] += '-after-start'
            state['privateTopics']['topics']['20']['binding']['sessionId'] += '-after-start'
            path.write_bytes(json.dumps(state).encode())
        latest = self.host.protected()
        self.release.rollback()
        self.assert_restored()
        self.assertEqual(self.host.protected(), latest)
        self.assertTrue(all(bot['enabled'] for bot in self.release.readback()['profiles'].values()))
        for bot, path in self.host.state.items():
            state = json.loads(path.read_bytes())
            self.assertEqual(state['privateTopics']['topics']['20']['binding']['sessionId'], bot + '-topic-after-start')
            self.assertEqual(state['ccSessionId'], bot + '-after-start')

    def test_opt_in_and_rollback_keep_latest_primary_topics_auth_and_unknown_data(self):
        secondary = self.host.state['mistrjarvis']
        prior = b'{ "ccSessionId":"secondary", "privateTopicPilot" : false, "provider":"claude" }\n'
        secondary.write_bytes(prior)
        native_before = self.host.settings.copy()
        self.release.apply(enable_topics=True)
        status = self.release.readback()
        self.assertTrue(all(bot['enabled'] for bot in status['profiles'].values()))
        self.assertTrue(all(bot['primary_session_matches_snapshot'] for bot in status['profiles'].values()))
        current = self.host.state['default']
        self.assertTrue(json.loads(current.read_bytes())[topic_state.FLAG])
        self.assertIn(b'1e1000', current.read_bytes())
        latest = (b'{"ccSessionId":"advanced","privateTopics":{"topics":{"42":{"name":"new",'
                  b'"ccSessionId":"independent"}}}, "precise":8.23000000000000000001 }\n')
        current.write_bytes(latest.replace(b'"precise"', b'"privateTopicPilot":true, "precise"'))
        self.release.rollback()
        self.assertEqual(current.read_bytes(), latest.replace(b', "precise"', b',  "precise"'))
        self.assertEqual(secondary.read_bytes(), prior)
        self.assertEqual(self.host.settings, native_before)
        final = self.release.readback()
        self.assertEqual(final['source_commit'], 'b' * 40)
        self.assertFalse(final['profiles']['default']['primary_session_matches_snapshot'])
        self.assertTrue(final['profiles']['default']['has_topic_state'])
        self.assert_restored()

    def test_partial_profile_activation_is_recovered_before_restart(self):
        prior = {bot: path.read_bytes() for bot, path in self.host.state.items()}
        original = topic_state.PilotProfiles.exchange
        def fail_second(profiles, bot, before, raw):
            self.assertFalse(self.host.running)
            if bot == 'mistrjarvis':
                raise OSError('Cannot set second flag')
            return original(profiles, bot, before, raw)
        with patch.object(topic_state.PilotProfiles, 'exchange', fail_second):
            with self.assertRaisesRegex(RuntimeError, 'restored previous code and both'):
                self.release.apply(enable_topics=True)
        self.assertEqual({bot: path.read_bytes() for bot, path in self.host.state.items()}, prior)
        self.assert_restored()

    def test_code_publication_failure_preserves_a_flag_the_release_never_touched(self):
        path = self.host.state['mistrjarvis']
        independent = b'{"privateTopicPilot":true,"ccSessionId":"concurrent"}\n'
        def fail(*args, **kwargs):
            path.write_bytes(independent)
            raise OSError('Code publication interrupted')
        with patch.object(self.base, 'atomic_write', side_effect=fail):
            with self.assertRaisesRegex(RuntimeError, 'restored previous code and both'):
                self.release.apply(enable_topics=True)
        self.assertEqual(path.read_bytes(), independent)
        self.assert_restored()

    def test_ambiguous_json_flag_fails_before_any_backup_or_service_stop(self):
        self.host.state['default'].write_bytes(b'{"privateTopicPilot":false,"privateTopicPilot":null}')
        with self.assertRaisesRegex(ValueError, 'Ambiguous pilot flag'):
            self.release.apply(enable_topics=True)
        self.assertFalse(self.backup.exists())
        self.assertEqual(self.host.events, [])

    def test_independent_profile_edit_in_exchange_window_survives_recovery(self):
        path = self.host.state['default']
        replacement = b'{"ccSessionId":"newer","provider":"codex"}\n'
        exchange = self.base.rename_atomic
        once = True
        def race(*args, **kwargs):
            nonlocal once
            if once and args[3] == 'state.json':
                once = False
                other = path.with_name('concurrent.json')
                other.write_bytes(replacement)
                os.replace(other, path)
            return exchange(*args, **kwargs)
        with patch.object(self.base, 'rename_atomic', race):
            with self.assertRaisesRegex(RuntimeError, 'Independent bot profile edit was retained'):
                self.release.apply(enable_topics=True)
        self.assertEqual(path.read_bytes(), replacement)
        self.assert_restored()

    def test_damaged_profile_backup_refuses_rollback_while_both_bots_are_running(self):
        self.release.apply(enable_topics=True)
        (self.backup / 'profiles/mistrjarvis.json').write_bytes(b'{}')
        events = self.host.events.copy()
        with self.assertRaisesRegex(RuntimeError, 'Damaged bot profile backup'):
            self.release.rollback()
        self.assertEqual(self.host.events, events)
        self.assertEqual(self.host.running, set(deploy.BOTS))

    def test_second_stop_or_mask_failure_restarts_both_with_original_code(self):
        for attr in ('fail_mask', 'fail_stop'):
            with self.subTest(attr=attr):
                self.release.backup = self.root / attr
                setattr(self.host, attr, 'mistrjarvis')
                with self.assertRaisesRegex(RuntimeError, 'restored previous code and both'):
                    self.release.apply()
                setattr(self.host, attr, None)
                self.assert_restored()

    def test_publish_failure_after_exchange_rolls_back_before_either_restarts(self):
        original = self.base.atomic_write
        def fail(*args, **kwargs):
            self.assertFalse(self.host.running)
            self.assertEqual(self.host.masked, set(deploy.BOTS))
            original(*args, **kwargs)
            raise OSError('Publication failed after atomic exchange')
        with patch.object(self.base, 'atomic_write', side_effect=fail):
            with self.assertRaisesRegex(RuntimeError, 'restored previous code and both'):
                self.release.apply()
        self.assert_restored()

    def test_failed_startup_rolls_back_but_preserves_available_bot(self):
        self.host.fail_ready = 'mistrjarvis'
        with self.assertRaisesRegex(RuntimeError, 'recovery incomplete'):
            self.release.apply()
        self.assert_restored()
        self.assertTrue((self.backup / 'guard.pending').exists())
        self.host.fail_ready = None
        self.release.rollback()
        self.assertFalse((self.backup / 'guard.pending').exists())
        self.assert_restored()

    def test_retry_partial_rollback_respects_mask_until_old_tree_is_complete(self):
        self.release.apply()
        original = self.base.remove_created
        def fail(*args, **kwargs):
            original(*args, **kwargs)
            raise OSError('Interrupted after one restore operation')
        with patch.object(self.base, 'remove_created', side_effect=fail):
            with self.assertRaisesRegex(RuntimeError, 'retain startup guards'):
                self.release.rollback()
        self.assertFalse(self.host.running)
        self.assertEqual(self.host.masked, set(deploy.BOTS))
        self.release.rollback()
        self.assert_restored()

    def test_independent_code_change_refused_before_stop(self):
        self.release.apply()
        changed = self.roots['bot'] / self.existing
        changed.write_bytes(b'independent')
        with self.assertRaisesRegex(RuntimeError, 'independently changed'):
            self.release.rollback()
        self.assertEqual(changed.read_bytes(), b'independent')
        self.assertEqual(self.host.running, set(deploy.BOTS))

    def test_start_attempts_other_unit_when_the_first_start_fails(self):
        host = fleet.host_class(self.base)()
        identity = self.host.identity
        calls = []
        def command(action, bot):
            calls.append((action, bot))
            if bot == 'default':
                raise RuntimeError('start error')
        with patch.object(host, 'masked', return_value=False), patch.object(host, 'command', side_effect=command), \
                patch.object(host, 'current_identity', side_effect=identity.__getitem__):
            with self.assertRaisesRegex(RuntimeError, 'failed for bot units: default'):
                host.start_all(identity)
        self.assertEqual(calls, [('start', 'default'), ('start', 'mistrjarvis')])


if __name__ == '__main__':
    unittest.main()

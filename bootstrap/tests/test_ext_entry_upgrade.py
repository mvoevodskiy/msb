"""Exercise the overlay-to-core transition on synthetic unit files, without systemd."""
import concurrent.futures
import hashlib
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest


BOOTSTRAP = Path(__file__).resolve().parents[1]
TEMPLATE = (BOOTSTRAP / 'lib/legacy-60-ext-entry.conf').read_bytes()
BASE_UNIT = (BOOTSTRAP.parent / 'systemd/msb-bot@.service').read_bytes()
OLD_HOME = b'/home/client'


class ExtEntryUpgradeTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        root = Path(self.tmp.name)
        self.units = root / 'units'
        self.units.mkdir()
        self.source = root / 'source'
        self.providers = self.source / '.msb/bot/src/providers/install.mjs'
        self.providers.parent.mkdir(parents=True)
        self.providers.write_text('// built-in provider entry')
        self.unit = self.units / 'msb-bot@.service'
        self.unit.write_bytes(BASE_UNIT)
        self.dropins = self.units / 'msb-bot@.service.d'
        self.dropins.mkdir()
        self.file = self.dropins / '60-ext-entry.conf'
        self.file.write_bytes(TEMPLATE)

    def migrate(self, home='/home/client'):
        subprocess.run([sys.executable, '-I', '-B', BOOTSTRAP / 'lib/retire-ext-entry.py',
                        self.units, Path(home) / '.msb', self.source], check=True, capture_output=True)

    def exec_start(self):
        commands = []
        for file in [self.unit, *sorted(self.dropins.glob('*.conf'))]:
            for line in file.read_text().splitlines():
                if line == 'ExecStart=':
                    commands.clear()
                elif line.startswith('ExecStart='):
                    commands.append(line.removeprefix('ExecStart='))
        return commands

    def test_only_exact_legacy_entry_is_retired_before_next_start(self):
        self.assertEqual(hashlib.sha256(TEMPLATE).hexdigest(),
                         'adc4c9e9291136782ebf330b203e9919ec74b1606d9146a4890da38798009914')
        self.assertEqual(self.exec_start(), ['/usr/bin/node /home/client/.msb/bot/run.mjs'])
        previous = self.dropins / '60-ext-entry.conf.disabled-previous'
        previous.write_bytes(b'older backup')
        other = self.dropins / '90-owner.conf'
        other.write_bytes(b'[Service]\nEnvironment=OWNER_SETTING=yes\n')
        with concurrent.futures.ThreadPoolExecutor(max_workers=4) as pool:
            list(pool.map(lambda _: self.migrate(), range(4)))
        self.migrate()
        self.assertEqual(self.exec_start(), ['/usr/bin/node /home/client/.msb/bot/index.js'])
        self.assertEqual(previous.read_bytes(), b'older backup')
        self.assertEqual(other.read_bytes(), b'[Service]\nEnvironment=OWNER_SETTING=yes\n')
        self.assertCountEqual([f.read_bytes() for f in self.dropins.glob('*.disabled-*')], [TEMPLATE, b'older backup'])

    def test_legacy_source_keeps_overlay_even_with_the_same_base_unit(self):
        self.providers.unlink()
        self.migrate()
        self.assertEqual(self.file.read_bytes(), TEMPLATE)
        self.assertEqual(self.exec_start(), ['/usr/bin/node /home/client/.msb/bot/run.mjs'])

    def test_owner_copy_and_symlink_are_preserved(self):
        custom = TEMPLATE + b'Environment=OWNER_SETTING=yes\n'
        self.file.write_bytes(custom)
        self.migrate()
        self.assertEqual(self.file.read_bytes(), custom)
        custom_file = self.units / 'owner-selected.conf'
        custom_file.write_bytes(TEMPLATE)
        self.file.unlink()
        self.file.symlink_to(custom_file)
        self.migrate()
        self.assertEqual(self.file.readlink(), custom_file)
        self.assertEqual(custom_file.read_bytes(), TEMPLATE)

    def test_custom_target_requires_a_matching_replacement_unit(self):
        home = '/srv/agent'
        tailored = TEMPLATE.replace(OLD_HOME, home.encode())
        self.file.write_bytes(tailored)
        self.migrate(home)
        self.assertEqual(self.file.read_bytes(), tailored)
        self.unit.write_bytes(BASE_UNIT.replace(OLD_HOME, home.encode()))
        self.migrate(home)
        self.assertEqual(self.exec_start(), ['/usr/bin/node /srv/agent/.msb/bot/index.js'])

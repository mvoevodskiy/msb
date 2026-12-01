"""Fleet restart guards, without opening real units or profile paths."""
from pathlib import Path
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

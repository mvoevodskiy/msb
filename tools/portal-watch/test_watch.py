"""Exercise only the duplicate-instance path of the Linux portal watcher."""
import fcntl
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest


class WatchLockTest(unittest.TestCase):
    @unittest.skipUnless(shutil.which('flock'), 'the watcher uses util-linux flock')
    def test_busy_watcher_preserves_restart_budget_and_status(self):
        source = (Path(__file__).parent / 'watch.sh').read_text()
        with tempfile.TemporaryDirectory() as tmp:
            watch = Path(tmp) / 'tools/portal-watch'
            watch.mkdir(parents=True)
            # Redirect the operator's fixed installation path into the fixture.
            script = Path(tmp) / 'watch.sh'
            root = 'ROOT="/home/mvoevodskiy/Projects/msb"'
            self.assertIn(root, source)
            script.write_text(source.replace(root, 'ROOT="' + tmp + '"', 1))
            counter = watch / 'restarts.count'
            status = watch / 'status.txt'
            counter.write_text('3\n')
            status.write_text('running pid=fixture\n')
            with (watch / 'watch.lock').open('w') as lock:
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
                result = subprocess.run(['bash', str(script)], capture_output=True, timeout=3)
            self.assertEqual(result.returncode, 0)
            self.assertEqual(counter.read_text(), '3\n')
            self.assertEqual(status.read_text(), 'running pid=fixture\n')


if __name__ == '__main__':
    unittest.main()

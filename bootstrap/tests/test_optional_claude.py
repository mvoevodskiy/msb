"""Exercise only the optional npm block, without installing software."""
from pathlib import Path
import subprocess
import unittest


class OptionalClaude(unittest.TestCase):
    def test_missing_cli_and_failed_download_do_not_abort_install(self):
        source = (Path(__file__).resolve().parents[1] / 'install.sh').read_text()
        block = source[source.index('  if ! command -v claude'):source.index('  log "playwright chromium')]
        script = """
set -e
command() { return 1; }
npm() { echo "$@"; return 1; }
log() { :; }
warn() { echo warning; }
""" + block.replace('/usr/lib/node_modules/', '/dev/null/') + 'echo continued'
        result = subprocess.run(['bash', '-c', script], text=True, capture_output=True)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stdout.splitlines(),
                         ['install -g @anthropic-ai/claude-code', 'warning', 'continued'])

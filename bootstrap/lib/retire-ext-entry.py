"""Retire the unmodified entry point written by the former CLI overlay installer."""
import os
from pathlib import Path
import sys
import tempfile


def retire(units, msb_home, source):
    if not (source / '.msb/bot/src/providers/install.mjs').is_file():
        return
    base = units / 'msb-bot@.service'
    directory = units / (base.name + '.d')
    entry = directory / '60-ext-entry.conf'
    if directory.is_symlink() or entry.is_symlink() or not entry.is_file():
        return
    # The legacy installer substituted its --target for /home/client in all lines.
    template = Path(__file__).with_name('legacy-60-ext-entry.conf').read_bytes()
    expected = template.replace(b'/home/client', os.fsencode(msb_home.parent))
    launcher = b'ExecStart=/usr/bin/node ' + os.fsencode(msb_home / 'bot/index.js')
    try:
        current = entry.read_bytes()
    except FileNotFoundError:
        return
    if (msb_home.name != '.msb' or current != expected or
            [line for line in base.read_bytes().splitlines() if line.startswith(b'ExecStart=')] != [launcher]):
        return

    # A unique, non-.conf destination preserves the old bytes and earlier backups.
    fd, backup = tempfile.mkstemp(prefix=entry.name + '.disabled-', dir=directory)
    os.close(fd)
    try:
        entry.replace(backup)
    except FileNotFoundError:
        Path(backup).unlink(missing_ok=True)
        return
    except OSError:
        Path(backup).unlink(missing_ok=True)
        raise
    print(f'[msb-bootstrap] Прежний вход CLI отключён: {backup}')


if __name__ == '__main__':
    retire(Path(sys.argv[1]), Path(sys.argv[2]), Path(sys.argv[3]))

"""Back up both bot profiles and change only their opt-in JSON member while stopped."""
import json
import os
from pathlib import Path
import stat
import tempfile


FLAG = 'privateTopicPilot'


def flag_member(raw):
    """Locate the top-level member without re-serializing other data or JSON numbers."""
    text = raw.decode('utf-8')
    decoder = json.JSONDecoder()
    if not isinstance(decoder.decode(text), dict):
        raise ValueError('Bot state is not a JSON object')

    def skip(index):
        while index < len(text) and text[index] in ' \t\r\n':
            index += 1
        return index

    opening = skip(0)
    index = skip(opening + 1)
    first = index
    member = None
    previous_comma = None
    while text[index] != '}':
        key_start = index
        key, end = decoder.raw_decode(text, index)
        value_start = skip(skip(end) + 1)
        value, value_end = decoder.raw_decode(text, value_start)
        next_token = skip(value_end)
        comma = next_token if text[next_token] == ',' else None
        if key == FLAG:
            if member is not None or type(value) is not bool:
                raise ValueError('Ambiguous pilot flag in bot state')
            if comma is not None:
                removal = (key_start, comma + 1)
            else:
                removal = (key_start if previous_comma is None else previous_comma, value_end)
            member = (value, (value_start, value_end), removal)
        previous_comma = comma
        index = skip(comma + 1) if comma is not None else next_token
    return text, opening, text[first] != '}', member


def edit_flag(raw, expected, desired):
    text, opening, has_members, member = flag_member(raw)
    current = member[0] if member else None
    if current is desired:
        return raw
    if current is not expected:
        raise RuntimeError('Pilot flag changed independently')
    if member is None:
        start = end = opening + 1
        replacement = json.dumps(FLAG) + ':' + json.dumps(desired) + (',' if has_members else '')
    elif desired is None:
        start, end = member[2]
        replacement = ''
    else:
        start, end = member[1]
        replacement = json.dumps(desired)
    return (text[:start] + replacement + text[end:]).encode('utf-8')


def private_write(path, raw):
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
    with os.fdopen(fd, 'wb') as stream:
        stream.write(raw)
        stream.flush()
        os.fsync(stream.fileno())


class PilotProfiles:
    def __init__(self, base, home, backup, bots, commit):
        self.base, self.home, self.directory = base, home, backup / 'profiles'
        self.bots, self.commit = bots, commit

    def relative(self, bot):
        return f'.msb/bots/{bot}/state.json'

    def live(self, bot):
        directory = self.base.open_parent(self.home, self.relative(bot))
        try:
            return self.base.read_entry(directory, 'state.json')
        finally:
            os.close(directory)

    def check_enable(self, protected):
        backup_device = self.directory.parent.parent.stat().st_dev
        expected_owner = self.base.bot_owner()[:2]
        for bot in self.bots:
            info, raw = self.live(bot)
            if info != protected[self.relative(bot)] or (info['uid'], info['gid']) != expected_owner:
                raise RuntimeError('Unexpected opt-in profile identity: ' + bot)
            if info['dev'] != backup_device:
                raise RuntimeError('Profile backup is on another filesystem')
            flag_member(raw)

    def snapshot(self, protected, enable):
        if enable:
            self.check_enable(protected)
        self.directory.mkdir(mode=0o700)
        records = {}
        for bot in self.bots:
            info, raw = self.live(bot)
            if info != protected[self.relative(bot)]:
                raise RuntimeError('Bot profile changed during backup: ' + bot)
            private_write(self.directory / (bot + '.json'), raw)
            records[bot] = info['sha256']
        manifest = {'source_commit': self.commit, 'enable': enable, 'states': records}
        private_write(self.directory / 'manifest.json', json.dumps(manifest).encode())
        self.base.sync_dir(self.directory)
        self.base.sync_dir(self.directory.parent)
        self.backup_flags()

    def backup_flags(self):
        info = self.directory.lstat()
        if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.geteuid() or info.st_mode & 0o077:
            raise RuntimeError('Untrusted bot profile backup')
        directory = self.base.open_directory(self.directory)
        try:
            def private_read(name):
                observed, raw = self.base.read_entry(directory, name)
                if observed['uid'] != os.geteuid() or observed['mode'] != 0o600:
                    raise RuntimeError('Untrusted profile backup file')
                return observed['sha256'], raw
            _, raw = private_read('manifest.json')
            manifest = json.loads(raw)
            if manifest.get('source_commit') != self.commit or type(manifest.get('enable')) is not bool or \
                    set(manifest.get('states', {})) != set(self.bots):
                raise RuntimeError('Invalid profile backup manifest')
            flags = {}
            for bot in self.bots:
                digest, raw = private_read(bot + '.json')
                if digest != manifest['states'][bot]:
                    raise RuntimeError('Damaged bot profile backup: ' + bot)
                if manifest['enable']:
                    member = flag_member(raw)[3]
                    flags[bot] = member[0] if member else None
            return flags
        finally:
            os.close(directory)

    def exchange(self, bot, before, raw):
        # Keep both inodes in the transaction until the filesystem readback succeeds.
        file, name = tempfile.mkstemp(prefix=bot + '-exchange-', dir=self.directory)
        with os.fdopen(file, 'wb') as stream:
            stream.write(raw)
            stream.flush()
            os.fchown(stream.fileno(), before['uid'], before['gid'])
            os.fchmod(stream.fileno(), before['mode'])
            os.fsync(stream.fileno())
        name = Path(name).name
        saved = self.base.open_directory(self.directory)
        live = self.base.open_parent(self.home, self.relative(bot))
        try:
            candidate, _ = self.base.read_entry(saved, name)
            if self.base.read_entry(live, 'state.json')[0] != before:
                raise RuntimeError('Bot profile changed before atomic exchange: ' + bot)
            self.base.rename_atomic(saved, name, live, 'state.json', exchange=True)
            displaced, _ = self.base.read_entry(saved, name)
            published, _ = self.base.read_entry(live, 'state.json')
            if displaced != before:
                if published == candidate:
                    self.base.rename_atomic(saved, name, live, 'state.json', exchange=True)
                    if self.base.read_entry(live, 'state.json')[0] != displaced:
                        raise RuntimeError('Concurrent profile exchange needs recovery: ' + bot)
                raise RuntimeError('Independent bot profile edit was retained: ' + bot)
            if published != candidate:
                raise RuntimeError('Bot profile changed after atomic exchange: ' + bot)
            return published
        finally:
            os.close(live)
            os.close(saved)

    def transition(self, protected, *, applied):
        flags = self.backup_flags()
        expected = dict(protected)
        for bot, original in flags.items():
            info, current = self.live(bot)
            key = self.relative(bot)
            if info != protected[key]:
                raise RuntimeError('Bot profile changed after shutdown: ' + bot)
            before, after = (original, True) if applied else (True, original)
            changed = edit_flag(current, before, after)
            if changed != current:
                expected[key] = self.exchange(bot, info, changed)
        return expected

    def verify_flags(self, *, applied):
        for bot, original in self.backup_flags().items():
            member = flag_member(self.live(bot)[1])[3]
            if (member[0] if member else None) is not (True if applied else original):
                raise RuntimeError('Unexpected deployed pilot flag: ' + bot)

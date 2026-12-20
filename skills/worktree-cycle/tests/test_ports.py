import concurrent.futures
import json
import os
from pathlib import Path
import socket
import subprocess
import sys
import tempfile
import time
import unittest

SCRIPT = Path(__file__).resolve().parents[1] / 'scripts' / 'reserve-ports.py'


class PortReservations(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix='port-reservations-')
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.env = {**os.environ, 'WORKTREE_CYCLE_PORT_REGISTRY': str(self.root / 'registry.json')}

    def reserve(self, name, base=None):
        git_dir = self.root / name
        git_dir.mkdir(exist_ok=True)
        cmd = [sys.executable, str(SCRIPT), '--repo', str(self.root / name),
               '--branch', 'feature', '--git-dir', str(git_dir)]
        if base is not None:
            cmd += ['--port-base', str(base)]
        return subprocess.run(cmd, env=self.env, capture_output=True, text=True)

    def test_explicit_collision_across_repositories(self):
        first = self.reserve('one')
        self.assertEqual(first.returncode, 0, first.stderr)
        second = self.reserve('two', int(first.stdout))
        self.assertNotEqual(second.returncode, 0)
        self.assertIn('reserved', second.stderr)
        self.assertFalse((self.root / 'two' / 'worktree-ports').exists())

    def test_explicit_occupied_port_is_rejected(self):
        with socket.socket() as listener:
            for port in range(20000, 30000, 10):
                try:
                    listener.bind(('127.0.0.1', port))
                    break
                except OSError:
                    continue
            else:
                self.skipTest('no free fixture port')
            listener.listen()
            result = self.reserve('busy', port)
            self.assertNotEqual(result.returncode, 0)
            self.assertIn('unavailable', result.stderr)

    def test_concurrent_allocations_are_unique(self):
        with concurrent.futures.ThreadPoolExecutor(max_workers=4) as pool:
            results = list(pool.map(self.reserve, ['a', 'b', 'c', 'd']))
        for result in results:
            self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(len({r.stdout.strip() for r in results}), 4)
        self.assertEqual(len(json.loads((self.root / 'registry.json').read_text())), 4)

    def test_fresh_lock_file_survives_simultaneous_first_use(self):
        # Regression: the lock used to seed a byte into a fresh lock file, and a process could
        # flush that byte into the region another had just locked; Windows answers EACCES.
        # Start several lockers at the same instant against a lock file nobody has created.
        helper = '\n'.join([
            'import importlib.util, os, sys, time',
            'from pathlib import Path',
            'spec = importlib.util.spec_from_file_location("rp", sys.argv[1])',
            'rp = importlib.util.module_from_spec(spec); spec.loader.exec_module(rp)',
            'lock, start = Path(sys.argv[2]), float(sys.argv[3])',
            'while time.time() < start: pass',
            'with rp.registry_lock(lock):',
            '    fd = os.open(lock.with_name("held"), os.O_CREAT | os.O_EXCL | os.O_WRONLY)',
            '    time.sleep(0.002); os.close(fd); os.unlink(lock.with_name("held"))',
        ])
        for attempt in range(2):
            lock = self.root / f'fresh-{attempt}.lock'
            start = time.time() + 1.0
            procs = [subprocess.Popen([sys.executable, '-c', helper, str(SCRIPT), str(lock), str(start)],
                                      stderr=subprocess.PIPE, text=True) for _ in range(8)]
            for proc in procs:
                _, err = proc.communicate()
                self.assertEqual(proc.returncode, 0, err)

    def test_auto_allocation_skips_new_listener_on_preferred_block(self):
        first = self.reserve('same')
        self.assertEqual(first.returncode, 0, first.stderr)
        base = int(first.stdout)
        (self.root / 'same' / 'worktree-ports').unlink()
        with socket.socket() as listener:
            listener.bind(('127.0.0.1', base))
            listener.listen()
            second = self.reserve('same')
            self.assertEqual(second.returncode, 0, second.stderr)
            self.assertNotEqual(int(second.stdout), base)

    def test_unreadable_registered_git_dirs_do_not_block_allocation(self):
        blocker = self.root / 'not-a-dir'
        blocker.write_text('file', encoding='utf-8')
        as_dir = self.root / 'ports-is-dir'
        (as_dir / 'worktree-ports').mkdir(parents=True)
        rows = [{'git_dir': str(blocker / 'gitdir'), 'base': 20000},
                {'git_dir': str(as_dir), 'base': 20010}]
        (self.root / 'registry.json').write_text(json.dumps(rows), encoding='utf-8')
        result = self.reserve('fresh')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertTrue((self.root / 'fresh' / 'worktree-ports').exists())

    def test_corrupt_registry_is_not_overwritten(self):
        path = self.root / 'registry.json'
        path.write_text('{broken', encoding='utf-8')
        result = self.reserve('one')
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(path.read_text(), '{broken')
        self.assertFalse((self.root / 'one' / 'worktree-ports').exists())


class DefaultRegistryLocation(unittest.TestCase):
    """The registry without WORKTREE_CYCLE_PORT_REGISTRY, under a throwaway home."""

    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix='port-registry-home-')
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name).resolve()
        self.home = self.root / 'home'
        self.home.mkdir()
        env = {k: v for k, v in os.environ.items() if k != 'WORKTREE_CYCLE_PORT_REGISTRY'}
        self.env = {**env, 'HOME': str(self.home), 'USERPROFILE': str(self.home)}
        # These tests write to the default location. Refuse to run unless that is the fake home,
        # or they would move the developer's real registry.
        seen = subprocess.run([sys.executable, '-c', 'from pathlib import Path; print(Path.home().resolve())'],
                              env=self.env, capture_output=True, text=True).stdout.strip()
        if Path(seen) != self.home:
            self.fail(f'Path.home() is {seen}, not the test home; refusing to touch it')
        self.registry = self.home / '.agents' / 'worktree-cycle' / 'ports.json'
        self.legacy = self.home / '.cache' / 'worktree-cycle' / 'ports.json'

    def reserve(self, name, env=None):
        git_dir = self.root / name
        git_dir.mkdir(exist_ok=True)
        return subprocess.run([sys.executable, str(SCRIPT), '--repo', str(git_dir), '--branch', 'feature',
                               '--git-dir', str(git_dir)], env=env or self.env, capture_output=True, text=True)

    def reserved_row(self, name, base):
        git_dir = self.root / name
        git_dir.mkdir()
        (git_dir / 'worktree-ports').write_text(f'WORKTREE_PORT_BASE={base}\n', encoding='utf-8')
        return {'git_dir': str(git_dir), 'base': base}

    def write(self, path, rows):
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(json.dumps(rows), encoding='utf-8')

    def bases(self, path):
        return sorted(row['base'] for row in json.loads(path.read_text(encoding='utf-8')))

    def test_registry_lives_under_agents(self):
        result = self.reserve('one')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.bases(self.registry), [int(result.stdout)])
        self.assertTrue(self.registry.with_suffix('.lock').exists())
        self.assertFalse((self.home / '.cache').exists())
        self.assertEqual(result.stderr, '')

    def test_legacy_registry_is_moved_once(self):
        self.write(self.legacy, [self.reserved_row('old', 29990)])
        first = self.reserve('one')
        self.assertEqual(first.returncode, 0, first.stderr)
        self.assertIn('port registry moved', first.stderr)
        self.assertFalse(self.legacy.exists())
        self.assertEqual(self.bases(self.registry), sorted([29990, int(first.stdout)]))
        second = self.reserve('two')
        self.assertEqual(second.returncode, 0, second.stderr)
        self.assertEqual(second.stderr, '')
        self.assertEqual(len(self.bases(self.registry)), 3)

    def test_both_registries_use_the_new_one_and_report_the_old(self):
        self.write(self.registry, [self.reserved_row('new', 29980)])
        self.write(self.legacy, [self.reserved_row('old', 29990)])
        before = self.legacy.read_bytes()
        result = self.reserve('one')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('old port registry remains', result.stderr)
        self.assertEqual(self.legacy.read_bytes(), before)
        self.assertEqual(self.bases(self.registry), sorted([29980, int(result.stdout)]))

    def test_override_leaves_the_legacy_registry_alone(self):
        self.write(self.legacy, [self.reserved_row('old', 29990)])
        before = self.legacy.read_bytes()
        override = self.root / 'override.json'
        result = self.reserve('one', {**self.env, 'WORKTREE_CYCLE_PORT_REGISTRY': str(override)})
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stderr, '')
        self.assertEqual(self.legacy.read_bytes(), before)
        self.assertTrue(override.exists())
        self.assertFalse(self.registry.exists())


if __name__ == '__main__':
    unittest.main()

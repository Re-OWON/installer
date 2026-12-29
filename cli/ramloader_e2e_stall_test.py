#!/usr/bin/env python3
"""The stall watch of the emulator runs (Bench.watch, ToolBench) on a fake clock and a fake machine: a run without an answer to the host and
without a watchdog kick is ended after STALL_S, a long computation that kicks is not. No emulator, no port, no file.

Run: python3 -I installer/cli/ramloader_e2e_stall_test.py (cwd hds307s/). Exit: 0 PASS, 1 FAIL."""
import contextlib
import io
import os
import sys
import types
import unittest
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)   # -I drops the script dir from sys.path
sys.path.insert(0, os.path.join(HERE, "..", "common"))
import ramloader_e2e_emu as M  # noqa: E402
import ramloader_e2e_tool as T  # noqa: E402

CRC_S = 600                 # a CRC-32 of the drive under the emulator: minutes without a poll, a kick per 1 KB


class Ended(Exception):
    """In place of os._exit."""


class Clock:
    """Real time that passes only in `sleep`; `each(t)` is what the run does meanwhile."""

    def __init__(self, each):
        self.t, self.each = 0.0, each

    def monotonic(self):
        return self.t

    def sleep(self, seconds):
        self.t += seconds
        self.each(self.t)


def fake_machine():
    """A Machine without its image: `answered` is counted by Machine.on_poll, `kicks` by Fwdgt of boot_own_chip.py (both the real owners)."""
    machine = M.Machine(b"", b"", b"", None, None)
    machine.st = dict(cyc=0, fw=types.SimpleNamespace(kicks=0))
    machine.state = lambda: "fake"
    return machine


def watch(each, until):
    """(seconds until the watch ended the run or None, what it printed, the child) of a run that is over at `until`."""
    bench = T.ToolBench.__new__(T.ToolBench)
    bench.m, bench.over, bench.step_name, bench.since = fake_machine(), False, "backup", 0.0
    bench.child = mock.Mock(**{"poll.return_value": None})

    def passes(t):
        each(bench, t)
        bench.over = bench.over or t >= until
    clock, out = Clock(passes), io.StringIO()
    with mock.patch.object(M, "time", clock), mock.patch.object(T, "time", clock), mock.patch.object(os, "_exit", side_effect=Ended), \
            contextlib.redirect_stdout(out):
        try:
            bench.watch()
        except Ended:
            return clock.t, out.getvalue(), bench.child
    return None, out.getvalue(), bench.child


class StallWatch(unittest.TestCase):
    def test_silence_without_a_kick_is_told_after_stall_s(self):
        ended, said, child = watch(lambda bench, t: None, 2 * T.COMMAND_WALL_S)
        self.assertIsNotNone(ended)
        self.assertLessEqual(ended, M.STALL_S + 2)
        self.assertGreater(ended, M.STALL_S)
        self.assertIn("STALL in step 'backup': fake", said)
        self.assertIn("VERDICT ramloader_e2e_tool FAIL", said)
        child.kill.assert_called_once_with()

    def test_the_time_counts_from_the_last_kick(self):
        def crc_then_nothing(bench, t):
            bench.m.st["fw"].kicks += t <= CRC_S
        ended, _, _ = watch(crc_then_nothing, 2 * T.COMMAND_WALL_S)
        self.assertIsNotNone(ended)
        self.assertTrue(CRC_S + M.STALL_S < ended <= CRC_S + M.STALL_S + 2, ended)

    def test_a_long_computation_that_kicks_is_no_stall(self):
        def kick(bench, t):
            bench.m.st["fw"].kicks += 1
        self.assertEqual(watch(kick, CRC_S)[:2], (None, ""))

    def test_answers_without_a_kick_are_no_stall(self):
        def answer(bench, t):
            bench.m.answered += 1
        self.assertEqual(watch(answer, CRC_S)[:2], (None, ""))

    def test_a_machine_that_has_stopped_does_not_stall(self):
        def reset(bench, t):
            bench.m.ended = "the unit was reset"
        self.assertEqual(watch(reset, CRC_S)[:2], (None, ""))

    def test_a_command_that_never_ends_is_told_after_command_wall_s(self):
        def kick(bench, t):
            bench.m.st["fw"].kicks += 1
        ended, said, _ = watch(kick, 2 * T.COMMAND_WALL_S)
        self.assertIsNotNone(ended)
        self.assertLessEqual(ended, T.COMMAND_WALL_S + 2)
        self.assertIn("TOO LONG in step 'backup'", said)


if __name__ == "__main__":
    unittest.main()

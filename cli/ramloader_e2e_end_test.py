#!/usr/bin/env python3
"""The judge of how an install ends in the emulator runs (ramloader_e2e_tool.py ToolBench.command, ramloader_e2e_emu.py Machine and Bench): the
release of PA1 is the end of a step that wants OFF, with the tool ended by 0 and every flash write complete, and a problem at any other time.
No emulator and no loader image; the tool is /bin/true or /bin/false. Writes only into fresh temporary directories.

Run: python3 -I installer/cli/ramloader_e2e_end_test.py (cwd hds307s/). Exit: 0 PASS, 1 FAIL."""
import os
import pty
import shutil
import sys
import tempfile
import types
import unittest
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)   # -I drops the script dir from sys.path
sys.path.insert(0, os.path.join(HERE, "..", "common"))
sys.path.insert(0, os.path.join(HERE, "..", "firmware", "toolchain", "flash"))
import boot_own_emu as B  # noqa: E402
import ramloader_e2e_emu as M  # noqa: E402
import ramloader_e2e_tool as T  # noqa: E402
from boot_own_app_emu import FpgaNor, Nor  # noqa: E402

RUNS_ON, RESET, OFF = M.End.RUNS_ON, M.End.RESET, M.End.OFF
PA1, BOP, BC = 1 << 1, M.GPIOA + 0x10, M.GPIOA + 0x14


def machine():
    m = M.Machine(b"", b"", b"", Nor(b"\xff" * 16), FpgaNor(b"\xff" * 0x20000))
    m.st, m.mu = dict(cyc=0, stop=None), mock.Mock()
    return m


def write_pin(m, addr, value):
    m.on_pin_write(mock.Mock(**{"reg_read.return_value": 0}), None, addr, 4, value, None)


def sent(nor, *data):
    nor.cs(True)
    for byte in data:
        nor.data(byte)


class ReleaseOfPa1(unittest.TestCase):
    def test_pa1_low_by_either_register_ends_the_run_as_off(self):
        for addr, value in ((BC, PA1), (BOP, PA1 << 16)):
            m = machine()
            write_pin(m, addr, value)
            self.assertEqual((m.end, m.st["stop"]), (OFF, "idle"))
            m.mu.emu_stop.assert_called_once_with()

    def test_pa1_high_and_the_other_pins_do_not(self):
        m = machine()
        for addr, value in ((BOP, PA1), (BOP, PA1 | PA1 << 16), (BC, 1), (M.GPIOB + 0x14, PA1)):
            write_pin(m, addr, value)
        self.assertEqual((m.end, m.st["stop"]), (RUNS_ON, None))


class WritesComplete(unittest.TestCase):
    def test_a_flash_at_rest_has_no_unfinished_write(self):
        m = machine()
        self.assertEqual(M.unfinished_writes(types.SimpleNamespace(busy=0), m.drive, m.fpga), [])

    def test_a_busy_internal_flash_is_named(self):
        m = machine()
        self.assertEqual(M.unfinished_writes(types.SimpleNamespace(busy=1), m.drive, m.fpga), ["internal flash"])

    def test_a_program_of_the_fpga_flash_is_complete_only_when_its_busy_bit_was_polled_down(self):
        m, idle = machine(), types.SimpleNamespace(busy=0)
        seen = []
        for data in ((0x06,), (0x02, 0, 0, 0, 0x55)):
            sent(m.fpga, *data)
            seen.append(M.unfinished_writes(idle, m.drive, m.fpga))
            m.fpga.cs(False)
            seen.append(M.unfinished_writes(idle, m.drive, m.fpga))
        self.assertEqual(seen, [["FPGA flash"]] * 4)
        sent(m.fpga, 0x05, 0, 0)
        m.fpga.cs(False)
        self.assertEqual(M.unfinished_writes(idle, m.drive, m.fpga), [])


class EndOfACommand(unittest.TestCase):
    """ToolBench.command with a tool that has ended and a machine that stopped (or not) as told."""

    def run_command(self, wanted, end, tool="true", unfinished=()):
        """(the failure or None, the problems of the power hold)"""
        bench = T.ToolBench.__new__(T.ToolBench)
        bench.m, bench.planted, bench.runs, bench.label = machine(), None, 0, ""
        bench.open_port = mock.Mock()
        bench.port = mock.Mock()

        def pump(child):
            child.wait()
            bench.m.end, bench.m.unfinished = end, list(unfinished)
            if end is not RUNS_ON:
                raise M.MachineStopped("told by the test")
        bench.pump = pump
        master, bench.slave = pty.openpty()
        try:
            with tempfile.TemporaryDirectory() as work, mock.patch.object(T, "NODE", shutil.which(tool)):
                bench.bed = types.SimpleNamespace(work=work, tool="reowon.mjs", yes_to_the_image=lambda fpga: [])
                try:
                    bench.command("install", ["install"], wanted)
                    failure = None
                except M.StepFail as err:
                    failure = str(err)
        finally:
            os.close(master)
            os.close(bench.slave)
        return failure, bench.power_problems()

    def test_off_with_every_write_complete_is_the_end_of_an_install(self):
        self.assertEqual(self.run_command(OFF, OFF), (None, []))

    def test_a_restart_in_place_of_off_fails_and_names_both_ends(self):
        failure, problems = self.run_command(OFF, RESET)
        self.assertIn(RESET.value, failure)
        self.assertIn("wanted: " + OFF.value, failure)
        self.assertEqual(problems, [])

    def test_a_loader_that_runs_on_in_place_of_off_fails(self):
        failure, _ = self.run_command(OFF, RUNS_ON)
        self.assertIn(RUNS_ON.value, failure)
        self.assertIn("wanted: " + OFF.value, failure)

    def test_off_before_the_last_write_is_complete_fails_and_is_a_problem(self):
        failure, problems = self.run_command(OFF, OFF, unfinished=["FPGA flash"])
        self.assertIn("before the last write was complete: FPGA flash", failure)
        self.assertEqual(problems, ["the power hold PA1 was released, the write into the FPGA flash was not complete"])

    def test_off_with_a_tool_that_failed_fails_and_is_a_problem(self):
        failure, problems = self.run_command(OFF, OFF, tool="false")
        self.assertIn("the tool ended with 1 and " + OFF.value, failure)
        self.assertEqual(problems, ["the power hold PA1 was released"])

    def test_off_where_the_loader_must_run_on_or_restart_fails_and_is_a_problem(self):
        for wanted in (RUNS_ON, RESET):
            failure, problems = self.run_command(wanted, OFF)
            self.assertIn("%s, wanted: %s" % (OFF.value, wanted.value), failure)
            self.assertEqual(problems, ["the power hold PA1 was released"])

    def test_the_other_two_ends_pass_where_they_are_wanted(self):
        for end in (RUNS_ON, RESET):
            self.assertEqual(self.run_command(end, end), (None, []))

    def test_a_tool_that_outlives_the_unit_fails(self):
        self.assertIn("has not ended", T.end_problem(None, [], OFF, OFF, []))


class Commands(unittest.TestCase):
    def test_only_a_first_install_wants_off(self):
        bed = T.Bed.__new__(T.Bed)
        bed.work, bed.release = "work", "REOWON.UPP"
        self.assertEqual([bed.backup("a")[2], bed.restore("a", "b")[2], bed.install("a")[2]], [RUNS_ON, RUNS_ON, OFF])


class NextStart(unittest.TestCase):
    def test_the_start_of_the_end_flash_is_a_power_on_without_the_ram_of_the_loader(self):
        with mock.patch.object(B, "run_boot", side_effect=KeyboardInterrupt) as run_boot, self.assertRaises(KeyboardInterrupt):
            M.start_bootloader(M.Log(), "start", b"flash", b"drive", True)
        self.assertEqual(run_boot.call_args.args, (b"flash", b"drive"))
        self.assertEqual((run_boot.call_args.kwargs["cause"], run_boot.call_args.kwargs["kept"]), (B.POWER_ON, None))


if __name__ == "__main__":
    unittest.main()

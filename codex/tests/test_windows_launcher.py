import os
from pathlib import Path
import shutil
import stat
import subprocess
import tempfile
import unittest


LAUNCHER = Path(__file__).parents[1] / "pirten.ps1"
SCRIPT_TEXT = LAUNCHER.read_text(encoding="utf-8")


class WindowsLauncherStaticTests(unittest.TestCase):
    def test_launcher_declares_all_dispatch_targets(self):
        self.assertIn("$PSScriptRoot", SCRIPT_TEXT)
        self.assertIn("plugins/pirten/scripts/pirten.py", SCRIPT_TEXT)
        self.assertIn("../plugin/terminal.mjs", SCRIPT_TEXT)
        self.assertIn("../plugin/codex-web.mjs", SCRIPT_TEXT)
        self.assertIn("-ExecutableName 'python'", SCRIPT_TEXT)
        self.assertIn("-ExecutableName 'node'", SCRIPT_TEXT)

    def test_launcher_checks_dependencies_and_target_files(self):
        self.assertIn("Test-Path -LiteralPath $TargetPath -PathType Leaf", SCRIPT_TEXT)
        self.assertIn("Get-Command -Name $ExecutableName -CommandType Application", SCRIPT_TEXT)
        self.assertIn("required file is missing", SCRIPT_TEXT)
        self.assertIn("required dependency is unavailable", SCRIPT_TEXT)

    def test_launcher_preserves_dispatch_boundaries(self):
        self.assertIn("$args.Count -eq 0 -or $args[0] -ceq 'panel'", SCRIPT_TEXT)
        self.assertIn("$args[1..($args.Count - 1)]", SCRIPT_TEXT)
        self.assertIn("$args.Count -eq 1 -and $args[0] -ceq 'web'", SCRIPT_TEXT)
        self.assertIn("& $command.Source -B $TargetPath @Arguments", SCRIPT_TEXT)
        self.assertIn("$exitCode = $LASTEXITCODE", SCRIPT_TEXT)
        self.assertIn("exit $exitCode", SCRIPT_TEXT)

    def test_launcher_does_not_start_a_browser_or_echo_arguments(self):
        forbidden = ("Start-Process", "Invoke-Item", "Start " , "Write-Host", "Write-Output")
        for token in forbidden:
            self.assertNotIn(token, SCRIPT_TEXT)


@unittest.skipUnless(shutil.which("pwsh"), "PowerShell 7 (pwsh) is unavailable")
class WindowsLauncherPowerShellTests(unittest.TestCase):
    def setUp(self):
        self.temporary_directory = tempfile.TemporaryDirectory(prefix="pirten-launcher-")
        root = Path(self.temporary_directory.name) / "含 空格的目录"
        self.codex_directory = root / "codex"
        self.plugin_directory = root / "plugin"
        self.bin_directory = root / "bin"
        self.script_path = self.codex_directory / "pirten.ps1"
        self.python_target = self.codex_directory / "plugins" / "pirten" / "scripts" / "pirten.py"
        self.terminal_target = self.plugin_directory / "terminal.mjs"
        self.web_target = self.plugin_directory / "codex-web.mjs"
        self.log_path = root / "target-arguments.log"

        self.python_target.parent.mkdir(parents=True)
        self.plugin_directory.mkdir(parents=True)
        self.bin_directory.mkdir(parents=True)
        shutil.copyfile(LAUNCHER, self.script_path)
        for target in (self.python_target, self.terminal_target, self.web_target):
            target.write_text("placeholder\n", encoding="utf-8")
        self._write_fake_commands()

    def tearDown(self):
        self.temporary_directory.cleanup()

    def _write_fake_commands(self):
        if os.name == "nt":
            command = """@echo off
if exist "%PIRTEN_TEST_LOG%" del "%PIRTEN_TEST_LOG%"
:write_argument
if "%~1"=="" goto done
>>"%PIRTEN_TEST_LOG%" echo(%~1
shift
goto write_argument
:done
exit /b %PIRTEN_TEST_EXIT%
"""
            for name in ("node.cmd", "python.cmd"):
                (self.bin_directory / name).write_text(command, encoding="utf-8")
        else:
            command = """#!/bin/sh
rm -f "$PIRTEN_TEST_LOG"
for argument in "$@"; do
    printf '%s\\n' "$argument" >> "$PIRTEN_TEST_LOG"
done
exit "$PIRTEN_TEST_EXIT"
"""
            for name in ("node", "python"):
                path = self.bin_directory / name
                path.write_text(command, encoding="utf-8")
                path.chmod(path.stat().st_mode | stat.S_IXUSR)

    def _run_launcher(self, *arguments, exit_code="0", include_commands=True):
        environment = os.environ.copy()
        environment["PIRTEN_TEST_LOG"] = str(self.log_path)
        environment["PIRTEN_TEST_EXIT"] = str(exit_code)
        if include_commands:
            environment["PATH"] = str(self.bin_directory) + os.pathsep + environment.get("PATH", "")
        else:
            environment["PATH"] = str(self.bin_directory)
        return subprocess.run(
            [
                shutil.which("pwsh"),
                "-NoLogo",
                "-NoProfile",
                "-NonInteractive",
                "-File",
                str(self.script_path),
                *arguments,
            ],
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            env=environment,
        )

    def _logged_arguments(self):
        if not self.log_path.exists():
            return None
        return self.log_path.read_text(encoding="utf-8").splitlines()

    def test_no_arguments_runs_terminal_without_arguments(self):
        result = self._run_launcher(exit_code=23)
        self.assertEqual(result.returncode, 23)
        self.assertEqual(self._logged_arguments(), [str(self.terminal_target)])

    def test_panel_strips_mode_and_preserves_unicode_space_arguments(self):
        forwarded = "中文 目录/项目"
        result = self._run_launcher("panel", "--title", forwarded, exit_code=19)
        self.assertEqual(result.returncode, 19)
        self.assertEqual(
            self._logged_arguments(),
            [str(self.terminal_target), "--title", forwarded],
        )

    def test_web_runs_only_without_extra_arguments(self):
        result = self._run_launcher("web", exit_code=11)
        self.assertEqual(result.returncode, 11)
        self.assertEqual(self._logged_arguments(), [str(self.web_target)])

    def test_python_arguments_keep_order_and_exit_code(self):
        repo = "中文 项目"
        result = self._run_launcher("--repo", repo, "--mode", "值", exit_code=13)
        self.assertEqual(result.returncode, 13)
        self.assertEqual(
            self._logged_arguments(),
            ["-B", str(self.python_target), "--repo", repo, "--mode", "值"],
        )

    def test_web_with_extra_arguments_remains_python_arguments(self):
        result = self._run_launcher("web", "unexpected", exit_code=17)
        self.assertEqual(result.returncode, 17)
        self.assertEqual(
            self._logged_arguments(),
            ["-B", str(self.python_target), "web", "unexpected"],
        )
        self.assertNotIn("unexpected", result.stderr)

    def test_missing_file_is_reported_without_invoking_node(self):
        self.terminal_target.unlink()
        result = self._run_launcher(exit_code=7)
        self.assertEqual(result.returncode, 1)
        self.assertIsNone(self._logged_arguments())
        self.assertIn("terminal.mjs", result.stderr)

    def test_missing_node_dependency_is_reported(self):
        (self.bin_directory / ("node.cmd" if os.name == "nt" else "node")).unlink()
        result = self._run_launcher(include_commands=False)
        self.assertEqual(result.returncode, 127)
        self.assertIsNone(self._logged_arguments())
        self.assertIn("node", result.stderr)


if __name__ == "__main__":
    unittest.main()

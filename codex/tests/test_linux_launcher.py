import json
import os
from pathlib import Path
import stat
import subprocess
import sys
import tempfile
import unittest


REPOSITORY_ROOT = Path(__file__).resolve().parents[2]
CODEX_ROOT = REPOSITORY_ROOT / "codex"
LAUNCHER_SOURCE = CODEX_ROOT / "pirten"
INSTALL_SOURCE = CODEX_ROOT / "install.sh"


@unittest.skipUnless(os.name == "posix", "Linux launcher tests require POSIX")
class LinuxLauncherTests(unittest.TestCase):
    def setUp(self):
        self.temp_dir = tempfile.TemporaryDirectory()
        self.root = Path(self.temp_dir.name) / "包 含空格"
        self.codex_dir = self.root / "codex"
        self.plugin_dir = self.root / "plugin"
        self.bin_dir = self.root / "bin"
        self.work_dir = self.root / "调用目录"
        for directory in (self.codex_dir, self.plugin_dir, self.bin_dir, self.work_dir):
            directory.mkdir(parents=True)
        (self.codex_dir / "plugins/pirten/scripts").mkdir(parents=True)
        self.log_path = self.root / "calls.json"
        self._write_executable(self.codex_dir / "pirten", LAUNCHER_SOURCE.read_text())
        self._write_executable(self.codex_dir / "install.sh", INSTALL_SOURCE.read_text())
        self._write_executable(
            self.bin_dir / "node",
            """#!{python}
import json
import os
import sys
from pathlib import Path

Path(os.environ["FAKE_LOG"]).write_text(json.dumps({
    "command": "node",
    "argv": sys.argv[1:],
    "cwd": os.getcwd(),
}, ensure_ascii=False), encoding="utf-8")
sys.exit(int(os.environ.get("FAKE_NODE_STATUS", "0")))
""".replace("{python}", sys.executable),
        )
        self._write_executable(
            self.bin_dir / "python3",
            """#!{python}
import json
import os
import sys
from pathlib import Path

Path(os.environ["FAKE_LOG"]).write_text(json.dumps({
    "command": "python3",
    "argv": sys.argv[1:],
    "cwd": os.getcwd(),
}, ensure_ascii=False), encoding="utf-8")
sys.exit(int(os.environ.get("FAKE_PYTHON_STATUS", "0")))
""".replace("{python}", sys.executable),
        )
        self._write_executable(
            self.bin_dir / "codex",
            """#!{python}
import json
import os
import sys
from pathlib import Path

call = {"argv": sys.argv[1:], "cwd": os.getcwd()}
log = Path(os.environ["FAKE_LOG"])
calls = json.loads(log.read_text(encoding="utf-8")) if log.exists() else []
calls.append(call)
log.write_text(json.dumps(calls, ensure_ascii=False), encoding="utf-8")
if call["argv"][:3] == ["plugin", "marketplace", "add"]:
    sys.exit(int(os.environ.get("FAKE_MARKETPLACE_STATUS", "0")))
sys.exit(int(os.environ.get("FAKE_PLUGIN_STATUS", "0")))
""".replace("{python}", sys.executable),
        )
        self.environment = {
            "PATH": os.pathsep.join((str(self.bin_dir), os.environ.get("PATH", "/usr/bin:/bin"))),
            "HOME": str(self.root / "home"),
            "FAKE_LOG": str(self.log_path),
        }
        Path(self.environment["HOME"]).mkdir()

    def tearDown(self):
        self.temp_dir.cleanup()

    @staticmethod
    def _write_executable(path, content):
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(content, encoding="utf-8")
        path.chmod(path.stat().st_mode | stat.S_IXUSR)

    def _run(self, script, *arguments, extra_environment=None):
        environment = self.environment.copy()
        if extra_environment:
            environment.update(extra_environment)
        return subprocess.run(
            [str(script), *arguments],
            cwd=self.work_dir,
            env=environment,
            text=True,
            capture_output=True,
            check=False,
        )

    def _read_log(self):
        return json.loads(self.log_path.read_text(encoding="utf-8"))

    def test_no_argument_and_panel_forward_arguments_from_any_working_directory(self):
        result = self._run(self.codex_dir / "pirten", "panel", "含 空格", "中文")

        self.assertEqual(result.returncode, 0)
        self.assertEqual(
            self._read_log(),
            {
                "command": "node",
                "argv": [str(self.codex_dir / "../plugin/terminal.mjs"), "含 空格", "中文"],
                "cwd": str(self.work_dir),
            },
        )

        result = self._run(self.codex_dir / "pirten")

        self.assertEqual(result.returncode, 0)
        self.assertEqual(
            self._read_log(),
            {
                "command": "node",
                "argv": [str(self.codex_dir / "../plugin/terminal.mjs")],
                "cwd": str(self.work_dir),
            },
        )

    def test_panel_preserves_node_exit_status(self):
        result = self._run(
            self.codex_dir / "pirten",
            "panel",
            extra_environment={"FAKE_NODE_STATUS": "23"},
        )

        self.assertEqual(result.returncode, 23)

    def test_web_runs_when_component_exists(self):
        (self.plugin_dir / "codex-web.mjs").write_text("placeholder", encoding="utf-8")

        result = self._run(self.codex_dir / "pirten", "web")

        self.assertEqual(result.returncode, 0)
        self.assertEqual(
            self._read_log(),
            {
                "command": "node",
                "argv": [str(self.codex_dir / "../plugin/codex-web.mjs")],
                "cwd": str(self.work_dir),
            },
        )

    def test_web_reports_missing_component_and_does_not_fall_through(self):
        result = self._run(self.codex_dir / "pirten", "web")

        self.assertNotEqual(result.returncode, 0)
        self.assertIn("不含 Web 功能", result.stderr)
        self.assertFalse(self.log_path.exists())

    def test_other_arguments_are_forwarded_to_python_and_status_is_preserved(self):
        arguments = ("--repo", "目录 含中文", "source", "值 with spaces")

        result = self._run(
            self.codex_dir / "pirten",
            *arguments,
            extra_environment={"FAKE_PYTHON_STATUS": "19"},
        )

        self.assertEqual(result.returncode, 19)
        self.assertEqual(
            self._read_log(),
            {
                "command": "python3",
                "argv": [
                    "-B",
                    str(self.codex_dir / "plugins/pirten/scripts/pirten.py"),
                    *arguments,
                ],
                "cwd": str(self.work_dir),
            },
        )

    def test_install_registers_and_installs_without_changing_working_directory(self):
        result = self._run(self.codex_dir / "install.sh")

        self.assertEqual(result.returncode, 0)
        self.assertEqual(
            self._read_log(),
            [
                {
                    "argv": ["plugin", "marketplace", "add", str(self.codex_dir)],
                    "cwd": str(self.work_dir),
                },
                {"argv": ["plugin", "add", "pirten@pirten-local"], "cwd": str(self.work_dir)},
            ],
        )

    def test_install_stops_on_marketplace_failure(self):
        result = self._run(
            self.codex_dir / "install.sh",
            extra_environment={"FAKE_MARKETPLACE_STATUS": "7"},
        )

        self.assertEqual(result.returncode, 7)
        self.assertEqual(len(self._read_log()), 1)

    def test_install_reports_plugin_failure(self):
        result = self._run(
            self.codex_dir / "install.sh",
            extra_environment={"FAKE_PLUGIN_STATUS": "9"},
        )

        self.assertEqual(result.returncode, 9)
        self.assertEqual(len(self._read_log()), 2)


if __name__ == "__main__":
    unittest.main()

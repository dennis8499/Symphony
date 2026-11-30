import subprocess
import sys
import tempfile
import unittest
from pathlib import Path


VALIDATOR = Path(__file__).with_name("validate_harness.py")


class HarnessValidationTest(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.repo = Path(directory.name)
        (self.repo / "harness").mkdir()
        (self.repo / "proof.md").write_text("Observed verification\n", encoding="utf-8")
        self.log = self.repo / "harness" / "build-log.md"
        self.log.write_text(
            "## 2026-11-29T12:00:00+08:00 | TASK-01 | Complete\n"
            "- Candidate: sha256:" + "a" * 64 + "\n"
            "- Command: python -B -m unittest\n"
            "- Result: Exit 0, 6 passed\n"
            "- Evidence: proof.md\n",
            encoding="utf-8",
        )

    def validate(self, *args):
        return subprocess.run(
            [sys.executable, "-B", str(VALIDATOR), "--repo", str(self.repo), *args],
            capture_output=True,
            text=True,
            check=False,
        )

    def test_accepts_completed_phase_with_relative_evidence(self):
        result = self.validate()
        self.assertEqual(0, result.returncode, result.stderr)

    def test_rejects_completion_without_observed_result(self):
        log = self.log.read_text(encoding="utf-8")
        self.log.write_text(log.replace("- Result: Exit 0, 6 passed\n", ""), encoding="utf-8")
        result = self.validate()
        self.assertEqual(1, result.returncode)
        self.assertIn("Result", result.stderr)

    def test_rejects_missing_evidence_target(self):
        (self.repo / "proof.md").unlink()
        result = self.validate()
        self.assertEqual(1, result.returncode)
        self.assertIn("Evidence", result.stderr)

    def test_rejects_absolute_unc_and_traversing_paths(self):
        cases = [
            ("POSIX absolute", "/etc/example"),
            ("Windows drive", "C:/repo/example"),
            ("UNC", r"\\server\share\example"),
            ("POSIX traversal", "harness/../example"),
            ("Windows traversal", r"harness\..\example"),
            ("Windows alternate stream", "harness/PLAN.md:proof"),
        ]
        for name, path in cases:
            with self.subTest(case=name):
                result = self.validate("--approved-path", "harness/PLAN.md", "--proposed-path", path)
                self.assertEqual(1, result.returncode)
                self.assertIn("relative path", result.stderr)

    def test_matches_file_and_case_against_the_approved_set(self):
        accepted = self.validate(
            "--approved-path", "harness/PLAN.md", "--proposed-path", "harness/PLAN.md"
        )
        rejected = self.validate(
            "--approved-path", "harness/PLAN.md", "--proposed-path", "harness/plan.md"
        )
        self.assertEqual(0, accepted.returncode, accepted.stderr)
        self.assertEqual(1, rejected.returncode)
        self.assertIn("unapproved", rejected.stderr)

    def test_path_options_must_be_paired(self):
        result = self.validate("--proposed-path", "harness/PLAN.md")
        self.assertEqual(2, result.returncode)
        self.assertIn("provided together", result.stderr)


if __name__ == "__main__":
    unittest.main()

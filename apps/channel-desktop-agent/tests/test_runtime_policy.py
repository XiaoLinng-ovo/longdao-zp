import json
from pathlib import Path
import unittest


class RuntimePolicyTests(unittest.TestCase):
    def test_browser_policy_denies_by_default_and_supports_nested_sandbox(self):
        root = Path(__file__).resolve().parents[1]
        policy = json.loads((root / "seccomp-browser.json").read_text())
        self.assertEqual(policy["defaultAction"], "SCMP_ACT_ERRNO")
        allowed = {name for rule in policy["syscalls"]
                   if rule["action"] == "SCMP_ACT_ALLOW" and not rule.get("includes")
                   and not rule.get("excludes") and not rule.get("args")
                   for name in rule["names"]}
        self.assertTrue({"clone", "setns", "unshare", "chroot"} <= allowed)
        self.assertTrue({"mount", "ptrace", "bpf", "init_module", "reboot"}.isdisjoint(allowed))
        dockerfile = (root / "Dockerfile").read_text()
        self.assertIn("chromium-sandbox", dockerfile)
        self.assertIn("USER 10001:10001", dockerfile)

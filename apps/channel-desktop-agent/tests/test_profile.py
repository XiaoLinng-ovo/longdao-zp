import base64
import io
from pathlib import Path
import tarfile
import tempfile
import unittest
from unittest.mock import patch
from uuid import uuid4

from desktop_agent.profile import export_profile, restore_profile
from desktop_agent.protocol import AgentError
from desktop_agent.linux_backend import browser_arguments
from desktop_agent.session import DesktopSession


class ProfileTests(unittest.TestCase):
    def test_roundtrip_includes_cookies_and_storage_not_cache_locks_or_downloads(self):
        with tempfile.TemporaryDirectory() as first, tempfile.TemporaryDirectory() as second:
            root, target = Path(first), Path(second)
            for name in ["Local State", "Default/Network/Cookies", "Default/Local Storage/leveldb/0001.ldb",
                         "Default/IndexedDB/db/value", "Default/Cache/item", "SingletonLock", "downloads/resume.pdf"]:
                path = root / name
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_bytes(b"synthetic-secret")
            archive = export_profile(root)
            restore_profile(target, archive)
            self.assertEqual((target / "Default/Network/Cookies").read_bytes(), b"synthetic-secret")
            self.assertTrue((target / "Default/Local Storage/leveldb/0001.ldb").exists())
            for name in ["Default/Cache/item", "SingletonLock", "downloads/resume.pdf"]:
                self.assertFalse((target / name).exists())

    def archive(self, name, kind=tarfile.REGTYPE):
        output = io.BytesIO()
        with tarfile.open(fileobj=output, mode="w:gz") as archive:
            member = tarfile.TarInfo(name)
            member.type = kind
            member.size = 1 if kind == tarfile.REGTYPE else 0
            member.linkname = "../../escape" if kind == tarfile.SYMTYPE else ""
            archive.addfile(member, io.BytesIO(b"x") if member.size else None)
        return base64.b64encode(output.getvalue()).decode()

    def test_restore_rejects_paths_links_unrecognized_files_and_corruption(self):
        for archive in [self.archive("../../escape"), self.archive("/tmp/escape"),
                        self.archive("Default/Network/../../escape"), self.archive("Default/Network/link", tarfile.SYMTYPE),
                        self.archive("Default/Cache/file"), "!bad!", "eA=="]:
            with self.subTest(archive=archive[:20]), tempfile.TemporaryDirectory() as directory:
                with self.assertRaises(AgentError):
                    restore_profile(Path(directory), archive)

    def test_limits_apply_before_writing_large_profile(self):
        with tempfile.TemporaryDirectory() as first, tempfile.TemporaryDirectory() as second:
            (Path(first) / "Local State").write_bytes(b"secret")
            archive = export_profile(Path(first))
            with patch("desktop_agent.profile.MAX_EXPANDED", 3):
                with self.assertRaises(AgentError):
                    restore_profile(Path(second), archive)
                with self.assertRaises(AgentError):
                    export_profile(Path(first))

    def test_login_uses_fixed_public_page_and_no_browser_control_protocol(self):
        args = browser_arguments(Path("/tmp/owned"), login=True)
        self.assertIn("--app=https://www.zhipin.com/web/user/?ka=header-login", args)
        self.assertFalse(any("debugging" in arg or "no-sandbox" in arg or "AutomationControlled" in arg for arg in args))

    def test_forced_shutdown_never_exports_a_profile_even_if_all_processes_are_gone(self):
        assigned = {name: str(uuid4()) for name in ("organizationId", "ownerUserId", "connectionId", "sessionId")}
        assigned.update(provider="boss", generation=1)
        class ForcedDesktop:
            profile_ready = False
            def close(self):
                return True
        session = DesktopSession(assigned, ForcedDesktop())
        with patch("desktop_agent.profile.export_profile") as export:
            with self.assertRaisesRegex(AgentError, "DESKTOP_PROFILE_SHUTDOWN_UNCLEAN"):
                session.handle({"id": 1, "method": "stop", "binding": assigned, "capture": True})
            export.assert_not_called()
        self.assertEqual(session.state, "closed")

from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest

from boss_service.browser.account_store import AccountStore
from boss_service.protocol import AgentError


class AccountStoreTests(unittest.TestCase):
    def setUp(self):
        self.root = self.enterContext(TemporaryDirectory())
        self.store = AccountStore(self.root)

    def test_metadata_lifecycle(self):
        self.store.ensure("alice", label="招聘账号 A")
        self.store.ensure("bob", label="招聘账号 B")
        self.store.mark_used("alice")
        self.store.mark_result("alice", ok=False, error="BOSS_PAGE_BLANK")
        failed = self.store.get("alice")
        self.assertIsNotNone(failed.last_used_at)
        self.assertIsNone(failed.last_ok_at)
        self.assertEqual(failed.fail_count, 1)
        self.assertEqual(failed.last_error, "BOSS_PAGE_BLANK")
        self.assertIsNone(self.store.get("bob").last_used_at)
        self.store.mark_result("alice", ok=True)
        reopened = AccountStore(self.root)
        ready = reopened.get("alice")
        self.assertEqual(ready.fail_count, 0)
        self.assertEqual(ready.label, "招聘账号 A")
        self.assertNotIn("cookie", ready.public())
        self.assertNotIn("is_logged_in", ready.public())
        self.assertIsNotNone(ready.last_ok_at)
        reopened.mark_result("alice", ok=False, error="unexpected raw browser error: cookie=secret")
        self.assertEqual(reopened.get("alice").last_error, "BOSS_ACCOUNT_OPERATION_FAILED")
        self.assertEqual(reopened.get("alice").last_ok_at, ready.last_ok_at)

    def test_disabled_account_cannot_be_acquired(self):
        with self.assertRaisesRegex(AgentError, "BOSS_ACCOUNT_NOT_FOUND"):
            self.store.set_status("alice", "disabled")
        self.store.ensure("alice")
        self.store.set_status("alice", "disabled")
        self.store.ensure("alice", label="new label")
        with self.assertRaisesRegex(AgentError, "BOSS_ACCOUNT_DISABLED"):
            self.store.require_enabled("alice")
        self.store.set_status("alice", "enabled")
        self.assertEqual(self.store.require_enabled("alice").label, "new label")

    def test_parallel_failures_do_not_lose_updates(self):
        self.store.ensure("alice")
        with ThreadPoolExecutor(max_workers=4) as workers:
            list(workers.map(lambda _: self.store.mark_result("alice", ok=False), range(20)))
        self.assertEqual(self.store.get("alice").fail_count, 20)

    def test_existing_profiles_are_indexed_without_becoming_verified(self):
        (Path(self.root) / 'accounts' / 'alice' / 'browser-profile').mkdir(parents=True)
        (Path(self.root) / 'accounts' / 'NotAnAlias' / 'browser-profile').mkdir(parents=True)
        self.assertEqual([record.key for record in self.store.list()], ['alice'])
        self.assertIsNone(self.store.get('alice').last_ok_at)

import io
import json
from pathlib import Path
import subprocess
import unittest
from unittest.mock import Mock, patch
from uuid import uuid4

from desktop_agent.linux_backend import LinuxDesktop, OFFLINE_PAGE, browser_arguments
from desktop_agent.main import decode_message, serve
from desktop_agent.protocol import AgentError, MAX_MESSAGE, action, binding
from desktop_agent.session import DesktopSession


def scope():
    return {"organizationId": str(uuid4()), "ownerUserId": str(uuid4()), "connectionId": str(uuid4()),
            "sessionId": str(uuid4()), "provider": "boss", "generation": 1}


class FakeDesktop:
    def __init__(self):
        self.calls = []
        self.closed = False
        self.confirmed = True
        self.fail_action = False
        self.image = (b"\xff\xd8test\xff\xd9", 1280, 800)

    def capture(self):
        return self.image

    def is_alive(self):
        return not self.closed

    def act(self, value, permitted):
        if not permitted():
            raise RuntimeError("expired")
        self.calls.append(value)
        if self.fail_action:
            raise RuntimeError("secret-input-cookie-must-not-leak")

    def close(self):
        self.closed = self.confirmed
        return self.confirmed


class DesktopTests(unittest.TestCase):
    def setUp(self):
        self.scope = scope()
        self.backend = FakeDesktop()
        self.now = 10
        self.session = DesktopSession(self.scope, self.backend, lambda: self.now)

    def request(self, method, **extra):
        return {"id": 1, "method": method, "binding": self.scope.copy(), **extra}

    def act_request(self, frame=None, value=None):
        frame = frame or self.session.handle(self.request("view"))
        return self.request("act", sequence=frame["sequence"], frameId=frame["frameId"],
                            action=value or {"kind": "click", "x": 20, "y": 30})

    def assert_code(self, code, callback):
        with self.assertRaises(AgentError) as caught:
            callback()
        self.assertEqual(caught.exception.code, code)

    def test_binding_is_copied_not_mutated_by_caller(self):
        self.scope["generation"] = 2
        self.assertEqual(self.session.binding["generation"], 1)

    def test_each_identity_dimension_rejects_cross_scope_access(self):
        for key in self.scope:
            with self.subTest(key=key):
                request = self.request("view")
                request["binding"][key] = 2 if key == "generation" else "liepin" if key == "provider" else str(uuid4())
                with self.assertRaises(AgentError):
                    self.session.handle(request)
        self.assertEqual(self.backend.calls, [])

    def test_binding_requires_canonical_uuids_and_real_positive_integer(self):
        for key, value in [("sessionId", "bad"), ("generation", True), ("generation", 0),
                           ("generation", 2**53), ("ownerUserId", 1), ("provider", "51job")]:
            with self.subTest(key=key, value=value):
                with self.assertRaises(AgentError):
                    binding({**self.scope, key: value})
        with self.assertRaises(AgentError):
            binding({**self.scope, "arbitraryPath": "secret"})

    def test_status_never_claims_login_or_platform_acceptance(self):
        result = self.session.handle(self.request("status"))
        self.assertFalse(result["authenticated"])
        self.assertEqual(result["platformAcceptance"], "not_run")

    def test_frame_is_bounded_and_consumed_once_before_input(self):
        request = self.act_request()
        self.session.handle(request)
        self.assert_code("DESKTOP_FRAME_STALE", lambda: self.session.handle(request))
        self.assertEqual(len(self.backend.calls), 1)

    def test_new_frame_invalidates_old_frame(self):
        request = self.act_request()
        self.session.handle(self.request("view"))
        self.assert_code("DESKTOP_FRAME_STALE", lambda: self.session.handle(request))

    def test_frame_expires_at_five_seconds(self):
        request = self.act_request()
        self.now += 5
        self.assert_code("DESKTOP_FRAME_STALE", lambda: self.session.handle(request))

    def test_sms_ignores_frame_age_but_preserves_scope_and_replay_protection(self):
        from types import SimpleNamespace
        calls = []
        self.session.sms_login = SimpleNamespace(execute=lambda command: calls.append(command) or {"state": "awaiting_code"})
        request = self.act_request(value={"kind": "sms_request", "phone": "13800000000", "acceptPolicy": True})
        self.now += 10
        self.assertIn("smsFeedback", self.session.handle(request))
        self.assertEqual(len(calls), 1)
        self.assert_code("DESKTOP_FRAME_STALE", lambda: self.session.handle(request))
        self.assertEqual(len(calls), 1)

    def test_live_pointer_moves_before_release_and_rejects_unowned_continuation(self):
        self.assert_code("DESKTOP_POINTER_STATE_INVALID", lambda: self.session.handle(
            self.act_request(value={"kind": "pointer", "phase": "move", "x": 20, "y": 30})))
        for phase in ("down", "move", "up"):
            self.session.handle(self.act_request(value={"kind": "pointer", "phase": phase, "x": 20, "y": 30}))
            self.assertEqual(self.backend.calls[-1]["phase"], phase)
        self.assertIsNone(self.session.pointer_deadline)

    def test_live_pointer_is_released_on_idle_and_invalidates_frame(self):
        self.session.handle(self.act_request(value={"kind": "pointer", "phase": "down", "x": 20, "y": 30}))
        request = self.act_request(value={"kind": "pointer", "phase": "move", "x": 30, "y": 30})
        self.now += 5
        self.session.expire()
        self.assertEqual(self.backend.calls[-1]["phase"], "cancel")
        self.assertIsNone(self.session.pointer_deadline)
        self.assert_code("DESKTOP_FRAME_STALE", lambda: self.session.handle(request))

    def test_live_pointer_has_absolute_limit_and_releases_on_close(self):
        self.session.handle(self.act_request(value={"kind": "pointer", "phase": "down", "x": 20, "y": 30}))
        for _ in range(7):
            self.now += 4
            self.session.handle(self.act_request(value={"kind": "pointer", "phase": "move", "x": 20, "y": 30}))
        self.now += 2
        self.session.expire()
        self.assertEqual(self.backend.calls[-1]["phase"], "cancel")
        self.session.handle(self.act_request(value={"kind": "pointer", "phase": "down", "x": 20, "y": 30}))
        self.session.close()
        self.assertEqual(self.backend.calls[-1]["phase"], "cancel")
        self.assertTrue(self.backend.closed)

    def test_live_pointer_does_not_allow_text_or_second_down_while_held(self):
        self.session.handle(self.act_request(value={"kind": "pointer", "phase": "down", "x": 20, "y": 30}))
        for value in ({"kind": "text", "text": "test"}, {"kind": "pointer", "phase": "down", "x": 20, "y": 30}):
            self.assert_code("DESKTOP_POINTER_STATE_INVALID", lambda: self.session.handle(self.act_request(value=value)))
        self.session.handle(self.act_request(value={"kind": "pointer", "phase": "cancel", "x": 0, "y": 0}))
        self.assertIsNone(self.session.pointer_deadline)

    def test_wrong_frame_or_sequence_does_not_inject(self):
        for extra in [{"frameId": str(uuid4())}, {"sequence": 20}]:
            request = {**self.act_request(), **extra}
            self.assert_code("DESKTOP_FRAME_STALE", lambda: self.session.handle(request))
        self.assertEqual(self.backend.calls, [])

    def test_uncertain_input_cannot_be_replayed_and_does_not_leak(self):
        request = self.act_request()
        self.backend.fail_action = True
        self.assert_code("DESKTOP_ACTION_UNCERTAIN", lambda: self.session.handle(request))
        self.assert_code("DESKTOP_FRAME_STALE", lambda: self.session.handle(request))
        self.assertEqual(len(self.backend.calls), 1)

    def test_frame_failure_revokes_previous_frame(self):
        request = self.act_request()
        self.backend.image = (b"invalid", 1280, 800)
        self.assert_code("DESKTOP_FRAME_INVALID", lambda: self.session.handle(self.request("view")))
        self.assert_code("DESKTOP_FRAME_STALE", lambda: self.session.handle(request))

    def test_frame_rejects_bad_dimensions_type_size_and_jpeg(self):
        for image in [(b"\xff\xd8hi\xff\xd9", 100, 100), ("not-bytes", 1280, 800),
                      (b"\xff\xd8" + b"x" * 1048576 + b"\xff\xd9", 1280, 800), (b"xxxx", 1280, 800)]:
            self.backend.image = image
            self.assert_code("DESKTOP_FRAME_INVALID", lambda: self.session.handle(self.request("view")))

    def test_deadline_closes_even_without_actions(self):
        self.now += 600
        self.assertTrue(self.session.expire())
        self.assertTrue(self.backend.closed)
        self.assert_code("DESKTOP_SESSION_INACTIVE", lambda: self.session.handle(self.request("view")))

    def test_browser_exit_never_keeps_status_active(self):
        self.backend.closed = True
        self.assertEqual(self.session.handle(self.request("status"))["state"], "closed")
        self.assertIsNone(self.session.frame)

    def test_liveness_failure_revokes_input_and_attempts_cleanup(self):
        self.backend.is_alive = Mock(side_effect=RuntimeError("secret-runtime-error"))
        self.assertTrue(self.session.expire())
        self.assertTrue(self.backend.closed)

    def test_expiry_during_capture_returns_no_frame(self):
        original = self.backend.capture
        def capture():
            self.now += 601
            return original()
        self.backend.capture = capture
        self.assert_code("DESKTOP_SESSION_INACTIVE", lambda: self.session.handle(self.request("view")))
        self.assertIsNone(self.session.frame)

    def test_unconfirmed_shutdown_retains_recovery_and_rejects_input(self):
        self.backend.confirmed = False
        self.assertEqual(self.session.handle(self.request("stop"))["state"], "recovery_required")
        self.assert_code("DESKTOP_SESSION_INACTIVE", lambda: self.session.handle(self.request("view")))
        self.backend.confirmed = True
        self.assertTrue(self.session.handle(self.request("stop"))["terminationConfirmed"])

    def test_independent_sessions_never_accept_each_others_frames(self):
        other = DesktopSession(scope(), FakeDesktop())
        frame = other.handle({"id": 1, "method": "view", "binding": other.binding})
        request = self.act_request()
        request["frameId"] = frame["frameId"]
        self.assert_code("DESKTOP_FRAME_STALE", lambda: self.session.handle(request))
        self.assertEqual(other.backend.calls, [])

    def test_unknown_commands_and_extra_fields_fail_closed(self):
        for request in [self.request("shell"), self.request("view", url="file:///secret"),
                        self.request("view", command="secret"), {**self.request("view"), "id": True}]:
            with self.assertRaises(AgentError):
                self.session.handle(request)


class ProtocolTests(unittest.TestCase):
    def test_parser_rejects_duplicate_fields_nan_recursion_and_invalid_framing(self):
        lines = [b'{"id":1,"id":2}\n', b'{"x":NaN}\n', b'{"x":Infinity}\n', b'[]\n',
                 b'{}', b'\xff\n', b'x' * (MAX_MESSAGE + 1), (b'[' * 2000 + b']' * 2000 + b'\n')]
        for line in lines:
            with self.subTest(length=len(line)):
                with self.assertRaises(AgentError):
                    decode_message(line)

    def test_gestures_and_text_are_strictly_bounded(self):
        values = [{"kind": "click", "x": True, "y": 0}, {"kind": "click", "x": 1280, "y": 0},
                  {"kind": "click", "x": 10**1000, "y": 0},
                  {"kind": "click", "x": float("nan"), "y": 0}, {"kind": "click", "x": -1, "y": 0},
                  {"kind": "drag", "points": []}, {"kind": "drag", "points": [{"x": 1, "y": 1}] * 81},
                  {"kind": "key", "key": "Control+L"}, {"kind": "refresh", "url": "https://invalid.test"}, {"kind": "evaluate"},
                  {"kind": "text", "text": ""}, {"kind": "text", "text": "x" * 257},
                  {"kind": "text", "text": "line\nline"}, {"kind": "text", "text": "\u4e2d\u6587"},
                  {"kind": "text", "text": "secret", "command": "x"}]
        for value in values:
            with self.subTest(kind=value["kind"]):
                with self.assertRaises(AgentError):
                    action(value)
        self.assertEqual(action({"kind": "click", "x": 1279.5, "y": 799.5})["x"], 1279)
        self.assertEqual(action({"kind": "text", "text": "test 123"})["text"], "test 123")
        self.assertEqual(action({"kind": "refresh"}), {"kind": "refresh"})

    def run_wire(self, requests, backend=None, create=None):
        source = io.BytesIO(b"".join(json.dumps(value).encode() + b"\n" for value in requests))
        destination = io.StringIO()
        backend = backend or FakeDesktop()
        code = serve(source, destination, create or (lambda: backend))
        return code, [json.loads(line) for line in destination.getvalue().splitlines()], backend

    def test_wire_init_status_stop_close_the_owner(self):
        assigned = scope()
        requests = [{"id": index, "method": method, "binding": assigned}
                    for index, method in enumerate(("init", "status", "stop"), 1)]
        code, replies, backend = self.run_wire(requests)
        self.assertEqual(code, 0)
        self.assertFalse(replies[0]["value"]["platformActionsEnabled"])
        self.assertTrue(backend.closed)
        self.assertTrue(replies[-1]["terminationConfirmed"])

    def test_eof_closes_browser_and_no_input_before_init(self):
        assigned = scope()
        code, replies, backend = self.run_wire([
            {"id": 1, "method": "view", "binding": assigned},
            {"id": 2, "method": "init", "binding": assigned}])
        self.assertEqual(replies[0]["code"], "DESKTOP_INITIALIZATION_REQUIRED")
        self.assertEqual(code, 0)
        self.assertTrue(backend.closed)

    def test_init_with_invalid_binding_never_starts_browser(self):
        create = Mock()
        code, replies, _ = self.run_wire([{"id": 1, "method": "init", "binding": {}}], create=create)
        create.assert_not_called()
        self.assertFalse(replies[0]["ok"])

    def test_wire_does_not_leak_backend_exceptions(self):
        def fail():
            raise RuntimeError("secret-token-path-input")
        code, replies, _ = self.run_wire([{"id": 1, "method": "init", "binding": scope()}], create=fail)
        self.assertEqual(code, 1)
        self.assertNotIn("secret", json.dumps(replies))
        self.assertEqual(replies[0]["code"], "DESKTOP_OPERATION_FAILED")

    def test_malformed_message_after_init_closes_browser(self):
        backend = FakeDesktop()
        source = io.BytesIO(json.dumps({"id": 1, "method": "init", "binding": scope()}).encode() + b'\n{}')
        destination = io.StringIO()
        self.assertEqual(serve(source, destination, lambda: backend), 1)
        self.assertTrue(backend.closed)

    def test_eof_with_uncertain_shutdown_returns_failure(self):
        backend = FakeDesktop()
        backend.confirmed = False
        code, replies, _ = self.run_wire([{"id": 1, "method": "init", "binding": scope()}], backend)
        self.assertEqual(code, 1)
        self.assertEqual(replies[-1]["state"], "recovery_required")

    def test_idle_protocol_loop_expires_without_another_message(self):
        # The source blocks after initialization; the main loop must still expire.
        import threading
        backend = FakeDesktop()
        first = json.dumps({"id": 1, "method": "init", "binding": scope()}).encode() + b"\n"
        release = threading.Event()
        class Source:
            delivered = False
            def read(self, _):
                if not self.delivered:
                    self.delivered = True
                    return first
                release.wait(2)
                return b""
        original_expire = DesktopSession.expire
        def expire(session):
            session.expires = session.clock()
            return original_expire(session)
        try:
            with patch.object(DesktopSession, "expire", expire):
                result = serve(Source(), io.StringIO(), lambda: backend)
            self.assertEqual(result, 0)
            self.assertTrue(backend.closed)
        finally:
            release.set()

    def test_unexpected_prepare_error_is_safe_and_does_not_close_the_viewable_session(self):
        assigned = scope()
        backend = FakeDesktop()
        backend.browser = type("Browser", (), {"pid": 1})()
        backend.playwright = Mock()
        backend.paste_text = Mock()
        session = DesktopSession(assigned, backend)
        publication = Mock()
        publication.prepare.side_effect = RuntimeError("private platform details")
        stderr = io.StringIO()
        with patch("sys.stderr", stderr), patch("desktop_agent.playwright_form.BossPlaywrightForm"), patch(
            "desktop_agent.publication.BossPublication", return_value=publication
        ):
            request = {"id": 1, "method": "publication", "binding": assigned.copy(),
                       "command": {"kind": "prepare", "content": {}}}
            with self.assertRaises(AgentError) as caught: session.handle(request)
        self.assertEqual(caught.exception.code, "PUBLICATION_PREPARE_FAILED")
        diagnostic = json.loads(stderr.getvalue())
        self.assertEqual(diagnostic["errorType"], "RuntimeError")
        self.assertTrue(diagnostic["locations"])
        self.assertNotIn("private platform details", stderr.getvalue())
        self.assertEqual(session.state, "active")
        self.assertFalse(backend.closed)
        publication.prepare.assert_called_once_with({})
        publication.invalidate.assert_called_once_with()
        self.assertIn("frame", session.handle({"id": 2, "method": "view", "binding": assigned}))

    def test_prepare_initialization_failure_keeps_desktop_viewable(self):
        assigned = scope()
        backend = FakeDesktop()
        backend.browser = type("Browser", (), {"pid": 1})()
        backend.playwright = Mock()
        backend.paste_text = Mock()
        session = DesktopSession(assigned, backend)
        request = {"id": 1, "method": "publication", "binding": assigned,
                   "command": {"kind": "prepare", "content": {}}}
        with patch("desktop_agent.playwright_form.BossPlaywrightForm",
                   side_effect=RuntimeError("private platform details")):
            with self.assertRaises(AgentError) as caught:
                session.handle(request)
        self.assertEqual(caught.exception.code, "PUBLICATION_PREPARE_FAILED")
        self.assertIsNone(session.publication)
        self.assertEqual(session.state, "active")
        self.assertFalse(backend.closed)
        self.assertEqual(backend.calls, [])
        self.assertIn("frame", session.handle({"id": 2, "method": "view", "binding": assigned}))


class LauncherTests(unittest.TestCase):
    def test_launch_uses_fixed_offline_url_and_no_debug_or_stealth_flags(self):
        args = browser_arguments(Path("/tmp/private-profile"))
        self.assertEqual(args[0], "/usr/bin/chromium")
        self.assertIn("--app=" + OFFLINE_PAGE.as_uri(), args)
        for forbidden in ("--no-sandbox", "--remote-debugging", "--disable-blink", "--proxy-server"):
            self.assertFalse(any(value.startswith(forbidden) for value in args))
        self.assertTrue(OFFLINE_PAGE.is_file())

    def backend_for_close(self):
        desktop = object.__new__(LinuxDesktop)
        desktop.closed = False
        desktop.display = Mock()
        process = Mock(pid=123)
        desktop._groups = [process]
        return desktop, process

    def test_unconfirmed_process_group_is_not_reported_stopped(self):
        desktop, process = self.backend_for_close()
        with patch("desktop_agent.linux_backend.os.killpg", create=True) as kill:
            self.assertFalse(desktop.close())
        self.assertFalse(desktop.closed)
        desktop.display.close.assert_not_called()
        self.assertGreaterEqual(len(kill.call_args_list), 2)
        self.assertTrue(all(c.args[0] == 123 for c in kill.call_args_list))
        self.assertTrue(all(c.args[1] == 0 for c in kill.call_args_list[1:]))

    def test_children_reaped_shortly_after_parent_exit_are_confirmed_only_after_recheck(self):
        desktop, _ = self.backend_for_close()
        with patch("desktop_agent.linux_backend.os.killpg", side_effect=[None, None, ProcessLookupError()], create=True), \
             patch("desktop_agent.linux_backend.time.sleep") as sleep:
            self.assertTrue(desktop.close())
        sleep.assert_called_once_with(0.05)

    def test_confirmed_exit_closes_display_once(self):
        desktop, _ = self.backend_for_close()
        with patch("desktop_agent.linux_backend.os.killpg", side_effect=[None, ProcessLookupError()], create=True):
            self.assertTrue(desktop.close())
            self.assertTrue(desktop.close())
        desktop.display.close.assert_called_once()

    def test_timeout_does_not_delete_or_release_runtime(self):
        desktop, process = self.backend_for_close()
        process.wait.side_effect = subprocess.TimeoutExpired("private", 5)
        with patch("desktop_agent.linux_backend.os.killpg", create=True):
            self.assertFalse(desktop.close())
        self.assertFalse(desktop.closed)

    def test_already_gone_group_is_reaped_before_confirmation(self):
        desktop, process = self.backend_for_close()
        with patch("desktop_agent.linux_backend.os.killpg", side_effect=ProcessLookupError(), create=True):
            self.assertTrue(desktop.close())
        process.wait.assert_called_once_with(timeout=1)


if __name__ == "__main__":
    unittest.main()

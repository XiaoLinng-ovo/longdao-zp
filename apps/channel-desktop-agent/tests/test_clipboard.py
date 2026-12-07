import unittest
from types import SimpleNamespace
from unittest.mock import Mock, patch

from desktop_agent.linux_backend import LinuxDesktop
from desktop_agent.protocol import AgentError


class ClipboardTests(unittest.TestCase):
    def backend(self):
        value = object.__new__(LinuxDesktop)
        value._alive = Mock()
        value._browser_focused = Mock(return_value=True)
        value.display = SimpleNamespace(keysym_to_keycode=lambda key: key,
            xtest_fake_input=Mock(), sync=Mock())
        return value

    def process(self):
        process = Mock()
        process.poll.return_value = None
        return process

    def test_clipboard_owner_survives_asynchronous_renderer_paste(self):
        backend, process = self.backend(), self.process()
        with patch('desktop_agent.linux_backend.subprocess.Popen', return_value=process), \
                patch('desktop_agent.linux_backend.time.sleep') as sleep:
            backend.paste_text('JAVA工程师', lambda: True)
        self.assertGreaterEqual(sum(call.args[0] for call in sleep.call_args_list), 3)
        process.stdin.write.assert_called_once_with('JAVA工程师'.encode('utf-8'))
        process.terminate.assert_called_once()
        process.wait.assert_called_once()

    def test_loss_of_focus_during_clipboard_wait_cancels_and_releases_owner(self):
        backend, process = self.backend(), self.process()
        backend._browser_focused.side_effect = [True, True, True, False]
        with patch('desktop_agent.linux_backend.subprocess.Popen', return_value=process), \
                patch('desktop_agent.linux_backend.time.sleep'):
            with self.assertRaises(AgentError):
                backend.paste_text('测试', lambda: True)
        process.terminate.assert_called_once()
        process.wait.assert_called_once()

    def test_expired_session_never_acquires_clipboard(self):
        with patch('desktop_agent.linux_backend.subprocess.Popen') as start:
            with self.assertRaises(AgentError):
                self.backend().paste_text('测试', lambda: False)
        start.assert_not_called()

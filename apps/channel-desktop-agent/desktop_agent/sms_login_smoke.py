"""Offline real-Chromium SMS control probe. No messages or platform accounts."""
import json
import time
from pathlib import Path
from unittest.mock import patch

from .linux_backend import LinuxDesktop, browser_arguments
from .sms_login import BossSmsLogin


def main():
    fixture = (Path(__file__).resolve().parents[1] / "fixtures/sms-login-probe.html").as_uri()
    def arguments(profile, login=False, proxy=None):
        return browser_arguments(profile, login, proxy)[:-1] + ["--app=" + fixture]
    class FixtureLogin(BossSmsLogin):
        def document(self):
            doc = self.document_node()
            if doc.queryDocument().getAttributeValue("URI") != fixture:
                raise RuntimeError("Offline fixture origin mismatch")
            return doc
    with patch("desktop_agent.linux_backend.browser_arguments", arguments):
        backend = LinuxDesktop()
    try:
        time.sleep(2)
        ui = FixtureLogin(backend.browser.pid, paste_text=backend.paste_text)
        started = time.monotonic()
        sent = ui.execute({"kind": "sms_request", "phone": "13800000000", "acceptPolicy": True})
        if sent["state"] != "awaiting_code":
            raise RuntimeError("Offline send failed: " + sent["reason"])
        submitted = ui.execute({"kind": "sms_login", "code": "123456"})
        if submitted["state"] != "login_clicked":
            raise RuntimeError("Offline login failed: " + submitted["reason"])
        if not any(n.name == "offline login clicked" for n in ui.nodes()):
            raise RuntimeError("Offline click not observed")
        print(json.dumps({"offlineSmsLoginPassed": True, "seconds": round(time.monotonic()-started, 2), "realSmsSent": False}), flush=True)
    finally:
        if not backend.close():
            raise RuntimeError("Desktop termination unconfirmed")


if __name__ == "__main__":
    main()

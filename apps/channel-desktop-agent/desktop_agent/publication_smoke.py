"""Offline-only real Chromium accessibility probe. Never reads platform accounts."""
import json
import time
import sys
from pathlib import Path

from .accessibility import BossAccessibility
from .boss_form import BossFormAccessibility
from .linux_backend import LinuxDesktop
from .publication import BossPublication, PublicationPause


class FixtureAccessibility(BossAccessibility):
    def document(self):
        doc = self.document_node()
        if doc.queryDocument().getAttributeValue("URI") != (Path(__file__).resolve().parents[1] / "fixtures/publication-probe.html").as_uri():
            raise PublicationPause("Offline probe origin mismatch")
        return doc


class ObservedFixtureAccessibility(BossFormAccessibility):
    def document(self):
        doc = self.document_node()
        if doc.queryDocument().getAttributeValue("URI") != (Path(__file__).resolve().parents[1] / "fixtures/boss-form-probe.html").as_uri():
            raise PublicationPause("Offline observed form origin mismatch")
        return doc


def main():
    # Use a fixed repo fixture in an ephemeral desktop, not a caller-supplied URL/profile.
    from unittest.mock import patch
    from .linux_backend import browser_arguments
    observed = sys.argv[1:] == ["--observed-form"]
    fixture = Path(__file__).resolve().parents[1] / ("fixtures/boss-form-probe.html" if observed else "fixtures/publication-probe.html")
    def arguments(profile, login=False, proxy=None):
        args = browser_arguments(profile, login, proxy)
        return args[:-1] + ["--app=" + fixture.as_uri()]
    with patch("desktop_agent.linux_backend.browser_arguments", arguments):
        backend = LinuxDesktop()
    try:
        time.sleep(2)
        adapter = ObservedFixtureAccessibility if observed else FixtureAccessibility
        ui = adapter(backend.browser.pid, paste_text=backend.paste_text)
        agent = BossPublication(ui, {"sessionId": "offline-only", "generation": 1})
        content = {"title": "招聘专员", "description": "负责招聘\n沟通协作", "location": "", "salaryMin": 8000,
                   "salaryMax": 12000, "salaryMonths": 13, "education": "bachelor", "experience": "1_3",
                   "employmentType": "full_time", "recruitmentType": "social_full_time", "phoneExchangeAssistant": "requested"}
        started = time.monotonic()
        prepared = agent.prepare(content)
        print(json.dumps({"prepareSeconds": round(time.monotonic() - started, 2)}), flush=True)
        print(json.dumps({"phase": "prepare", "result": prepared}, ensure_ascii=True), flush=True)
        if prepared.get("state") != "awaiting_confirmation":
            # Fixture structure only; no private data in this offline tree.
            raise RuntimeError("Offline preparation failed")
        if Path("/artifacts").is_dir():
            Path("/artifacts/offline-publication.jpg").write_bytes(backend.capture()[0])
        result = agent.submit(prepared["digest"])
        if result["state"] != "submitted":
            raise RuntimeError("Offline submit failed")
        print(json.dumps({"offlineAccessibilityPassed": True, "platformAcceptance": "not_run", "state": result["state"]}), flush=True)
    finally:
        if not backend.close():
            raise RuntimeError("Desktop termination unconfirmed")


if __name__ == "__main__":
    main()

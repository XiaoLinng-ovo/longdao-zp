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
        deadline = time.monotonic() + 5
        while True:
            doc.clear_cache()
            uri = doc.queryDocument().getAttributeValue("URI")
            if uri.split("#", 1)[0] == (Path(__file__).resolve().parents[1] / "fixtures/boss-form-probe.html").as_uri():
                break
            if uri != "about:blank" or time.monotonic() >= deadline:
                raise PublicationPause("Offline observed form origin mismatch: " + uri)
            time.sleep(.2)
        return doc


def main():
    # Use a fixed repo fixture in an ephemeral desktop, not a caller-supplied URL/profile.
    from unittest.mock import patch
    from .linux_backend import browser_arguments
    args = sys.argv[1:]
    observed = bool(args and args[0] == "--observed-form")
    scenario = args[1] if len(args) == 2 and observed else "normal"
    if args not in ([], ["--observed-form"]) and (not observed or len(args) != 2 or scenario not in
            ("offscreen", "noop", "validation", "disabled", "duplicate")):
        raise RuntimeError("Unsupported offline probe arguments")
    fixture = Path(__file__).resolve().parents[1] / ("fixtures/boss-form-probe.html" if observed else "fixtures/publication-probe.html")
    def arguments(profile, login=False, proxy=None):
        args = browser_arguments(profile, login, proxy)
        return args[:-1] + ["--app=" + fixture.as_uri() + ("#" + scenario if observed else "")]
    with patch("desktop_agent.linux_backend.browser_arguments", arguments):
        backend = LinuxDesktop()
    try:
        time.sleep(2)
        adapter = ObservedFixtureAccessibility if observed else FixtureAccessibility
        ui = adapter(backend.browser.pid, paste_text=backend.paste_text, pointer_click=backend.pointer_click)
        from .publication_diagnostics import PublicationDiagnostics
        ui.diagnostics = PublicationDiagnostics("offline-" + scenario, ui, backend.capture)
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
        before = ui.publication_evidence()
        result = agent.submit(prepared["digest"])
        handler_received = any(node.name == "OFFLINE_HANDLER_RECEIVED" for node in ui.nodes())
        expected = "needs_attention" if scenario in ("disabled", "duplicate") else "unknown" if scenario in ("noop", "validation") else "submitted"
        print(json.dumps({"scenario": scenario, "state": result["state"], "expected": expected,
                          "handlerReceived": handler_received, "before": before,
                          "after": ui.publication_evidence()}, ensure_ascii=True), flush=True)
        if result["state"] != expected or (observed and handler_received != (scenario not in ("disabled", "duplicate"))):
            raise RuntimeError("Offline submit failed")
        print(json.dumps({"offlineAccessibilityPassed": True, "platformAcceptance": "not_run", "state": result["state"]}), flush=True)
    finally:
        if not backend.close():
            raise RuntimeError("Desktop termination unconfirmed")


if __name__ == "__main__":
    main()

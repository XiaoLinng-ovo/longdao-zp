"""Offline-only real Chromium Playwright probe. Never reads platform accounts."""
import json
import time
import sys
from pathlib import Path

from .linux_backend import LinuxDesktop
from .publication import BossPublication, PublicationPause


def main():
    # Use a fixed repo fixture in an ephemeral desktop, not a caller-supplied URL/profile.
    from unittest.mock import patch
    from .linux_backend import browser_arguments
    args = sys.argv[1:]
    observed = bool(args and args[0] == "--observed-form")
    scenario = args[1] if len(args) == 2 and observed else "normal"
    if args not in ([], ["--observed-form"]) and (not observed or len(args) != 2 or scenario not in
            ("normal", "offscreen", "noop", "validation", "disabled", "duplicate")):
        raise RuntimeError("Unsupported offline probe arguments")
    fixture = Path(__file__).resolve().parents[1] / "fixtures/boss-form-probe.html"
    def arguments(profile, login=False, proxy=None):
        args = browser_arguments(profile, login, proxy)
        return args[:-1] + ["--app=" + fixture.as_uri() + ("#" + scenario if observed else "")]
    with patch("desktop_agent.linux_backend.browser_arguments", arguments):
        backend = LinuxDesktop()
    try:
        time.sleep(2)
        from .playwright_form import BossPlaywrightForm
        class OfflineForm(BossPlaywrightForm):
            def trusted_url(self, url):
                return url.split('#', 1)[0] == fixture.as_uri()
        ui = OfflineForm(backend.playwright.context)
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
        handler_received = backend.playwright.page.get_by_text("OFFLINE_HANDLER_RECEIVED", exact=True).count() == 1
        expected = "needs_attention" if scenario in ("disabled", "duplicate", "validation") else "unknown" if scenario == "noop" else "submitted"
        print(json.dumps({"scenario": scenario, "state": result["state"], "expected": expected,
                          "handlerReceived": handler_received, "before": before,
                          "after": ui.publication_evidence()}, ensure_ascii=True), flush=True)
        if result["state"] != expected or (observed and handler_received != (scenario not in ("disabled", "duplicate"))):
            raise RuntimeError("Offline submit failed")
        print(json.dumps({"offlinePlaywrightPassed": True, "platformAcceptance": "not_run", "state": result["state"]}), flush=True)
    finally:
        if not backend.close():
            raise RuntimeError("Desktop termination unconfirmed")


if __name__ == "__main__":
    main()

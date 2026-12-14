"""Private pipe transport and owned process lifecycle for Chromium."""
import os
from pathlib import Path
import subprocess
import signal
import re
import time

from .protocol import AgentError


class PlaywrightBrowser:
    def __init__(self, profile, arguments, env):
        from playwright.sync_api import sync_playwright
        self.driver = sync_playwright().start()
        self.context = None
        self.pid = None
        try:
            self.context = self.driver.chromium.launch_persistent_context(
                str(profile), executable_path=arguments[0], headless=False,
                chromium_sandbox=True, no_viewport=True, env=env,
                args=[a for a in arguments[1:-1] if not a.startswith('--user-data-dir=')], timeout=20000)
            marker = ('--user-data-dir=' + str(profile)).encode()
            matches = []
            for entry in Path('/proc').iterdir():
                if not entry.name.isdigit():
                    continue
                try:
                    raw = (entry / 'cmdline').read_bytes()
                    if re.search(rb'(?:^|[\x00 ])' + re.escape(marker) + rb'(?=[\x00 ]|$)', raw) and b'--type=' not in raw:
                        matches.append(int(entry.name))
                except OSError:
                    continue
            if len(matches) != 1 or os.getpgid(matches[0]) != matches[0]:
                raise AgentError('DESKTOP_BROWSER_PROCESS_INVALID')
            self.pid = matches[0]
            if not arguments[-1].startswith('--app='):
                raise AgentError('DESKTOP_BROWSER_START_FAILED')
            self.page = self.context.pages[0]
            self.page.set_default_timeout(5000)
            self.page.goto(arguments[-1][6:], wait_until='domcontentloaded', timeout=20000)
        except Exception:
            self.close_driver()
            raise

    def poll(self):
        if self.pid is None:
            return 1
        try:
            state = Path(f'/proc/{self.pid}/stat').read_text().rsplit(')', 1)[1].split()[0]
            return 0 if state == 'Z' else None
        except FileNotFoundError:
            return 0

    def wait(self, timeout):
        deadline = time.monotonic() + timeout
        while self.poll() is None:
            if time.monotonic() >= deadline:
                raise subprocess.TimeoutExpired('owned-chromium', timeout)
            time.sleep(.05)
        return self.poll()

    def close(self):
        try:
            if self.context is not None:
                self.context.close()
            return self.wait(10) == 0
        finally:
            self.stop_driver()

    def stop_driver(self):
        driver, self.driver = self.driver, None
        if driver is not None:
            driver.stop()

    def ensure_stopped(self):
        try:
            self.stop_driver()
        except Exception:
            pass
        if self.pid is None:
            return True
        for sig in (signal.SIGTERM, signal.SIGKILL):
            try:
                os.killpg(self.pid, sig)
            except ProcessLookupError:
                return True
            deadline = time.monotonic() + 2
            while time.monotonic() < deadline:
                try:
                    os.killpg(self.pid, 0)
                except ProcessLookupError:
                    return True
                time.sleep(.05)
        return False

    def close_driver(self):
        try:
            if self.context is not None:
                self.context.close()
        finally:
            self.ensure_stopped()

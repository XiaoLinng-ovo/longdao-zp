"""One isolated profile, one visible login window; never writes BOSS credentials."""
import os
from pathlib import Path
import subprocess
import sys


def chrome_executable():
    for name in ("ProgramFiles", "ProgramFiles(x86)", "LOCALAPPDATA"):
        root = os.environ.get(name)
        if not root:
            continue
        candidate = Path(root) / "Google" / "Chrome" / "Application" / "chrome.exe"
        if candidate.is_file():
            return candidate
    raise RuntimeError("本机未安装 Chrome")


def owned_chrome(profile, port):
    args = [str(chrome_executable()), f"--user-data-dir={profile}", "--no-first-run",
            "--no-default-browser-check", "--disable-background-mode", "--new-window",
            f"--remote-debugging-port={port}",
            "https://www.zhipin.com/web/user/?intent=1"]
    inherited = ("SystemRoot", "WINDIR", "PATH", "TEMP", "TMP", "LOCALAPPDATA", "APPDATA",
                 "USERPROFILE", "ProgramFiles", "ProgramFiles(x86)", "ProgramData")
    return subprocess.Popen(args, env={key: os.environ[key] for key in inherited if key in os.environ},
                            stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)


def main():
    command, port, profile = sys.argv[1:4]
    port = int(port)
    browser = None
    try:
        if (command != "browser" or not 20000 <= port <= 60999
                or not Path(profile).name.startswith(".boss-login-")
                or not os.path.isdir(profile)):
            raise ValueError("invalid browser arguments")
        browser = owned_chrome(profile, port)
        # Wait briefly for the debugging endpoint to come up so a returned
        # READY is actionable; Chrome itself is the same visible user window.
        import time, urllib.request
        endpoint_ready = False
        for _ in range(60):
            try:
                with urllib.request.urlopen(f"http://127.0.0.1:{port}/json/version", timeout=.5) as response:
                    if response.status == 200:
                        endpoint_ready = True
                        break
            except Exception:
                if browser.poll() is not None:
                    raise RuntimeError("Chrome 启动失败")
                time.sleep(.1)
        if not endpoint_ready:
            raise RuntimeError("Chrome 调试端点未就绪")
        print("BOSS_BROWSER_READY", flush=True)
        for line in sys.stdin:
            if line.strip() == "stop":
                break
    finally:
        if browser is not None:
            browser.terminate()
            try:
                browser.wait(timeout=4)
            except subprocess.TimeoutExpired:
                browser.kill()
                browser.wait()
        # Chromium holds crash-report files briefly after exit. This profile is
        # dedicated to the login and contains no still-open user state.
        for attempt in range(15):
            try:
                import shutil
                def _release(func, path, info):
                    try:
                        os.chmod(path, 0o700)
                        func(path)
                    except OSError:
                        pass
                shutil.rmtree(profile, onerror=_release)
                if not os.path.exists(profile):
                    break
            except FileNotFoundError:
                break
            except OSError:
                import time
                time.sleep(0.1)



if __name__ == "__main__":
    main()

import io
import os
from pathlib import Path
import signal
import subprocess
import tempfile
import time

from .protocol import AgentError, HEIGHT, WIDTH

OFFLINE_PAGE = Path(__file__).resolve().parents[1] / "fixtures" / "desktop-probe.html"


def blank_frame(image):
    from PIL import ImageStat
    # Ignore window decorations; an early black/white client area is not a usable frame.
    sample = image.crop((8, 40, image.width - 8, image.height - 8)).resize((64, 40)).convert("RGB")
    stats = ImageStat.Stat(sample)
    return max(stats.var) < 1 and (max(stats.mean) < 4 or min(stats.mean) > 251)


def browser_arguments(profile, login=False, proxy=None):
    return ["/usr/bin/chromium", "--user-data-dir=" + str(profile), "--no-first-run",
            "--no-default-browser-check", "--disable-background-mode", "--force-renderer-accessibility", "--start-maximized",
            "--window-size=1280,800", *( ["--proxy-server=" + proxy] if proxy else []),
            "--app=" + ("https://www.zhipin.com/web/user/?ka=header-login" if login else OFFLINE_PAGE.as_uri())]


class LinuxDesktop:
    """Offline P0 backend. Container must have no network and its own X server."""

    def __init__(self, login=False, profile_archive=None, proxy=None):
        if os.name != "posix" or os.getuid() == 0:
            raise AgentError("DESKTOP_NONROOT_LINUX_REQUIRED")
        display_name = os.environ.get("DISPLAY", "")
        if not display_name.startswith(":") or not display_name[1:].isdigit():
            raise AgentError("DESKTOP_PRIVATE_DISPLAY_REQUIRED")
        from Xlib import display
        from Xlib.ext import xtest  # Registers the XTEST display methods.
        self.display = display.Display(display_name)
        self.display_name = display_name
        screen = self.display.screen()
        if screen.width_in_pixels != WIDTH or screen.height_in_pixels != HEIGHT:
            self.display.close()
            raise AgentError("DESKTOP_RESOLUTION_INVALID")
        self.root = Path(tempfile.mkdtemp(prefix="smartrecruit-desktop-p0-"))
        self.browser = None
        self.playwright = None
        self.wm = None
        self.closed = False
        self.profile_ready = False
        self._groups = []
        self.profile = self.root / "profile"
        self.profile.mkdir(mode=0o700)
        self.downloads = self.root / "downloads"
        self.downloads.mkdir(mode=0o700)
        env = {key: os.environ[key] for key in ("PATH", "HOME", "DISPLAY", "XAUTHORITY", "LANG", "DBUS_SESSION_BUS_ADDRESS") if key in os.environ}
        try:
            from .accessibility import enable_accessibility
            enable_accessibility()
            if profile_archive is not None:
                from .profile import restore_profile
                restore_profile(self.profile, profile_archive)
            self.wm = self._start(["/usr/bin/openbox"], env)
            from .playwright_browser import PlaywrightBrowser
            self.playwright = PlaywrightBrowser(self.profile, browser_arguments(self.profile, login, proxy), env)
            self.browser = self.playwright
            time.sleep(1)
            if self.browser.poll() is not None:
                raise AgentError("DESKTOP_BROWSER_START_FAILED")
        except Exception:
            self.close()
            raise AgentError("DESKTOP_BROWSER_START_FAILED") from None

    def _start(self, args, env):
        process = subprocess.Popen(args, env=env, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                                   stderr=subprocess.DEVNULL, start_new_session=True)
        self._groups.append(process)
        return process

    def _alive(self):
        if not self.is_alive():
            raise AgentError("DESKTOP_BROWSER_CLOSED")

    def is_alive(self):
        return not self.closed and self.browser is not None and self.browser.poll() is None

    def capture(self):
        self._alive()
        from PIL import ImageGrab
        image = ImageGrab.grab(xdisplay=self.display_name)
        if image.size != (WIDTH, HEIGHT):
            raise AgentError("DESKTOP_RESOLUTION_INVALID")
        if blank_frame(image):
            raise AgentError("DESKTOP_FRAME_NOT_READY")
        output = io.BytesIO()
        image.convert("RGB").save(output, format="JPEG", quality=65)
        return output.getvalue(), *image.size

    def _browser_focused(self):
        # Reject typing into a window manager menu or any non-browser process.
        window = self.display.get_input_focus().focus
        atom = self.display.intern_atom("_NET_WM_PID")
        for _ in range(16):
            if not hasattr(window, "get_full_property"):
                return False
            prop = window.get_full_property(atom, 0)
            if prop is not None and len(prop.value) == 1:
                pid = int(prop.value[0])
                for _ in range(32):
                    if pid == self.browser.pid:
                        return True
                    if pid <= 1:
                        return False
                    try:
                        lines = Path(f"/proc/{pid}/status").read_text().splitlines()
                        pid = int(next(line.split()[1] for line in lines if line.startswith("PPid:")))
                    except (OSError, ValueError, StopIteration):
                        return False
                return False
            tree = window.query_tree()
            if tree.parent.id == window.id:
                return False
            window = tree.parent
        return False

    def pointer_click(self, x, y, validate):
        self._alive()
        from Xlib import X
        screen = self.display.screen()
        if not (0 <= x < screen.width_in_pixels and 0 <= y < screen.height_in_pixels):
            raise AgentError('DESKTOP_POINTER_OUT_OF_BOUNDS')
        if not self._browser_focused():
            raise AgentError('DESKTOP_BROWSER_NOT_FOCUSED')
        self.display.xtest_fake_input(X.MotionNotify, x=x, y=y)
        self.display.sync()
        time.sleep(.1)
        # Hover may move the target or show an overlay. Validate before mouse-down.
        validate()
        self._alive()
        pointer = screen.root.query_pointer()
        if (pointer.root_x, pointer.root_y) != (x, y) or not self._browser_focused():
            raise AgentError('DESKTOP_POINTER_TARGET_CHANGED')
        try:
            self.display.xtest_fake_input(X.ButtonPress, 1)
            self.display.sync()
            time.sleep(.08)
        finally:
            self.display.xtest_fake_input(X.ButtonRelease, 1)
            self.display.sync()

    def act(self, action, permitted):
        self._alive()
        from Xlib import X, XK
        if not permitted():
            raise AgentError("DESKTOP_SESSION_INACTIVE")
        kind = action["kind"]
        if kind == "pointer":
            phase = action["phase"]
            if phase != "cancel":
                self.display.xtest_fake_input(X.MotionNotify, x=action["x"], y=action["y"])
            if phase == "down":
                self.display.xtest_fake_input(X.ButtonPress, 1)
            elif phase in ("up", "cancel"):
                self.display.xtest_fake_input(X.ButtonRelease, 1)
            self.display.sync()
            return
        if kind == "refresh":
            if not self._browser_focused():
                raise AgentError("DESKTOP_BROWSER_NOT_FOCUSED")
            code = self.display.keysym_to_keycode(XK.string_to_keysym("F5"))
            self.display.xtest_fake_input(X.KeyPress, code)
            self.display.xtest_fake_input(X.KeyRelease, code)
            self.display.sync()
            return
        if kind in ("click", "drag"):
            points = [action] if kind == "click" else action["points"]
            self.display.xtest_fake_input(X.MotionNotify, x=points[0]["x"], y=points[0]["y"])
            self.display.xtest_fake_input(X.ButtonPress, 1)
            try:
                for p in points[1:]:
                    if not permitted():
                        raise AgentError("DESKTOP_SESSION_INACTIVE")
                    self.display.xtest_fake_input(X.MotionNotify, x=p["x"], y=p["y"])
                    self.display.sync()
            finally:
                self.display.xtest_fake_input(X.ButtonRelease, 1)
                self.display.sync()
            return
        if not self._browser_focused():
            raise AgentError("DESKTOP_BROWSER_NOT_FOCUSED")
        if kind == "key":
            symbol = XK.string_to_keysym({"Enter": "Return"}.get(action["key"], action["key"]))
            code = self.display.keysym_to_keycode(symbol)
            if not code:
                raise AgentError("DESKTOP_KEY_UNSUPPORTED")
            self.display.xtest_fake_input(X.KeyPress, code)
            self.display.xtest_fake_input(X.KeyRelease, code)
        else:
            # Preflight the complete ASCII mapping before injecting any character.
            mapping = self.display.get_keyboard_mapping(8, 248)
            strokes = []
            for character in action["text"]:
                found = next(((index + 8, row.index(ord(character))) for index, row in enumerate(mapping)
                              if ord(character) in row[:2]), None)
                if found is None:
                    raise AgentError("DESKTOP_TEXT_UNSUPPORTED")
                strokes.append(found)
            shift = self.display.keysym_to_keycode(XK.string_to_keysym("Shift_L"))
            for code, shifted in strokes:
                if not permitted() or not self._browser_focused():
                    raise AgentError("DESKTOP_INPUT_INTERRUPTED")
                if shifted:
                    self.display.xtest_fake_input(X.KeyPress, shift)
                try:
                    self.display.xtest_fake_input(X.KeyPress, code)
                    self.display.xtest_fake_input(X.KeyRelease, code)
                finally:
                    if shifted:
                        self.display.xtest_fake_input(X.KeyRelease, shift)
        self.display.sync()

    def _close_browser_window(self):
        if getattr(self, "playwright", None) is not None:
            return self.playwright.close()
        if self.browser is None or self.browser.poll() is not None:
            return False
        from Xlib import X, protocol
        clients = self.display.screen().root.get_full_property(self.display.intern_atom("_NET_CLIENT_LIST"), 0)
        if clients is None:
            return False
        requested = False
        for identifier in clients.value:
            window = self.display.create_resource_object("window", int(identifier))
            pid = window.get_full_property(self.display.intern_atom("_NET_WM_PID"), 0)
            if pid is None or len(pid.value) != 1 or int(pid.value[0]) != self.browser.pid:
                continue
            message = protocol.event.ClientMessage(window=window, client_type=self.display.intern_atom("WM_PROTOCOLS"),
                data=(32, [self.display.intern_atom("WM_DELETE_WINDOW"), X.CurrentTime, 0, 0, 0]))
            window.send_event(message, event_mask=0)
            requested = True
        self.display.flush()
        if not requested:
            return False
        try:
            return self.browser.wait(timeout=10) == 0
        except subprocess.TimeoutExpired:
            return False

    def paste_text(self, text, permitted):
        self._alive()
        if not permitted() or not self._browser_focused():
            raise AgentError("DESKTOP_BROWSER_NOT_FOCUSED")
        from Xlib import X, XK
        process = subprocess.Popen(["/usr/bin/xclip", "-selection", "clipboard", "-in", "-loops", "0", "-quiet"],
            stdin=subprocess.PIPE, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
            env={key: os.environ[key] for key in ("PATH", "DISPLAY", "XAUTHORITY", "LANG") if key in os.environ})
        try:
            process.stdin.write(text.encode("utf-8"))
            process.stdin.close()
            time.sleep(.1)
            control = self.display.keysym_to_keycode(XK.string_to_keysym("Control_L"))
            for key in ("a", "v"):
                if not permitted() or not self._browser_focused():
                    raise AgentError("DESKTOP_INPUT_INTERRUPTED")
                code = self.display.keysym_to_keycode(XK.string_to_keysym(key))
                self.display.xtest_fake_input(X.KeyPress, control)
                try:
                    self.display.xtest_fake_input(X.KeyPress, code)
                    self.display.xtest_fake_input(X.KeyRelease, code)
                finally:
                    self.display.xtest_fake_input(X.KeyRelease, control)
                self.display.sync()
                time.sleep(.3)
            # Chromium may request UTF-8 clipboard data asynchronously under CPU limits.
            # Keep its owner alive until the renderer has had time to consume the paste.
            for _ in range(30):
                if not permitted() or not self._browser_focused():
                    raise AgentError("DESKTOP_INPUT_INTERRUPTED")
                time.sleep(.1)
        finally:
            if process.poll() is None:
                process.terminate()
            try:
                process.wait(timeout=2)
            except subprocess.TimeoutExpired:
                process.kill()
                process.wait(timeout=2)

    def close(self):
        if self.closed:
            return True
        if getattr(self, "browser", None) is not None:
            try:
                # A SIGTERM-only stop can lose pending Local Storage writes.
                self.profile_ready = self._close_browser_window()
            except Exception:
                self.profile_ready = False
        confirmed = True
        if getattr(self, "playwright", None) is not None:
            confirmed = self.playwright.ensure_stopped()
        for process in reversed(self._groups):
            try:
                # Stop the whole process group, not only the Chrome parent PID.
                os.killpg(process.pid, signal.SIGTERM)
            except ProcessLookupError:
                try:
                    process.wait(timeout=1)
                except subprocess.TimeoutExpired:
                    confirmed = False
                continue
            except OSError:
                confirmed = False
                continue
            try:
                process.wait(timeout=5)
            except subprocess.TimeoutExpired:
                confirmed = False
            # The parent may exit before init has reaped its sandbox children.
            deadline = time.monotonic() + 2
            while True:
                try:
                    os.killpg(process.pid, 0)
                except ProcessLookupError:
                    break
                except OSError:
                    confirmed = False
                    break
                if time.monotonic() >= deadline:
                    confirmed = False
                    break
                time.sleep(0.05)
        if confirmed:
            self.closed = True
            self.display.close()
        # No profile deletion or persistence claims in the P0 prototype.
        return confirmed

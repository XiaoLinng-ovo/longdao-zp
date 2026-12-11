import json
import os
import queue
import signal
import sys
import threading
import time

from .protocol import AgentError, MAX_MESSAGE, binding, exact, integer
from .session import DesktopSession


def decode_message(line, limit=MAX_MESSAGE):
    if not line or len(line) > limit or not line.endswith(b"\n"):
        raise AgentError("DESKTOP_MESSAGE_INVALID")

    def object_pairs(pairs):
        result = {}
        for key, value in pairs:
            if key in result:
                raise ValueError()
            result[key] = value
        return result

    def invalid_constant(_):
        raise ValueError()

    try:
        value = json.loads(line.decode("utf-8"), object_pairs_hook=object_pairs, parse_constant=invalid_constant)
        if not isinstance(value, dict):
            raise ValueError()
        return value
    except (ValueError, UnicodeError, RecursionError):
        raise AgentError("DESKTOP_MESSAGE_INVALID") from None


def serve(source, destination, create_backend, stopping=lambda: False, login=False):
    """Only private stdin/stdout. EOF, malformed framing or deadline revokes input."""
    incoming = queue.Queue(maxsize=1)
    session = None

    def read():
        buffered = b""
        while True:
            try:
                limit = 6 * 1024 * 1024 if login and session is None else MAX_MESSAGE
                chunk = source.read(65536)
                if not chunk:
                    incoming.put(buffered)
                    if buffered:
                        incoming.put(b"")
                    return
                buffered += chunk
                while b"\n" in buffered:
                    line, buffered = buffered.split(b"\n", 1)
                    incoming.put(line + b"\n")
                    if len(line) + 1 > limit:
                        return
                if len(buffered) > limit:
                    incoming.put(buffered)
                    return
            except Exception:
                incoming.put(b"")
                return

    threading.Thread(target=read, daemon=True).start()
    startup_deadline = time.monotonic() + 10
    exit_code = 0

    def write(value):
        destination.write(json.dumps(value, separators=(",", ":"), ensure_ascii=True) + "\n")
        destination.flush()

    try:
        while not stopping():
            if session and session.expire():
                break
            if not session and time.monotonic() >= startup_deadline:
                raise AgentError("DESKTOP_INITIALIZATION_TIMEOUT")
            try:
                line = incoming.get(timeout=0.25)
            except queue.Empty:
                continue
            if not line:
                break
            request = decode_message(line, 6 * 1024 * 1024 if login and session is None else MAX_MESSAGE)
            request_id = request.get("id")
            try:
                integer(request_id)
                if session is None:
                    exact(request, ("id", "method", "binding", "profileArchive") if login else ("id", "method", "binding"))
                    if request["method"] != "init":
                        raise AgentError("DESKTOP_INITIALIZATION_REQUIRED")
                    assigned = binding(request["binding"])
                    session = DesktopSession(assigned, create_backend(request["profileArchive"]) if login else create_backend())
                    result = {"state": "active", "mode": "boss_login" if login else "offline_desktop_probe", "authenticated": False,
                              "platformActionsEnabled": False, "unicodeInput": False}
                    if login:
                        result["publicationProtocol"] = 1
                        result["smsLoginProtocol"] = 1
                        result["guidedLoginProtocol"] = 1
                else:
                    result = session.handle(request)
                write({"id": request_id, "ok": True, "value": result})
                if session.state == "closed":
                    break
            except AgentError as error:
                write({"id": request_id if type(request_id) is int and 1 <= request_id <= 2**53 - 1 else None,
                       "ok": False, "code": error.code})
            except Exception:
                # A partial input failure is uncertain; never keep blindly accepting input.
                write({"id": request_id, "ok": False, "code": "DESKTOP_OPERATION_FAILED"})
                exit_code = 1
                break
    except AgentError as error:
        write({"event": "protocol_error", "code": error.code})
        exit_code = 1
    except (BrokenPipeError, OSError):
        exit_code = 1
    finally:
        if session:
            result = session.close()
            if not result["terminationConfirmed"]:
                exit_code = 1
            try:
                write({"event": "stopped", **result})
            except (BrokenPipeError, OSError):
                pass
    return exit_code


def main():
    if os.environ.get("CHANNEL_DESKTOP_PROTOCOL_FD") == "3":
        sys.stdout = os.fdopen(3, "w", encoding="utf-8", buffering=1, closefd=False)
    args = sys.argv[1:]
    if sys.platform != "linux" or os.getuid() == 0 or args not in ([], ["--smoke"], ["--profile-smoke"], ["--login"]):
        print('{"event":"startup_failed","code":"DESKTOP_OFFLINE_LINUX_ONLY"}')
        return 1
    os.umask(0o077)
    stopping = threading.Event()
    signal.signal(signal.SIGTERM, lambda *_: stopping.set())
    signal.signal(signal.SIGINT, lambda *_: stopping.set())
    from .linux_backend import LinuxDesktop
    if args == ["--profile-smoke"]:
        from .smoke import run_profile_smoke
        try:
            print(json.dumps(run_profile_smoke(LinuxDesktop)))
            return 0
        except Exception:
            print('{"profileRoundtripPassed":false,"code":"DESKTOP_PROFILE_SMOKE_FAILED","authenticated":false}')
            return 1
    if args == ["--smoke"]:
        from .smoke import run_smoke
        try:
            print(json.dumps(run_smoke(LinuxDesktop)))
            return 0
        except AgentError as error:
            print(json.dumps({"offlineDesktopPassed": False, "code": error.code, "authenticated": False}))
            return 1
        except Exception:
            print('{"offlineDesktopPassed":false,"code":"DESKTOP_OFFLINE_SMOKE_FAILED","authenticated":false}')
            return 1
    # A blocked daemon reader must not hold BufferedReader's lock at shutdown.
    if args == ["--login"]:
        return serve(sys.stdin.buffer.raw, sys.stdout,
                     lambda archive: LinuxDesktop(login=True, profile_archive=archive,
                                                  proxy=os.environ.get("CHANNEL_DESKTOP_PROXY")),
                     stopping.is_set, login=True)
    return serve(sys.stdin.buffer.raw, sys.stdout, LinuxDesktop, stopping.is_set)


if __name__ == "__main__":
    sys.exit(main())

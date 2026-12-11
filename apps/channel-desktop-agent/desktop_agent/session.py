import time
from uuid import uuid4

from .protocol import AgentError, HEIGHT, WIDTH, action, binding, exact, integer, uuid_string


class DesktopSession:
    """Single private IPC owner; public authentication belongs to the future gateway."""

    def __init__(self, assigned, backend, clock=time.monotonic):
        self.binding = binding(assigned)
        self.backend = backend
        self.clock = clock
        self.expires = clock() + 600
        self.sequence = 0
        self.frame = None
        self.state = "active"
        self.pointer_deadline = None
        self.pointer_limit = None
        self.publication = None
        self.sms_login = None

    def release_pointer(self):
        if self.pointer_deadline is not None:
            self.pointer_deadline = None
            self.pointer_limit = None
            self.backend.act({"kind": "pointer", "phase": "cancel", "x": 0, "y": 0}, lambda: True)

    def close(self):
        self.frame = None
        if self.state == "closed":
            return {"state": "closed", "terminationConfirmed": True}
        self.state = "recovery_required"
        try:
            self.release_pointer()
        except Exception:
            pass
        try:
            confirmed = self.backend.close() is True
        except Exception:
            confirmed = False
        if confirmed:
            self.state = "closed"
        return {"state": self.state, "terminationConfirmed": confirmed}

    def expire(self):
        if self.state == "active":
            if self.pointer_deadline is not None and self.clock() >= self.pointer_deadline:
                try:
                    self.release_pointer()
                    self.frame = None
                except Exception:
                    self.close()
            try:
                active = self.backend.is_alive() is True
            except Exception:
                active = False
            if not active or self.clock() >= self.expires:
                self.close()
        return self.state != "active"

    def handle(self, request):
        if not isinstance(request, dict):
            raise AgentError("DESKTOP_INPUT_INVALID")
        method = request.get("method")
        fields = ("id", "method", "binding")
        if method == "act":
            fields += ("sequence", "frameId", "action")
        if method == "publication":
            fields += ("command",)
        if method == "stop" and "capture" in request:
            fields += ("capture",)
            if type(request["capture"]) is not bool:
                raise AgentError("DESKTOP_INPUT_INVALID")
        exact(request, fields)
        integer(request["id"])
        if binding(request["binding"]) != self.binding:
            raise AgentError("DESKTOP_SESSION_NOT_FOUND")
        if method == "stop":
            result = self.close()
            if request.get("capture") and result["terminationConfirmed"]:
                if not getattr(self.backend, "profile_ready", False):
                    raise AgentError("DESKTOP_PROFILE_SHUTDOWN_UNCLEAN")
                from .profile import export_profile
                result["profileArchive"] = export_profile(self.backend.profile)
            return result
        if method not in ("status", "view", "act", "publication"):
            raise AgentError("DESKTOP_METHOD_UNSUPPORTED")
        self.expire()
        if method == "status":
            return {"state": self.state, "authenticated": False, "platformAcceptance": "not_run",
                    "mode": "offline_desktop_probe", "sequence": self.sequence}
        if self.state != "active":
            raise AgentError("DESKTOP_SESSION_INACTIVE")
        if method == "publication":
            command = request["command"]
            if not isinstance(command, dict) or command.get("kind") not in ("prepare", "submit", "inspect"):
                raise AgentError("PUBLICATION_COMMAND_INVALID")
            if command['kind'] == 'inspect':
                exact(command, ('kind', 'title'))
                if self.publication is not None or self.pointer_deadline is not None:
                    raise AgentError('PUBLICATION_INSPECTION_REQUIRES_FRESH_SESSION')
                self.frame = None
                self.sequence += 1
                from .publication_inspection import BossPublicationInspection
                from .publication import PublicationPause
                try:
                    return BossPublicationInspection(self.backend.browser.pid,
                        lambda: self.state == 'active' and self.clock() < self.expires, self.backend.paste_text).inspect(command['title'])
                except PublicationPause as error:
                    return {'state': 'unavailable', 'conclusion': 'unknown', 'reason': error.reason, 'title': command['title'], 'evidence': []}
                except Exception as error:
                    import json
                    import sys
                    import traceback
                    from pathlib import Path
                    # Log locations only; platform text, URLs and credentials never enter diagnostics.
                    print(json.dumps({'inspectionError': type(error).__name__, 'locations': [
                        {'file': Path(frame.filename).name, 'line': frame.lineno, 'function': frame.name}
                        for frame in traceback.extract_tb(error.__traceback__)]}), file=sys.stderr, flush=True)
                    last = traceback.extract_tb(error.__traceback__)[-1]
                    location = Path(last.filename).name + ':' + str(last.lineno)
                    return {'state': 'unavailable', 'conclusion': 'unknown', 'reason': '平台核对执行器异常（' + type(error).__name__ + '，' + location + '），未执行发布，请管理员检查执行器日志。',
                            'title': command['title'], 'evidence': []}
            exact(command, ("kind", "content") if command["kind"] == "prepare" else ("kind", "digest"))
            if self.pointer_deadline is not None:
                raise AgentError("DESKTOP_POINTER_STATE_INVALID")
            self.frame = None
            self.sequence += 1
            if command["kind"] == "submit":
                if self.publication is None:
                    raise AgentError("PUBLICATION_CONFIRMATION_STALE")
                return self.publication.submit(command["digest"])
            try:
                if self.publication is None:
                    from .publication import BossPublication
                    from .boss_form import BossFormAccessibility
                    from .publication_diagnostics import PublicationDiagnostics
                    ui = BossFormAccessibility(self.backend.browser.pid,
                        lambda: self.state == "active" and self.clock() < self.expires, self.backend.paste_text,
                        pointer_click=getattr(self.backend, 'pointer_click', None))
                    ui.diagnostics = PublicationDiagnostics(self.binding["sessionId"], ui, self.backend.capture)
                    self.publication = BossPublication(ui, self.binding, self.clock)
                return self.publication.prepare(command["content"])
            except AgentError:
                raise
            except Exception as error:
                # Preparing never submits. Invalidate confirmation but keep the desktop inspectable.
                import json
                import sys
                import traceback
                from pathlib import Path

                diagnostic = {
                    "publicationPrepareError": 1,
                    "sessionId": self.binding["sessionId"],
                    "errorType": type(error).__name__,
                    "locations": [
                        {"file": Path(frame.filename).name, "line": frame.lineno, "function": frame.name}
                        for frame in traceback.extract_tb(error.__traceback__)[-12:]
                    ],
                }
                print(json.dumps(diagnostic), file=sys.stderr, flush=True)
                if self.publication is not None:
                    self.publication.trace("exception", phase="prepare", errorType=diagnostic["errorType"],
                                           locations=diagnostic["locations"])
                    self.publication.invalidate()
                raise AgentError("PUBLICATION_PREPARE_FAILED") from None
        if method == "view":
            self.frame = None
            image, width, height = self.backend.capture()
            if width != WIDTH or height != HEIGHT or not isinstance(image, bytes) or not 4 <= len(image) <= 1024 * 1024:
                raise AgentError("DESKTOP_FRAME_INVALID")
            if not image.startswith(b"\xff\xd8") or not image.endswith(b"\xff\xd9"):
                raise AgentError("DESKTOP_FRAME_INVALID")
            if self.expire():
                raise AgentError("DESKTOP_SESSION_INACTIVE")
            self.sequence += 1
            frame_id = str(uuid4())
            self.frame = (frame_id, self.clock() + 5)
            import base64
            return {"state": self.state, "sequence": self.sequence, "frameId": frame_id,
                    "frame": {"width": width, "height": height,
                              "image": "data:image/jpeg;base64," + base64.b64encode(image).decode("ascii")}}
        integer(request["sequence"])
        uuid_string(request["frameId"])
        parsed = action(request["action"])
        if parsed["kind"] in ("sms_request", "sms_login", "login_mode", "verify_login"):
            if not self.frame or request["sequence"] != self.sequence or request["frameId"] != self.frame[0]:
                raise AgentError("DESKTOP_FRAME_STALE")
            if self.pointer_deadline is not None:
                raise AgentError("DESKTOP_POINTER_STATE_INVALID")
            # Semantic controls are resolved live; screenshot age is irrelevant.
            self.frame = None
            self.sequence += 1
            if self.publication:
                self.publication.invalidate()
            if self.sms_login is None:
                from .sms_login import BossSmsLogin
                self.sms_login = BossSmsLogin(self.backend.browser.pid,
                    lambda: self.state == "active" and self.clock() < self.expires, self.backend.paste_text)
            if parsed["kind"] in ("login_mode", "verify_login"):
                return self.sms_login.guided(parsed)
            return {"smsFeedback": self.sms_login.execute(parsed)}
        if not self.frame or request["sequence"] != self.sequence or request["frameId"] != self.frame[0] or self.clock() >= self.frame[1]:
            raise AgentError("DESKTOP_FRAME_STALE")
        phase = parsed.get("phase") if parsed["kind"] == "pointer" else None
        if phase == "down" and self.pointer_deadline is not None:
            raise AgentError("DESKTOP_POINTER_STATE_INVALID")
        if phase in ("move", "up") and self.pointer_deadline is None:
            raise AgentError("DESKTOP_POINTER_STATE_INVALID")
        if self.pointer_deadline is not None and parsed["kind"] != "pointer":
            raise AgentError("DESKTOP_POINTER_STATE_INVALID")
        # Consume before input: an uncertain failure must not replay a click.
        if self.publication:
            self.publication.invalidate()
        self.frame = None
        self.sequence += 1
        try:
            if phase == "down":
                self.pointer_limit = self.clock() + 30
                self.pointer_deadline = min(self.clock() + 5, self.pointer_limit)
            self.backend.act(parsed, lambda: self.clock() < self.expires)
            if phase == "move":
                self.pointer_deadline = min(self.clock() + 5, self.pointer_limit)
            elif phase in ("up", "cancel"):
                self.pointer_deadline = None
                self.pointer_limit = None
        except Exception:
            try:
                self.release_pointer()
            except Exception:
                self.close()
            raise AgentError("DESKTOP_ACTION_UNCERTAIN") from None
        return {"state": self.state, "sequence": self.sequence, "requiresFrame": True}

import base64
import io
import time
from uuid import uuid4

from .protocol import AgentError
from .session import DesktopSession


def color_target(image, color, minimum):
    count = total_x = total_y = 0
    pixels = image.get_flattened_data() if hasattr(image, "get_flattened_data") else image.getdata()
    for index, pixel in enumerate(pixels):
        if all(abs(pixel[channel] - color[channel]) <= 18 for channel in range(3)):
            count += 1
            total_x += index % image.width
            total_y += index // image.width
    if count < minimum:
        raise AgentError("DESKTOP_SMOKE_PIXELS_MISSING")
    return {"x": total_x // count, "y": total_y // count}


def run_smoke(create_backend):
    from PIL import Image
    assigned = {name: str(uuid4()) for name in ("organizationId", "ownerUserId", "connectionId", "sessionId")}
    assigned.update(provider="boss", generation=1)
    session = DesktopSession(assigned, create_backend())
    request_id = 0

    def request(method, **extra):
        nonlocal request_id
        request_id += 1
        return session.handle({"id": request_id, "method": method, "binding": assigned, **extra})

    def frame_and_image():
        frame = request("view")
        image = Image.open(io.BytesIO(base64.b64decode(frame["frame"]["image"].split(",", 1)[1]))).convert("RGB")
        return frame, image

    def perform(frame, action):
        request("act", frameId=frame["frameId"], sequence=frame["sequence"], action=action)

    passed = False
    stage = "initial_frame"
    try:
        # Verify actual pixels, not a successful spawn or a merely non-empty JPEG.
        for attempt in range(10):
            try:
                frame, image = frame_and_image()
                color_target(image, (57, 123, 99), 10000)
                input_point = color_target(image, (224, 201, 59), 2000)
                break
            except AgentError as error:
                if error.code not in ("DESKTOP_FRAME_NOT_READY", "DESKTOP_SMOKE_PIXELS_MISSING") or attempt == 9:
                    raise
                time.sleep(1)
        stage = "focus_input"
        perform(frame, {"kind": "click", **input_point})
        frame, _ = frame_and_image()
        stage = "type_ascii"
        perform(frame, {"kind": "text", "text": "probe-123"})
        frame, image = frame_and_image()
        stage = "locate_button"
        button = color_target(image, (34, 108, 158), 1000)
        stage = "submit_input"
        perform(frame, {"kind": "click", **button})
        stage = "verify_result"
        for attempt in range(5):
            _, image = frame_and_image()
            try:
                color_target(image, (216, 65, 83), 5000)
                break
            except AgentError:
                if attempt == 4:
                    raise
                time.sleep(0.2)
        passed = True
    except AgentError:
        raise AgentError("DESKTOP_SMOKE_" + stage.upper()) from None
    finally:
        if not session.close()["terminationConfirmed"]:
            raise AgentError("DESKTOP_SMOKE_TERMINATION_UNCONFIRMED")
    return {"offlineDesktopPassed": passed, "pixelCheck": True, "asciiInputVerified": True,
            "browser": "distribution_chromium", "platformAcceptance": "not_run", "authenticated": False}


def run_profile_smoke(create_backend):
    from PIL import Image
    from .profile import export_profile
    first = create_backend()
    run_smoke(lambda: first)
    if not first.profile_ready:
        raise AgentError("DESKTOP_PROFILE_SHUTDOWN_UNCLEAN")
    archive = export_profile(first.profile)
    second = create_backend(profile_archive=archive)
    try:
        for attempt in range(10):
            try:
                jpeg, _, _ = second.capture()
                color_target(Image.open(io.BytesIO(jpeg)).convert("RGB"), (216, 65, 83), 5000)
                break
            except AgentError as error:
                if error.code not in ("DESKTOP_FRAME_NOT_READY", "DESKTOP_SMOKE_PIXELS_MISSING") or attempt == 9:
                    raise
                time.sleep(0.5)
    finally:
        if not second.close():
            raise AgentError("DESKTOP_SMOKE_TERMINATION_UNCONFIRMED")
    return {"profileRoundtripPassed": True, "localStorageRecoveredInNewBrowser": True,
            "authenticated": False, "platformAcceptance": "not_run"}

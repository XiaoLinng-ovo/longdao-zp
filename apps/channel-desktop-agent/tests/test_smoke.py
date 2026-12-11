import io
import unittest
from unittest.mock import patch

from desktop_agent.protocol import AgentError
from desktop_agent.smoke import color_target, run_smoke


class FakeImage:
    width = 3

    def getdata(self):
        return [(0, 0, 0), (50, 100, 150), (0, 0, 0),
                (0, 0, 0), (51, 101, 149), (0, 0, 0)]


class ColorTests(unittest.TestCase):
    def test_color_target_uses_matching_pixels_and_a_minimum(self):
        self.assertEqual(color_target(FakeImage(), (50, 100, 150), 2), {"x": 1, "y": 0})
        with self.assertRaises(AgentError):
            color_target(FakeImage(), (50, 100, 150), 3)
        with self.assertRaises(AgentError):
            color_target(FakeImage(), (200, 200, 200), 1)

    def test_smoke_waits_for_initial_frame_verifies_input_and_cleans_up(self):
        # Synthetic JPEGs test the smoke logic, not Linux/browser compatibility.
        try:
            from PIL import Image, ImageDraw
        except ImportError:
            self.skipTest("Pillow needed for synthetic JPEG smoke logic")

        class Backend:
            closed = False
            text = ""
            recorded = False
            calls = []
            captures = 0

            def is_alive(self):
                return not self.closed

            def capture(self):
                self.captures += 1
                if self.captures == 1:
                    raise AgentError("DESKTOP_FRAME_NOT_READY")
                image = Image.new("RGB", (1280, 800), "white")
                draw = ImageDraw.Draw(image)
                draw.rectangle((100, 100, 450, 150), fill=(224, 201, 59))
                draw.rectangle((100, 200, 300, 250), fill=(34, 108, 158))
                draw.rectangle((100, 400, 420, 496), fill=(57, 123, 99))
                if self.recorded:
                    draw.rectangle((100, 300, 800, 348), fill=(216, 65, 83))
                stream = io.BytesIO()
                image.save(stream, format="JPEG", quality=65)
                return stream.getvalue(), 1280, 800

            def act(self, value, permitted):
                if not permitted():
                    raise RuntimeError("expired")
                self.calls.append(value)
                if value["kind"] == "text":
                    self.text += value["text"]
                if value["kind"] == "click" and 200 <= value["y"] <= 250:
                    self.recorded = self.text == "probe-123"

            def close(self):
                self.closed = True
                return True

        backend = Backend()
        result = run_smoke(lambda: backend)
        self.assertTrue(result["offlineDesktopPassed"])
        self.assertFalse(result["authenticated"])
        self.assertEqual(result["platformAcceptance"], "not_run")
        self.assertTrue(backend.recorded)
        self.assertTrue(backend.closed)
        self.assertEqual([value["kind"] for value in backend.calls], ["click", "text", "click"])

    def test_startup_retry_is_bounded_and_does_not_mask_other_errors(self):
        class Backend:
            closed = False
            captures = 0
            code = "DESKTOP_FRAME_NOT_READY"

            def is_alive(self):
                return not self.closed

            def capture(self):
                self.captures += 1
                raise AgentError(self.code)

            def close(self):
                self.closed = True
                return True

        for code, captures in (("DESKTOP_FRAME_NOT_READY", 10), ("DESKTOP_FRAME_INVALID", 1)):
            with self.subTest(code=code), patch("desktop_agent.smoke.time.sleep"):
                backend = Backend()
                backend.code = code
                with self.assertRaisesRegex(AgentError, "DESKTOP_SMOKE_INITIAL_FRAME"):
                    run_smoke(lambda: backend)
                self.assertEqual(backend.captures, captures)
                self.assertTrue(backend.closed)


if __name__ == "__main__":
    unittest.main()

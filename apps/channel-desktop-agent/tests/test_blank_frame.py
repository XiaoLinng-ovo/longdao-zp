import unittest

from PIL import Image, ImageDraw
from desktop_agent.linux_backend import blank_frame


class BlankFrameTests(unittest.TestCase):
    def test_early_black_or_white_client_area_is_not_shown_as_a_platform_page(self):
        for color in ("black", "white"):
            image = Image.new("RGB", (1280, 800), color)
            ImageDraw.Draw(image).rectangle((0, 0, 1280, 25), fill="blue")
            self.assertTrue(blank_frame(image))

    def test_rendered_content_is_not_rejected(self):
        image = Image.new("RGB", (1280, 800), "white")
        ImageDraw.Draw(image).rectangle((100, 100, 700, 600), fill="gray")
        self.assertFalse(blank_frame(image))

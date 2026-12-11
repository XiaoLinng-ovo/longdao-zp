import unittest
from types import SimpleNamespace as NS
from unittest.mock import Mock, patch

from desktop_agent.accessibility import BossAccessibility
from desktop_agent.linux_backend import LinuxDesktop
from desktop_agent.publication import PublicationPause


class PointerPublicationTests(unittest.TestCase):
    def ui(self, x=100, y=300):
        ui = object.__new__(BossAccessibility)
        ui.a = NS(STATE_ENABLED='enabled', STATE_VISIBLE='visible', STATE_SHOWING='showing',
                  DESKTOP_COORDS=0, SCROLL_ANYWHERE=0)
        ui.check = lambda: None
        ui.assert_submit_ready = Mock()
        ui.pointer_click = Mock(side_effect=lambda x, y, validate: validate())
        ui.node = Mock()
        ui.node.getState.return_value.contains.return_value = True
        ui.bounds = NS(x=x, y=y, width=100, height=40)
        ui.node.queryComponent.return_value.getExtents.return_value = ui.bounds
        ui.doc = Mock()
        ui.doc.queryComponent.return_value.getExtents.return_value = NS(x=0, y=0, width=1600, height=900)
        ui.doc.queryComponent.return_value.getAccessibleAtPoint.return_value = ui.node
        ui.node.queryComponent.return_value.getAccessibleAtPoint.return_value = None
        ui.document = lambda: ui.doc
        ui.publish_button = lambda: ui.node
        return ui

    def test_live_bounds_drive_one_pointer_click_without_action(self):
        for x, y in ((100, 300), (900, 700)):
            ui = self.ui(x, y)
            with patch('desktop_agent.accessibility.time.sleep'):
                ui.submit_once()
            self.assertEqual(ui.pointer_click.call_args.args[:2], (x + 50, y + 20))
            self.assertEqual(ui.pointer_click.call_count, 1)
            ui.node.queryAction.assert_not_called()

    def test_covering_element_and_outside_viewport_block_click(self):
        for case in ('overlay', 'outside', 'disabled'):
            ui = self.ui()
            if case == 'overlay':
                overlay = Mock()
                overlay.parent = ui.doc
                overlay.queryComponent.return_value.getAccessibleAtPoint.return_value = None
                ui.doc.queryComponent.return_value.getAccessibleAtPoint.return_value = overlay
            elif case == 'outside':
                ui.bounds.y = 1200
            else:
                ui.node.getState.return_value.contains.side_effect = lambda s: s != 'enabled'
            with patch('desktop_agent.accessibility.time.sleep'), self.assertRaises(PublicationPause):
                ui.submit_once()
            ui.pointer_click.assert_not_called()

    def test_descendant_hit_is_accepted(self):
        ui = self.ui()
        child = Mock()
        child.parent = ui.node
        child.queryComponent.return_value.getAccessibleAtPoint.return_value = None
        ui.node.queryComponent.return_value.getAccessibleAtPoint.return_value = child
        self.assertEqual(ui.pointer_target()[:2], (150, 320))

    def test_movement_after_hover_blocks_mouse_down(self):
        ui = self.ui()
        def hover(x, y, validate):
            ui.bounds.x += 20
            validate()
        ui.pointer_click.side_effect = hover
        with patch('desktop_agent.accessibility.time.sleep'), self.assertRaisesRegex(PublicationPause, '位置发生变化'):
            ui.submit_once()

    def test_unavailable_pointer_has_no_action_fallback(self):
        ui = self.ui()
        ui.pointer_click = None
        with self.assertRaisesRegex(PublicationPause, '鼠标点击能力不可用'):
            ui.submit_once()
        ui.node.queryAction.assert_not_called()

    def test_failed_scroll_blocks_click(self):
        ui = self.ui()
        ui.node.getState.return_value.contains.side_effect = lambda s: s != 'showing'
        ui.node.queryComponent.return_value.scrollTo.return_value = False
        with self.assertRaisesRegex(PublicationPause, '滚动'):
            ui.submit_once()
        ui.pointer_click.assert_not_called()


class LinuxPointerTests(unittest.TestCase):
    def backend(self):
        backend = object.__new__(LinuxDesktop)
        backend._alive = Mock()
        backend._browser_focused = Mock(return_value=True)
        backend.display = Mock()
        backend.display.screen.return_value.width_in_pixels = 1600
        backend.display.screen.return_value.height_in_pixels = 900
        backend.display.screen.return_value.root.query_pointer.return_value = NS(root_x=150, root_y=320)
        return backend

    def test_one_press_and_release_after_hover_validation(self):
        from Xlib import X
        backend = self.backend()
        events = []
        backend.display.xtest_fake_input.side_effect = lambda *args, **kwargs: events.append(args[0])
        with patch('desktop_agent.linux_backend.time.sleep'):
            backend.pointer_click(150, 320, lambda: events.append('validate'))
        self.assertEqual(events, [X.MotionNotify, 'validate', X.ButtonPress, X.ButtonRelease])

    def test_validation_failure_and_focus_loss_never_press(self):
        from Xlib import X
        for case in ('validation', 'focus', 'bounds', 'moved'):
            backend = self.backend()
            validate = Mock()
            if case == 'validation':
                validate.side_effect = PublicationPause('moved')
            if case == 'focus':
                backend._browser_focused.return_value = False
            if case == 'moved':
                backend.display.screen.return_value.root.query_pointer.return_value.root_x = 200
            with patch('desktop_agent.linux_backend.time.sleep'), self.assertRaises(Exception):
                backend.pointer_click(-1 if case == 'bounds' else 150, 320, validate)
            self.assertFalse(any(c.args[0] == X.ButtonPress for c in backend.display.xtest_fake_input.call_args_list))

    def test_release_is_attempted_when_press_sync_fails(self):
        from Xlib import X
        backend = self.backend()
        backend.display.sync.side_effect = [None, RuntimeError('connection failure'), None]
        with patch('desktop_agent.linux_backend.time.sleep'), self.assertRaises(RuntimeError):
            backend.pointer_click(150, 320, lambda: None)
        self.assertEqual(backend.display.xtest_fake_input.call_args_list[-1].args, (X.ButtonRelease, 1))

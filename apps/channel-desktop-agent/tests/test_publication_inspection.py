import unittest
from types import SimpleNamespace
from unittest.mock import Mock, patch

from desktop_agent.publication import PublicationPause
from desktop_agent.publication_inspection import BossPublicationInspection
from desktop_agent.protocol import AgentError
from desktop_agent.session import DesktopSession
from test_desktop_agent import FakeDesktop, scope


class InspectionTests(unittest.TestCase):
    def setUp(self):
        self.ui = BossPublicationInspection.__new__(BossPublicationInspection)
        self.ui.a = SimpleNamespace(STATE_SELECTED='selected')
        self.ui.check = Mock()
        self.ui.assert_origin = Mock()
        self.ui.has_verification = Mock(return_value=False)
        self.ui.click = Mock()
        self.search = Mock()
        self.search.queryComponent.return_value.grabFocus.return_value = True
        self.tab = Mock()
        self.tab.parent = None
        self.tab.getAttributes.return_value = ['class:tab-item active']
        self.tab.getState.return_value.contains.return_value = False
        self.ui.wait_control = Mock(side_effect=lambda names, *args, **kwargs: self.tab if names == ('全部',) else self.search)
        self.ui.one = Mock(return_value=self.search)
        self.ui.fill = Mock()
        self.ui.value = Mock(return_value='JAVA工程师')
        self.ui.nodes = Mock(return_value=[self.label('暂无数据')])

    def label(self, name):
        return SimpleNamespace(name=name, parent=None, getRoleName=lambda: 'static')

    def inspect(self):
        with patch('desktop_agent.publication_inspection.time.sleep'), patch('Xlib.display.Display'):
            return self.ui.inspect('JAVA工程师')

    def test_all_status_empty_search_is_evidence_not_a_failure_verdict(self):
        result = self.inspect()
        self.assertEqual(result['state'], 'not_found')
        self.assertEqual(result['conclusion'], 'failed')
        self.assertIn('全部', result['evidence'])
        self.assertIn('暂无数据', result['evidence'])
        self.ui.fill.assert_called_once_with('搜索职位名称', 'JAVA工程师')
        self.ui.click.assert_called_once()
        self.assertEqual(self.ui.wait_control.call_args_list[0].args[0], ('职位管理',))

    def test_same_title_never_proves_this_submission_succeeded(self):
        self.ui.nodes.return_value = [self.label('JAVA工程师'), self.label('开放中')]
        self.assertEqual(self.inspect()['state'], 'candidates_found')
        self.assertEqual(self.inspect()['conclusion'], 'unknown')

    def test_status_is_taken_from_one_bounded_row_not_navigation_tabs(self):
        for status, expected in [('开放中', 'published'), ('审核中', 'pending_review'), ('审核未通过', 'failed'), ('已关闭', 'unknown')]:
            title = self.label('JAVA工程师')
            row = SimpleNamespace(parent=None, getAttributes=lambda: [], getRoleName=lambda: 'list item')
            title.parent = row
            self.ui.walk = Mock(return_value=[title, self.label(status)])
            self.ui.nodes.return_value = [self.label('开放中'), self.label('审核未通过'), title, self.label(status)]
            result = self.inspect()
            self.assertEqual(result['conclusion'], expected)
            self.assertIn('同名职位行状态：' + status, result['evidence'])

    def test_multiple_titles_and_conflicting_row_states_are_unknown(self):
        title = self.label('JAVA工程师')
        title.parent = SimpleNamespace(parent=None, getAttributes=lambda: [], getRoleName=lambda: 'list item')
        self.ui.walk = Mock(return_value=[title, self.label('开放中'), self.label('审核中')])
        self.ui.nodes.return_value = [title]
        self.assertEqual(self.inspect()['conclusion'], 'unknown')
        self.ui.nodes.return_value = [title, self.label('JAVA工程师')]
        self.assertEqual(self.inspect()['conclusion'], 'unknown')

    def test_login_required_does_not_navigate(self):
        self.ui.has_verification.return_value = True
        self.assertEqual(self.inspect()['state'], 'login_required')
        self.ui.click.assert_not_called()

    def test_other_status_tab_is_not_accepted_as_all_status_evidence(self):
        self.tab.getAttributes.return_value = ['class:inactive']
        with self.assertRaises(PublicationPause):
            self.inspect()
        self.ui.fill.assert_not_called()

    def test_changed_search_or_lost_focus_is_not_accepted(self):
        self.ui.value.return_value = 'another title'
        with self.assertRaises(PublicationPause):
            self.inspect()
        self.ui.value.return_value = 'JAVA工程师'
        self.search.queryComponent.return_value.grabFocus.return_value = False
        with self.assertRaises(PublicationPause):
            self.inspect()

    def test_invalid_titles_do_not_touch_platform(self):
        for title in (None, {}, '', 'x' * 101, 'job\nsubmit'):
            with self.assertRaises(PublicationPause):
                self.ui.inspect(title)
        self.ui.assert_origin.assert_not_called()

    def test_cached_initial_document_is_refreshed_before_checking_origin(self):
        doc = Mock()
        doc.queryDocument.return_value.getAttributeValue.return_value = 'https://www.zhipin.com/web/boss/'
        self.assertIs(self.ui.trusted_document(doc), doc)
        doc.clear_cache.assert_called_once()
        doc.queryDocument.return_value.getAttributeValue.return_value = 'https://evil.invalid/'
        with self.assertRaises(PublicationPause):
            self.ui.trusted_document(doc)

    def test_overall_deadline_prevents_transport_timeout_and_never_navigates(self):
        ui = BossPublicationInspection.__new__(BossPublicationInspection)
        ui.permitted = lambda: True
        ui._inspection_deadline = 75
        with patch('desktop_agent.publication_inspection.time.monotonic', return_value=76):
            with self.assertRaises(PublicationPause):
                ui.check()
        ui.permitted = lambda: False
        with self.assertRaises(PublicationPause):
            ui.check()

    def test_transient_accessibility_objects_retry_only_the_read_only_search(self):
        from gi.repository import GLib
        self.ui._inspect = Mock(side_effect=[GLib.Error('object disappeared'), {'state': 'not_found'}])
        self.assertEqual(self.inspect()['state'], 'not_found')
        self.assertEqual(self.ui._inspect.call_count, 2)
        self.ui._inspect = Mock(side_effect=GLib.Error('still unavailable'))
        with self.assertRaises(GLib.Error):
            self.inspect()
        self.assertEqual(self.ui._inspect.call_count, 3)

    def test_protocol_cannot_inspect_a_publication_session_or_hold_a_pointer(self):
        binding = scope()
        session = DesktopSession(binding, FakeDesktop(), lambda: 10)
        request = dict(id=1, method='publication', binding=binding, command=dict(kind='inspect', title='JAVA工程师'))
        for publication, pointer in ((object(), None), (None, 123)):
            session.publication, session.pointer_deadline = publication, pointer
            with self.assertRaises(AgentError) as caught:
                session.handle(request)
            self.assertEqual(caught.exception.code, 'PUBLICATION_INSPECTION_REQUIRES_FRESH_SESSION')

    def test_protocol_invalidates_old_frame_without_creating_publish_proof(self):
        binding = scope()
        backend = FakeDesktop()
        backend.browser, backend.paste_text = SimpleNamespace(pid=123), Mock()
        session = DesktopSession(binding, backend)
        session.handle(dict(id=1, method='view', binding=binding))
        with patch.object(BossPublicationInspection, '__init__', return_value=None), patch.object(BossPublicationInspection, 'inspect', side_effect=PublicationPause('test pause')):
            result = session.handle(dict(id=2, method='publication', binding=binding, command=dict(kind='inspect', title='JAVA工程师')))
        self.assertEqual(result['state'], 'unavailable')
        self.assertIsNone(session.frame)
        self.assertIsNone(session.publication)
        self.assertEqual(backend.calls, [])

    def test_adapter_fault_does_not_crash_or_publish_and_can_still_be_closed(self):
        binding = scope()
        backend = FakeDesktop()
        backend.browser, backend.paste_text = SimpleNamespace(pid=123), Mock()
        session = DesktopSession(binding, backend)
        with patch.object(BossPublicationInspection, '__init__', return_value=None), patch.object(BossPublicationInspection, 'inspect', side_effect=RuntimeError('private platform content')), patch('sys.stderr') as stderr:
            result = session.handle(dict(id=1, method='publication', binding=binding, command=dict(kind='inspect', title='JAVA工程师')))
        self.assertEqual(result['state'], 'unavailable')
        self.assertNotIn('private platform content', str(result))
        self.assertNotIn('private platform content', str(stderr.write.call_args_list))
        self.assertEqual(session.close()['terminationConfirmed'], True)
        self.assertEqual(backend.calls, [])

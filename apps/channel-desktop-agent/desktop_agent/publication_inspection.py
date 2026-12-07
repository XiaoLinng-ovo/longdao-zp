"""Read-only job-list reconciliation. Never opens a publish/edit form."""
import time

from .accessibility import BossAccessibility, clean
from .publication import PublicationPause


class BossPublicationInspection(BossAccessibility):
    def row_conclusion(self, matches):
        if len(matches) != 1:
            return 'unknown', []
        node = matches[0].parent
        for _ in range(6):
            if node is None:
                break
            attrs = dict(item.split(':', 1) for item in node.getAttributes() if ':' in item)
            classes = set(attrs.get('class', '').split())
            if node.getRoleName() in ('list item', 'table row') or classes.intersection({'job-card', 'job-item', 'job-list-item'}):
                nodes = list(self.walk(node))
                titles = [n for n in nodes if n.getRoleName() == 'static' and clean(n.name).casefold() == clean(matches[0].name).casefold()]
                if len(titles) != 1:
                    return 'unknown', []
                labels = {clean(n.name) for n in nodes if n.getRoleName() == 'static'}
                states = labels.intersection({'开放中', '审核中', '审核未通过', '已关闭', '待开放'})
                if len(states) != 1:
                    return 'unknown', []
                state = states.pop()
                return {'开放中': 'published', '审核中': 'pending_review', '审核未通过': 'failed',
                        '已关闭': 'unknown', '待开放': 'unknown'}[state], ['同名职位行状态：' + state]
            if node.getRoleName() in ('document web', 'document frame'):
                break
            node = node.parent
        return 'unknown', []

    def check(self):
        super().check()
        if time.monotonic() >= getattr(self, '_inspection_deadline', float('inf')):
            raise PublicationPause('平台核对等待超时，请稍后重新核对；未执行发布。')

    def trusted_document(self, doc):
        # This long-lived process may still cache the restored tab's about:blank URI.
        doc.clear_cache()
        return super().trusted_document(doc)

    def inspect(self, title):
        if not isinstance(title, str) or not title.strip() or len(title) > 100 or any(ord(c) < 32 for c in title):
            raise PublicationPause('核对岗位名称无效')
        title = title.strip()
        self._inspection_deadline = time.monotonic() + 75
        # Do not cache the restored SPA tree while Chromium is still initializing it.
        for _ in range(20):
            self.check()
            time.sleep(.5)
        from gi.repository import GLib
        for attempt in range(3):
            self.check()
            try:
                return self._inspect(title)
            except GLib.Error:
                # Navigation can destroy an AT-SPI object between reading its role and children.
                # Repeating only this read-only job search cannot submit or edit a position.
                if attempt == 2:
                    raise
                time.sleep(1)

    def _inspect(self, title):
        # A restored browser can expose about:blank before its first navigation.
        deadline = time.monotonic() + 35
        while True:
            try:
                self.assert_origin()
                break
            except PublicationPause:
                self.check()
                if time.monotonic() >= deadline:
                    raise
                time.sleep(.5)
        if self.has_verification():
            return {'state': 'login_required', 'conclusion': 'unknown', 'title': title, 'reason': '保存的登录态已失效，请先重新登录该渠道账号后再核对。', 'evidence': []}
        self.click(self.wait_control(('职位管理',), ('link', 'push button', 'menu item'), timeout=25))
        search = self.wait_control(('搜索职位名称',), ('entry',), timeout=25)
        # The platform's default list must be explicitly scoped to all statuses.
        all_tab = self.wait_control(('全部',), ('static', 'page tab', 'text'))
        parent = all_tab
        selected = False
        for _ in range(3):
            if parent is None:
                break
            attrs = dict(item.split(':', 1) for item in parent.getAttributes() if ':' in item)
            if 'active' in attrs.get('class', '').split() or parent.getState().contains(self.a.STATE_SELECTED):
                selected = True
                break
            parent = parent.parent
        if not selected:
            raise PublicationPause('无法确认职位列表处于全部状态，未采信查询结果')
        self.wait_control(('搜索职位名称',), ('entry',))
        self.fill('搜索职位名称', title)
        self.assert_origin()
        search = self.one(('搜索职位名称',), ('entry',))
        if not search.queryComponent().grabFocus():
            raise PublicationPause('无法聚焦职位搜索框，未执行查询')
        self.assert_origin()
        from Xlib import display, X, XK
        connection = display.Display()
        try:
            key = connection.keysym_to_keycode(XK.string_to_keysym('Return'))
            connection.xtest_fake_input(X.KeyPress, key)
            connection.xtest_fake_input(X.KeyRelease, key)
            connection.sync()
        finally:
            connection.close()
        # Wait past the search debounce and require a stable, non-loading list.
        time.sleep(3)
        deadline = time.monotonic() + 18
        previous = None
        while True:
            self.check()
            try:
                if self.value(self.one(('搜索职位名称',), ('entry',))) != title:
                    raise PublicationPause('平台搜索条件已变化，未采信查询结果')
                nodes = self.nodes()
                labels = [clean(n.name) for n in nodes if n.getRoleName() == 'static' and clean(n.name)]
                loading = any('正在加载' in name for name in labels)
                empty = '暂无数据' in labels
                matches = [n for n in nodes if n.getRoleName() == 'static' and clean(n.name).casefold() == title.casefold()]
                signature = (empty, len(matches), tuple(labels))
                if not loading and signature == previous and (empty or matches):
                    if empty and not matches:
                        return {'state': 'not_found', 'conclusion': 'failed', 'title': title, 'reason': '按本次平台核对规则判定发布失败：BOSS 职位管理的全部状态中搜索该岗位返回暂无数据。此结论不是历史提交失败回执。',
                                'evidence': ['职位管理', '全部', '搜索职位名称：' + title, '暂无数据']}
                    conclusion, evidence = self.row_conclusion(matches)
                    reason = {'published': '当前唯一同名职位显示开放中，平台核对结论为发布成功。',
                              'pending_review': '当前唯一同名职位显示审核中，平台核对结论为审核中。',
                              'failed': '当前唯一同名职位显示审核未通过，平台核对结论为发布失败。',
                              'unknown': '查到同名职位，但无法唯一确认职位行状态，请在动态平台画面中核对。'}[conclusion]
                    return {'state': 'candidates_found', 'conclusion': conclusion, 'title': title,
                            'reason': reason + ' 同名查询结论不回写原提交审计记录。',
                            'evidence': ['职位管理', '全部', '搜索职位名称：' + title, '同名结果：' + str(len(matches))] + evidence}
                previous = None if loading else signature
            except PublicationPause:
                raise
            except Exception:
                previous = None
            if time.monotonic() >= deadline:
                raise PublicationPause('BOSS 职位列表未返回稳定结果，本次核对未完成；未执行发布。')
            time.sleep(1)

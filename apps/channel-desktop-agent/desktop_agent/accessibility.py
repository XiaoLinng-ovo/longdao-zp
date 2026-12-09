"""AT-SPI adapter: bounded, same-document, exact/unique control matching."""
import time
from urllib.parse import urlparse

from .publication import PublicationPause


def clean(value):
    return (value or "").strip().replace("\r\n", "\n")


def control_name(value):
    value = clean(value)
    while value and 0xE000 <= ord(value[0]) <= 0xF8FF:
        value = value[1:].lstrip()
    return value


def enable_accessibility():
    from gi.repository import Gio, GLib
    import pyatspi
    bus = Gio.bus_get_sync(Gio.BusType.SESSION, None)
    for name in ("IsEnabled", "ScreenReaderEnabled"):
        bus.call_sync("org.a11y.Bus", "/org/a11y/bus", "org.freedesktop.DBus.Properties", "Set",
                      GLib.Variant("(ssv)", ("org.a11y.Status", name, GLib.Variant("b", True))),
                      None, Gio.DBusCallFlags.NONE, 3000, None)
    pyatspi.Registry.getDesktop(0)


class BossAccessibility:
    def __init__(self, browser_pid, permitted=lambda: True, paste_text=None):
        import pyatspi
        self.a = pyatspi
        self.pid = browser_pid
        self.permitted = permitted
        self.paste_text = paste_text

    def check(self):
        if not self.permitted():
            raise PublicationPause("桌面会话已到期")

    def walk(self, node):
        queue = [(node, 0)]
        count = 0
        while queue:
            item, depth = queue.pop(0)
            count += 1
            if count > 6000 or depth > 45:
                raise PublicationPause("平台页面结构过于复杂，需人工检查")
            yield item
            try:
                queue.extend((child, depth + 1) for child in item if child is not None)
            except Exception:
                raise PublicationPause("平台页面正在变化，请重试填表") from None

    def document_roots(self, apps):
        # A nested web document is an iframe, not a second browser tab/window.
        roots = []
        queue = [(app, 0) for app in apps]
        count = 0
        while queue:
            node, depth = queue.pop(0)
            count += 1
            if count > 6000 or depth > 45:
                raise PublicationPause("平台页面结构过于复杂，需人工检查")
            if node.getRoleName() in ("document web", "document frame"):
                if node.getState().contains(self.a.STATE_SHOWING):
                    roots.append(node)
                continue
            queue.extend((child, depth + 1) for child in node if child is not None)
        return roots

    def document_node(self):
        self.check()
        from gi.repository import GLib
        context = GLib.MainContext.default()
        for _ in range(100):
            if not context.pending():
                break
            context.iteration(False)
        deadline = time.monotonic() + 20
        while True:
            self.check()
            for _ in range(100):
                if not context.pending():
                    break
                context.iteration(False)
            apps = [app for app in self.a.Registry.getDesktop(0) if app and app.get_process_id() == self.pid]
            docs = self.document_roots(apps)
            if docs:
                break
            if time.monotonic() >= deadline:
                raise PublicationPause("平台页面加载超时，自动填报尚未开始，请重试连接")
            time.sleep(.25)
        if len(docs) != 1:
            raise PublicationPause("无法唯一识别平台页面，请关闭平台多余弹窗后重试")
        return docs[0]

    def trusted_document(self, doc):
        try:
            uri = doc.queryDocument().getAttributeValue("URI")
        except Exception:
            raise PublicationPause("无法确认平台页面来源，已停止自动操作") from None
        parsed = urlparse(uri)
        if parsed.scheme != "https" or parsed.hostname != "www.zhipin.com" or parsed.port not in (None, 443):
            raise PublicationPause("当前不是 BOSS 平台受信任页面，已停止自动操作")
        return doc

    def document(self):
        return self.trusted_document(self.document_node())

    def assert_origin(self):
        self.document()

    def nodes(self):
        root = self.document()
        queue = [(root, 0)]
        result = []
        count = 0
        while queue:
            node, depth = queue.pop(0)
            count += 1
            if count > 6000 or depth > 45:
                raise PublicationPause("平台页面结构过于复杂，需人工检查")
            if node != root and node.getRoleName() in ("document web", "document frame"):
                try:
                    self.trusted_document(node)
                except PublicationPause:
                    # Never match controls rendered by an unrelated embedded site.
                    continue
            if node.getState().contains(self.a.STATE_VISIBLE):
                result.append(node)
            queue.extend((child, depth + 1) for child in node if child is not None)
        return result

    def one(self, values, roles=None, optional=False):
        found = [n for n in self.nodes() if control_name(n.name) in values and (roles is None or n.getRoleName() in roles)]
        if not found and optional:
            return None
        if len(found) != 1:
            raise PublicationPause("平台控件未找到或不唯一：" + "/".join(values))
        return found[0]

    def click(self, node):
        self.document()
        if not node.getState().contains(self.a.STATE_ENABLED):
            raise PublicationPause("平台控件当前不可用")
        try:
            actions = node.queryAction()
            choices = [i for i in range(actions.nActions) if actions.getName(i).lower() in ("click", "press", "activate", "open", "select", "toggle", "check", "uncheck", "jump")]
            if len(choices) != 1 or not actions.doAction(choices[0]):
                raise ValueError()
        except Exception:
            raise PublicationPause("平台控件不支持安全操作，请人工处理") from None
        time.sleep(.25)

    def has_verification(self):
        markers = {"手机号登录", "扫码登录", "验证码登录/注册", "APP扫码登录", "登录/注册",
                   "微信登录/注册", "安全验证", "请完成安全验证", "滑动验证"}
        # Login pages can show several markers at once; they are not unique controls.
        return any(control_name(node.name) in markers and node.getState().contains(self.a.STATE_SHOWING)
                   for node in self.nodes())

    def field(self, label):
        aliases = {"经验": ("经验", "工作经验"), "学历": ("学历", "最低学历")}.get(label, (label,))
        roles = ("entry", "text", "combo box", "list box", "spin button", "check box")
        direct = [n for n in self.nodes() if clean(n.name) in aliases and n.getRoleName() in roles]
        if len(direct) == 1:
            return direct[0]
        # Prefer accessibility label relations; never guess pixel coordinates or sibling indexes.
        labels = [n for n in self.nodes() if clean(n.name).rstrip("：: *") in aliases]
        targets = []
        for node in labels:
            for relation in node.getRelationSet():
                if relation.getRelationType() == self.a.RELATION_LABEL_FOR:
                    targets.extend(relation.getTarget(i) for i in range(relation.getNTargets()))
        if len(targets) != 1:
            raise PublicationPause("无法唯一定位字段：" + label)
        return targets[0]

    def value(self, node):
        if node.getRoleName() in ("combo box", "list box"):
            selected = [child for child in self.walk(node) if child != node and child.getState().contains(self.a.STATE_SELECTED)]
            if len(selected) == 1:
                return clean(selected[0].name)
        try:
            selection = node.querySelection()
            if selection.nSelectedChildren == 1:
                return clean(selection.getSelectedChild(0).name)
        except Exception:
            pass
        try:
            text = node.queryText()
            return clean(text.getText(0, -1))
        except Exception:
            children = [clean(child.name) for child in node if child and clean(child.name)]
            return clean(" ".join(children))

    def fill(self, label, text):
        node = self.field(label)
        self.document()
        try:
            if not node.queryEditableText().setTextContents(text):
                raise ValueError()
        except Exception:
            if not self.paste_text or not node.getState().contains(self.a.STATE_EDITABLE):
                raise PublicationPause("平台字段不支持安全填写：" + label) from None
            if not node.queryComponent().grabFocus():
                raise PublicationPause("无法聚焦平台字段：" + label)
            time.sleep(.1)
            self.document()
            self.paste_text(text, self.permitted)
        time.sleep(.2)
        if self.value(self.field(label)) != clean(text):
            raise PublicationPause("平台字段填写未生效：" + label)

    def select(self, label, text):
        node = self.field(label)
        if self.value(node) == text:
            return
        self.click(node)
        self.document()
        roles = ("menu item", "list item", "option", "radio button")
        options = [n for n in self.walk(node) if clean(n.name) == text and n.getRoleName() in roles
                   and n.getState().contains(self.a.STATE_SHOWING)]
        if not options:
            options = [n for n in self.nodes() if clean(n.name) == text and n.getRoleName() in roles
                       and n.getState().contains(self.a.STATE_SHOWING)]
        if len(options) != 1:
            raise PublicationPause("平台下拉选项未找到或不唯一：" + label)
        option = options[0]
        self.click(option)
        if self.value(self.field(label)) != text:
            raise PublicationPause("平台下拉选项未生效：" + label)

    def open_publication(self):
        if (self.one(("职位名称",), ("entry", "text"), optional=True) is not None
                or self.one(("职位名称",), ("static",), optional=True) is not None):
            return
        self.click(self.wait_control(("职位管理",), ("link", "push button", "menu item")))
        self.click(self.wait_control(("发布岗位", "发布职位"), ("link", "push button")))
        self.wait_control(("职位名称",), ("entry", "text"), fallback_roles=("static",))

    def wait_control(self, values, roles, timeout=12, fallback_roles=None):
        deadline = time.monotonic() + timeout
        while True:
            self.check()
            if self.has_verification():
                raise PublicationPause("请先在平台画面完成登录或验证，再继续填表")
            node = self.one(values, roles, optional=True)
            if node is None and fallback_roles:
                node = self.one(values, fallback_roles, optional=True)
            if node is not None:
                return node
            if time.monotonic() >= deadline:
                raise PublicationPause("等待平台页面超时：" + "/".join(values))
            time.sleep(.3)

    def salary(self, minimum, maximum, months):
        self.select("最低薪资", f"{minimum}K")
        self.select("最高薪资", f"{maximum}K")
        self.select("薪资月数", f"{months}薪")

    def address(self, text):
        # Choose an existing registered address, never silently create one.
        self.select("工作地址", text)

    def read_fields(self):
        names = ("招聘类型", "职位名称", "职位描述", "经验", "学历", "最低薪资", "最高薪资", "薪资月数", "工作地址")
        known = {*names, "工作经验", "最低学历", "招聘者", "公司名称", "电话交换助手", "开启电话交换助手", "职位类型"}
        for node in self.nodes():
            if (node.getRoleName() in ("entry", "combo box", "list box", "spin button", "check box", "radio button")
                    or node.getState().contains(self.a.STATE_EDITABLE)):
                label = clean(node.name).rstrip("：: *")
                if not label:
                    related = [r.getTarget(i).name for r in node.getRelationSet()
                               if r.getRelationType() == self.a.RELATION_LABELLED_BY for i in range(r.getNTargets())]
                    label = clean(" ".join(related)).rstrip("：: *")
                if label not in known:
                    raise PublicationPause("平台存在尚未适配的输入项，请人工核对后完善适配")
        result = {name: self.value(self.field(name)) for name in names}
        optional = self.one(("职位类型",), ("entry", "text", "combo box", "list box"), optional=True)
        if optional is not None:
            result["职位类型"] = self.value(optional)
        return result

    def identity(self):
        # These must be platform-rendered values, not extra user identity forms.
        result = {name: self.value(self.field(name)) for name in ("招聘者", "公司名称")}
        if not all(result.values()):
            raise PublicationPause("平台账号或公司无法回读，请人工核对平台页面")
        return result

    def assistant(self):
        return self.one(("电话交换助手", "开启电话交换助手"), ("check box",), optional=True)

    def assistant_state(self):
        node = self.assistant()
        if node is None:
            # Absence is only a skip when a visible platform denial is present.
            return "unavailable" if self.denial() else "unknown"
        return "enabled" if node.getState().contains(self.a.STATE_CHECKED) else "disabled"

    def denial(self):
        return self.one(("暂无权限", "无权限", "开通权益", "开通VIP", "立即购买", "立即开通"), optional=True) is not None

    def enable_assistant(self):
        state = self.assistant_state()
        if state == "enabled":
            return state
        node = self.assistant()
        if self.denial() or (node and not node.getState().contains(self.a.STATE_ENABLED)):
            return "unavailable"
        if node is None:
            raise PublicationPause("平台未显示电话交换助手及权益状态")
        self.click(node)
        if self.denial():
            # Close only an explicit cancel control, never a purchase action.
            cancel = self.one(("取消", "暂不开通"), ("push button",), optional=True)
            if cancel:
                self.click(cancel)
            self.disable_assistant()
            return "unavailable"
        if self.assistant_state() != "enabled":
            raise PublicationPause("电话交换助手勾选未生效")
        return "enabled"

    def disable_assistant(self):
        if self.assistant_state() == "enabled":
            self.click(self.assistant())
        if self.assistant_state() == "enabled":
            raise PublicationPause("无法取消电话交换助手")

    def publish_button(self):
        return self.one(("发布", "确认发布"), ("push button",))

    def assert_submit_ready(self):
        self.assert_origin()
        prompts = [n for n in self.nodes() if n.getRoleName() in ("dialog", "alert")
                   and n.getState().contains(self.a.STATE_SHOWING)]
        if prompts or self.has_verification():
            raise PublicationPause("平台存在权益、付费或验证提示，已停止发布")
        node = self.publish_button()
        if not node.getState().contains(self.a.STATE_ENABLED):
            raise PublicationPause("平台发布按钮当前不可用，请检查必填项")
        if self.result_marker() is not None:
            raise PublicationPause("平台已显示发布结果，请先核对，勿重复提交")

    def submit_once(self):
        self.click(self.publish_button())

    def result(self):
        # No inferred success from a navigation, missing button, or transport response.
        for _ in range(12):
            self.assert_origin()
            state = self.result_marker()
            if state:
                return state
            time.sleep(.4)
        return "unknown"

    def result_marker(self):
        # Ignore matching words in a JD, title or other editable page content.
        regions = [n for n in self.nodes() if n.getRoleName() in ("status bar", "alert", "dialog")]
        for region in regions:
            names = {clean(n.name) for n in self.walk(region)}
            if "发布成功" in names:
                return "submitted"
            if "职位审核中" in names:
                return "pending_review"
        return None

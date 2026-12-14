"""Interactive owner of one persistent account browser."""
from contextlib import contextmanager
import json
from pathlib import Path
from queue import Empty, SimpleQueue
import sys
from threading import Thread
from uuid import uuid4

from ..profile import export_profile
from ..protocol import AgentError
from ..session import DesktopSession, Purpose
from .account_profile import account_profile
from .account_store import AccountStore
from .local_profile import save_archive
from .windows_runner import WindowsPlaywrightRunner


class Workbench:
    def __init__(self, runner, *, record_result=None):
        self.runner = runner
        self.record_result = record_result
        self.backup_requested = False
        self.identity = None
        self.assignment = {k: str(uuid4()) for k in ('organizationId', 'ownerUserId', 'connectionId')}

    def track(self, operation, *, verifies=False):
        try:
            result = operation()
        except AgentError as error:
            self.identity = None
            if self.record_result is not None:
                self.record_result(ok=False, error=error.code)
            raise
        if verifies and self.record_result is not None:
            self.record_result(ok=True)
        return result

    def verify(self, *, attempts=1):
        def check():
            for attempt in range(attempts):
                try:
                    return self.runner.verify_login()['loginFeedback']['reason']
                except AgentError as error:
                    if error.code != 'DESKTOP_LOGIN_NOT_VERIFIED' or attempt == attempts - 1:
                        raise
                    self.runner.page.wait_for_timeout(500)

        return self.track(check, verifies=True)

    def command(self, line):
        name, _, argument = line.strip().partition(' ')
        argument = argument.strip()
        if name in ('login', 'recruiter', 'general-login') and not argument:
            self.identity = None
            self.track(self.runner.open_login if name == 'general-login' else self.runner.open_recruiter)
            return '请在独立浏览器窗口完成 BOSS 页面要求的登录，然后运行 verify。'
        if name == 'status' and not argument:
            return self.runner.page_state()
        if name == 'verify' and not argument:
            return self.verify()
        if name == 'bind':
            recruiter, separator, company = (v.strip() for v in argument.partition('|'))
            if not separator or '|' in company or any(not v or len(v) > 128 or any(ord(c) < 32 for c in v)
                                                      for v in (recruiter, company)):
                raise AgentError('BOSS_BIND_INPUT_INVALID')
            self.identity = None
            self.verify()
            self.identity = {'招聘者': recruiter, '公司名称': company}
            return '已记录本次人工核对。职位预填会先回读招聘者及公司；这不是平台身份绑定。'
        if name == 'screenshot' and not argument:
            image, _, _ = self.runner.capture()
            path = self.runner.profile.parent / f'login-{uuid4().hex}.jpg'
            with path.open('xb') as output:
                output.write(image)
            return f'登录截图：{path}（可能包含有效二维码，不要分享）'
        if name in ('prepare', 'inspect') and argument:
            return self.job(name, argument)
        raise AgentError('BOSS_COMMAND_INVALID')

    def require_confirmed_login(self):
        self.verify()
        if self.identity is None:
            raise AgentError('BOSS_ACCOUNT_CONFIRMATION_REQUIRED')

    def job(self, name, argument):
        self.require_confirmed_login()
        if name == 'prepare':
            with Path(argument.strip('"')).open('rb') as source:
                data = source.read(65537)
            if len(data) > 65536:
                raise AgentError('BOSS_DRAFT_TOO_LARGE')
            command = {'kind': 'prepare', 'content': json.loads(data.decode('utf-8-sig'))}
        else:
            command = {'kind': 'inspect', 'title': argument}
        purpose = Purpose.PUBLICATION if name == 'prepare' else Purpose.INSPECTION
        assigned = dict(self.assignment, sessionId=str(uuid4()), provider='boss', generation=1)
        with self.runner.operation(purpose):
            session = DesktopSession(assigned, self.runner, purpose=purpose, owns_backend=False,
                                     expected_identity=self.identity if name == 'prepare' else None)
            try:
                result = session.handle({'id': 1, 'method': 'publication', 'binding': assigned, 'command': command})
                if name == 'prepare' and result.get('state') == 'awaiting_confirmation':
                    return {'state': 'prepared_only', 'snapshot': result['snapshot']}
                return result
            finally:
                session.close()


def _receive(lines):
    try:
        for line in sys.stdin:
            lines.put(line.strip())
    finally:
        lines.put(None)


def _report(error):
    print(error.code if isinstance(error, AgentError) else 'BOSS_LOCAL_INPUT_FAILED', flush=True)
    if isinstance(error, AgentError) and error.code == 'BOSS_PAGE_BLANK':
        print('BOSS 页面为空；未核验、截图或操作职位。可在同一窗口重试 login。', flush=True)


@contextmanager
def account_browser(store, key, *, recover=False):
    with account_profile(key, recover=recover, authorize=store.require_enabled) as lease:
        def record(**result):
            store.mark_result(key, **result)

        try:
            runner = WindowsPlaywrightRunner.start_account(lease)
        except AgentError as error:
            record(ok=False, error=error.code)
            raise
        try:
            store.mark_used(key)
            workbench = Workbench(runner, record_result=record)
            yield workbench
        finally:
            try:
                if not runner.close() or not runner.normal_exit:
                    raise AgentError('BOSS_ACCOUNT_RECOVERY_REQUIRED')
                lease.confirm_stopped()
            except AgentError as error:
                record(ok=False, error=error.code)
                raise
        if workbench.backup_requested:
            _backup(runner)


def serve(key, *, recover=False, open_login=False, recruiter_entry=True):
    if not sys.stdin.isatty():
        raise AgentError('BOSS_INTERACTIVE_TERMINAL_REQUIRED')
    store = AccountStore()
    with account_browser(store, key, recover=recover) as workbench:
        runner = workbench.runner
        if open_login:
            try:
                print(workbench.command('login' if recruiter_entry else 'general-login'), flush=True)
            except AgentError as error:
                _report(error)
        state = runner.page_state()
        print(f'账号环境：{key}；当前页面：{state}', flush=True)
        if state == 'page_blank' and not open_login:
            print('输入 login 打开 BOSS 登录入口，或在已打开的招聘页运行 verify。', flush=True)
        print('命令：status / login / general-login / verify / bind 招聘者|公司 / screenshot / prepare JSON路径 / inspect 职位名称 / backup-and-exit / exit', flush=True)
        lines = SimpleQueue()
        Thread(target=_receive, args=(lines,), daemon=True).start()
        previous_state = state
        while runner.is_alive():
            try:
                line = lines.get_nowait()
            except Empty:
                if not runner.wait_for_input():
                    break
                state = runner.page_state()
                if state != previous_state and state in ('page_blank', 'page_untrusted'):
                    workbench.identity = None
                    error = AgentError('BOSS_PAGE_BLANK' if state == 'page_blank' else 'BOSS_PAGE_UNTRUSTED')
                    workbench.record_result(ok=False, error=error.code)
                    _report(error)
                previous_state = state
                continue
            if line is None or line == 'exit':
                break
            if not line:
                continue
            try:
                if line == 'backup-and-exit':
                    workbench.require_confirmed_login()
                    workbench.backup_requested = True
                    break
                result = workbench.command(line)
                print(result if isinstance(result, str) else json.dumps(result, ensure_ascii=False, indent=2), flush=True)
            except (AgentError, OSError, ValueError) as error:
                _report(error)


def _backup(runner):
    if not runner.profile_ready:
        raise AgentError('DESKTOP_PROFILE_SHUTDOWN_UNCLEAN')
    target = runner.profile.parent / f'backup-{uuid4().hex}.dpapi'
    save_archive(export_profile(runner.profile), target=target)
    print(f'备份已按当前 Windows 用户加密：{target}', flush=True)

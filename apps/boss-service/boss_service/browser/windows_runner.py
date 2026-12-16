"""Thread-owned Windows Chromium context; never attaches to another browser."""
from contextlib import contextmanager
import os
from pathlib import Path
import shutil
import tempfile
import threading
from time import monotonic
from urllib.parse import urlsplit

from ..ports import LOGIN_URL, RECRUITER_URL
from ..profile import _is_reparse_point, restore_profile
from ..protocol import AgentError, WIDTH, HEIGHT
from ..session import Purpose
from .dom_surface import PlaywrightSurface
from .network_policy import allowed_resource, trusted_document

PREFIX = 'smartrecruit-boss-profile-'


def local_data_root():
    root = Path(os.environ['LOCALAPPDATA']) / 'SmartRecruit-Boss'
    root.mkdir(exist_ok=True, mode=0o700)
    if _is_reparse_point(root) or not root.is_dir():
        raise AgentError('BOSS_PROFILE_PATH_INVALID')
    return root.resolve()


LOGIN_REGION = ('.login-register-container,.login-register,.login-container,.login-box,'
                '.sign-wrap,.sign-form,.verify-wrap,.geetest_panel,.geetest_holder,[data-boss-login]')
BLOCKED_TARGET = ('.publish-edit-form-row,.publish-form,[data-publication],'
                  'button.btn-v2.btn-sure-v2,[target=_blank],iframe')
LOGIN_PATH = r'''([region,blocked]) => {
  const visible = el => !!el?.getClientRects().length && getComputedStyle(el).visibility === 'visible';
  if ([...document.querySelectorAll(blocked)].some(el => el.tagName !== 'IFRAME' &&
      !el.matches('[target=_blank]') && visible(el))) return false;
  const labels = [...document.querySelectorAll('a,button,[role=link],[role=button],[role=menuitem]')]
    .filter(visible).map(el => (el.innerText || '').replace(/^[\s\uE000-\uF8FF]+/, '').trim());
  return !labels.includes('职位管理') && [...document.querySelectorAll(region)].some(visible);
}'''
LOGIN_CONTROLS = r'''region => {
  const visible = el => !!el?.getClientRects().length && getComputedStyle(el).visibility === 'visible';
  const regions = [...document.querySelectorAll(region)].filter(visible);
  return regions.some(el => {
    const text = el.innerText || '';
    const input = label => [...el.querySelectorAll('input')].some(field => visible(field) &&
      [field.placeholder, field.getAttribute('aria-label')].includes(label));
    const qr = /扫码登录/.test(text) && [...el.querySelectorAll('img')].some(image =>
      visible(image) && image.complete && image.naturalWidth > 0 && image.width >= 80 && image.height >= 80);
    return (qr && !/重新刷新二维码|二维码已失效|二维码已过期/.test(text)) ||
      (input('手机号') && input('短信验证码') && /登录\s*[/／]\s*注册/.test(text));
  });
}'''
JOB_LIST_PATH = '/web/chat/job/list'
TARGET_ALLOWED = r'''(element, [region,blocked,editable]) => {
  if (!element?.isConnected || !element.closest(region) || element.closest(blocked) ||
      !element.getClientRects().length || getComputedStyle(element).visibility !== 'visible') return false;
  if (editable) return element.matches('input:not([type=password]),textarea,[contenteditable=true]') &&
    !element.readOnly && !element.disabled;
  return true;
}'''


class WindowsPlaywrightRunner:
    def __init__(self, profile, context, playwright, purpose, *, persistent=False):
        self.profile = profile
        self.context, self.playwright = context, playwright
        self.purpose = Purpose(purpose)
        self.persistent = persistent
        self.operation_active = False
        self.normal_exit = False
        self.owner = threading.get_ident()
        self.profile_ready = self.closed = self.shutdown_started = self.graceful = self.driver_stopped = False
        self.interrupted = self.popup_seen = self.redirect_escape = False
        self.processes = set()
        self.page = context.pages[0] if context.pages else context.new_page()
        self.page.on('crash', self._interrupted)
        self.page.on('close', self._interrupted)
        self.context.on('close', self._interrupted)
        self.context.on('page', self._popup)
        self.surface = PlaywrightSurface(self.trusted_page, self._surface_target)
        self.navigation_count = 0
        self.page.on('framenavigated', self._navigated)
        self.context.set_default_timeout(5000)
        self._remember_processes()
        if not self.processes:
            raise AgentError('BOSS_BROWSER_PROCESS_UNCONFIRMED')

    @classmethod
    def start(cls, *, purpose=Purpose.LOGIN, profile_archive=None, headless=False, channel='chromium'):
        return cls._start(purpose, profile_archive, headless, channel, fixture=None)

    @classmethod
    def start_account(cls, lease):
        """Caller holds the account lease for the full execution and shutdown."""
        if not lease.active:
            raise AgentError('BOSS_ACCOUNT_RECOVERY_REQUIRED')
        from .native_login import installed_chrome

        return cls._start(Purpose.LOGIN, None, False, 'chrome', fixture=None, account_path=lease.profile,
                          executable_path=installed_chrome())

    @classmethod
    def start_fixture(cls, fixture_path, *, purpose=Purpose.LOGIN, profile_archive=None, headless=True,
                      account_path=None):
        """Offline-only browser harness; every request is fulfilled from one local HTML file."""
        path = Path(fixture_path).resolve(strict=True)
        if path.suffix.casefold() != '.html' or path.stat().st_size > 2 * 1024 * 1024:
            raise AgentError('BOSS_FIXTURE_INVALID')
        html = path.read_text(encoding='utf-8')

        def fulfill(route):
            route.fulfill(status=200, content_type='text/html; charset=utf-8', body=html)

        return cls._start(purpose, profile_archive, headless, 'chromium', fixture=fulfill,
                          account_path=account_path)

    @classmethod
    def _start(cls, purpose, profile_archive, headless, channel, *, fixture, account_path=None,
               executable_path=None):
        if os.name != 'nt':
            raise AgentError('BOSS_WINDOWS_REQUIRED')
        purpose = Purpose(purpose)
        if purpose is not Purpose.LOGIN and profile_archive is None:
            raise AgentError('BOSS_PROFILE_REQUIRED')
        if channel not in ('chromium', 'chrome', 'msedge'):
            raise AgentError('BOSS_BROWSER_CHANNEL_INVALID')
        try:
            import psutil  # noqa: F401 - check before creating work directory
            from playwright.sync_api import sync_playwright
        except ImportError:
            raise AgentError('BOSS_WINDOWS_DEPENDENCIES_MISSING') from None
        root = local_data_root()
        persistent = account_path is not None
        if persistent:
            from .account_profile import PROFILE_NAME, account_key
            profile = Path(account_path)
            if (purpose is not Purpose.LOGIN or profile_archive is not None or not profile.is_dir()
                    or profile.resolve() != profile or _is_reparse_point(profile)
                    or profile.name != PROFILE_NAME or profile.parent.parent != root / 'accounts'):
                raise AgentError('BOSS_PROFILE_PATH_INVALID')
            account_key(profile.parent.name)
            if cls.profile_processes(profile):
                raise AgentError('BOSS_ACCOUNT_RECOVERY_REQUIRED')
        else:
            profile = Path(tempfile.mkdtemp(prefix=PREFIX, dir=root)).resolve()
        context = playwright = runner = None
        launch_attempted = False
        try:
            if profile_archive is not None:
                restore_profile(profile, profile_archive)
            playwright = sync_playwright().start()
            options = dict(headless=headless, viewport={'width': WIDTH, 'height': HEIGHT},
                           device_scale_factor=1, accept_downloads=False, service_workers='block',
                           chromium_sandbox=True, timeout=30000)
            if fixture is not None:
                # Test requests are fulfilled locally; any missed request cannot reach the site.
                options['args'] = ['--host-resolver-rules=MAP * ~NOTFOUND']
            if executable_path is not None:
                options['executable_path'] = str(executable_path)
            elif channel != 'chromium':
                options['channel'] = channel
            launch_attempted = True
            context = playwright.chromium.launch_persistent_context(str(profile), **options)
            runner = cls(profile, context, playwright, purpose, persistent=persistent)
            runner.install_policy(fixture)
            if not persistent:
                runner.open_login()
            return runner
        except Exception as error:
            try:
                if runner is not None:
                    if not runner.close():
                        raise AgentError('BOSS_BROWSER_START_CLEANUP_UNCONFIRMED')
                    runner.cleanup()
                else:
                    # If launch attempted but never handed us a context, keep the directory:
                    # there is no positive shutdown proof for a possibly partial launch.
                    processes = cls.profile_processes(profile) if launch_attempted else set()
                    if context is not None:
                        context.close()
                    if playwright is not None:
                        playwright.stop()
                    if launch_attempted and not cls._exited(profile, processes):
                        raise AgentError('BOSS_BROWSER_START_CLEANUP_UNCONFIRMED')
                    if not persistent and (not launch_attempted or context is not None):
                        cls._remove_created_profile(profile)
            except Exception:
                raise AgentError('BOSS_BROWSER_START_CLEANUP_UNCONFIRMED') from None
            if isinstance(error, AgentError):
                raise
            raise AgentError('BOSS_BROWSER_START_FAILED') from None

    @staticmethod
    def profile_processes(profile):
        import psutil
        marker = ('--user-data-dir=' + str(profile)).casefold()
        result = set()
        for process in psutil.process_iter(['cmdline']):
            try:
                if any(arg.casefold() == marker for arg in (process.info['cmdline'] or [])):
                    result.add(process)
                    result.update(process.children(recursive=True))
            except (psutil.NoSuchProcess, psutil.AccessDenied):
                continue
        return result

    def _remember_processes(self):
        self.processes.update(self.profile_processes(self.profile))

    @classmethod
    def _exited(cls, profile, processes):
        import psutil
        _, live = psutil.wait_procs(processes, timeout=5)
        return not live and not cls.profile_processes(profile)

    def _interrupted(self, *_):
        if not self.shutdown_started:
            self.interrupted = True

    def _navigated(self, frame):
        if frame == self.page.main_frame:
            self.navigation_count += 1

    def _popup(self, page):
        self.popup_seen = True
        try:
            page.close()
        except Exception:
            pass

    def install_policy(self, fixture):
        def observe(request):
            # Routing sees the first request only; never trust an escaped redirect.
            if request.redirected_from is not None and not (
                    trusted_document(request.url) if request.is_navigation_request() else allowed_resource(request.url)):
                self.redirect_escape = True

        self.context.on('request', observe)

        def route(request_route):
            request = request_route.request
            permitted = trusted_document(request.url) if request.is_navigation_request() else allowed_resource(request.url)
            if not permitted:
                if request.is_navigation_request():
                    try:
                        if request.frame == self.page.main_frame:
                            self.redirect_escape = True
                    except Exception:
                        self.redirect_escape = True
                request_route.abort()
            elif fixture is not None:
                fixture(request_route)
            else:
                request_route.continue_()
        self.context.route('**/*', route)

        def websocket(socket):
            if fixture is None and allowed_resource(socket.url, websocket=True):
                socket.connect_to_server()
            else:
                socket.close()
        self.context.route_web_socket('**/*', websocket)
        self.page.on('download', lambda download: download.cancel())

    def _check_owner(self):
        if threading.get_ident() != self.owner:
            raise AgentError('BOSS_BROWSER_WRONG_THREAD')

    def page_state(self):
        self._check_owner()
        if not self.is_alive():
            return 'browser_closed'
        if self.popup_seen or self.redirect_escape or self.context.pages != [self.page]:
            return 'page_untrusted'
        if self.page.url == 'about:blank':
            return 'page_blank'
        return 'trusted' if trusted_document(self.page.url) else 'page_untrusted'

    def trusted_page(self):
        state = self.page_state()
        if state != 'trusted':
            raise AgentError({'page_blank': 'BOSS_PAGE_BLANK', 'page_untrusted': 'BOSS_PAGE_UNTRUSTED',
                              'browser_closed': 'BOSS_BROWSER_CLOSED'}[state])
        return self.page

    def open_login(self):
        self._open_boss_entry(LOGIN_URL)

    def open_recruiter(self):
        self._open_boss_entry(RECRUITER_URL)

    def open_job_management(self, *, timeout=15):
        """Use the visible recruiter sidebar to open the job list page."""
        from playwright.sync_api import Error

        page = self.trusted_page()
        if urlsplit(page.url).path.rstrip('/') == JOB_LIST_PATH:
            return page.url

        links = page.locator('.menu-list a:visible')
        by_href = page.locator(f'.menu-list a[href*="{JOB_LIST_PATH}"]:visible')
        by_label = links.filter(has_text='职位管理')
        deadline = monotonic() + timeout
        while monotonic() < deadline:
            self.trusted_page()
            candidates = by_href if by_href.count() else by_label
            count = candidates.count()
            if count > 1:
                raise AgentError('BOSS_JOB_MANAGEMENT_MENU_NOT_UNIQUE')
            if count == 1:
                try:
                    candidates.click(timeout=min(5000, max(1, (deadline - monotonic()) * 1000)))
                except Error:
                    self.trusted_page()
                    raise AgentError('BOSS_JOB_MANAGEMENT_MENU_CLICK_FAILED') from None
                break
            page.wait_for_timeout(100)
        else:
            self.trusted_page()
            raise AgentError('BOSS_JOB_MANAGEMENT_MENU_NOT_FOUND')

        while True:
            self.trusted_page()
            if urlsplit(page.url).path.rstrip('/') == JOB_LIST_PATH:
                return page.url
            if monotonic() >= deadline:
                raise AgentError('BOSS_JOB_MANAGEMENT_NAVIGATION_TIMEOUT')
            page.wait_for_timeout(150)

    def read_job_rows(self, *, timeout=16):
        """Read only the visible job rows from the recruiter job-list document."""
        from playwright.sync_api import Error

        page = self.trusted_page()
        deadline = monotonic() + timeout
        while True:
            self.trusted_page()
            if urlsplit(page.url).path.rstrip('/') != JOB_LIST_PATH:
                raise AgentError('BOSS_JOB_MANAGEMENT_PAGE_REQUIRED')
            generation = self.navigation_count
            for frame in page.frames:
                if not trusted_document(frame.url):
                    continue
                try:
                    result = frame.evaluate(r'''() => {
                      const norm = value => (value || '').replace(/\s+/g, ' ').trim();
                      const visible = el => !!el?.getClientRects().length &&
                        getComputedStyle(el).visibility === 'visible';
                      const rows = [...document.querySelectorAll('.job-jobInfo-warp')].filter(visible);
                      const total = [...document.querySelectorAll('.total-num')].find(visible);
                      const jobs = rows.map(row => {
                        const nums = [...row.querySelectorAll('.job-about-num-wrapper .inner-box .num')]
                          .map(node => norm(node.textContent));
                        return {
                          id: norm(row.getAttribute('data-id')),
                          title: norm(row.querySelector('.job-title a')?.textContent),
                          label: norm(row.querySelector('.job-title .label-common')?.textContent),
                          status: norm(row.querySelector('.job-status-wrapper .status-box')?.textContent),
                          meta: [...row.querySelectorAll('.job-main-info-wrapper .info-labels span')]
                            .map(node => norm(node.textContent)).filter(Boolean),
                          viewed: nums[0] || '0', chatted: nums[1] || '0', interested: nums[2] || '0'
                        };
                      });
                      return {
                        rows: rows.length,
                        total: norm(total?.textContent),
                        jobs,
                        frameUrl: location.href
                      };
                    }''')
                except Error:
                    continue
                self.trusted_page()
                if generation != self.navigation_count:
                    break
                ready = all(job['title'] for job in result['jobs']) if result['rows'] else (
                    result['total'] in ('0', '共0个职位', '共 0 个职位'))
                if ready:
                    return {'url': page.url, **result}
            if monotonic() >= deadline:
                raise AgentError('BOSS_JOB_LIST_NOT_READY')
            page.wait_for_timeout(250)

    def read_job_rows_stable(self, *, timeout=16, stable_for=20):
        def signature(result):
            return (result['url'], result['frameUrl'], result['total'], result['rows'],
                    tuple((job['id'], job['title'], job['status']) for job in result['jobs']))

        result = self.read_job_rows(timeout=timeout)
        expected = signature(result)
        generation = self.navigation_count
        deadline = monotonic() + stable_for
        while True:
            self.trusted_page()
            if self.navigation_count != generation:
                raise AgentError('BOSS_JOB_LIST_NOT_STABLE')
            try:
                current = self.read_job_rows(timeout=0)
            except AgentError as error:
                if error.code in ('BOSS_JOB_LIST_NOT_READY', 'BOSS_JOB_MANAGEMENT_PAGE_REQUIRED'):
                    raise AgentError('BOSS_JOB_LIST_NOT_STABLE') from None
                raise
            if self.navigation_count != generation or signature(current) != expected:
                raise AgentError('BOSS_JOB_LIST_NOT_STABLE')
            remaining = deadline - monotonic()
            if remaining <= 0:
                return result
            self.page.wait_for_timeout(min(500, remaining * 1000))

    def wait_for_login_entry(self, *, timeout=15, stable_for=6):
        """An HTTP response or a momentary login view is not a usable entry."""
        from playwright.sync_api import Error

        deadline = monotonic() + timeout
        stable_since = candidate = None
        while True:
            state = self.page_state()
            if state in ('page_untrusted', 'browser_closed'):
                self.trusted_page()
            observed = None
            if state == 'trusted':
                generation = self.navigation_count
                try:
                    if self.verify_login().get('loginVerified') is True:
                        observed = 'authenticated'
                except AgentError as error:
                    if error.code != 'DESKTOP_LOGIN_NOT_VERIFIED':
                        raise
                    try:
                        page = self._login_page()
                        if page.evaluate(LOGIN_CONTROLS, LOGIN_REGION):
                            observed = 'login_controls_ready'
                    except AgentError as error:
                        if error.code not in ('DESKTOP_LOGIN_INPUT_FORBIDDEN', 'BOSS_PAGE_BLANK'):
                            raise
                    except Error:
                        pass  # The document can be replaced during evaluation.
                if generation != self.navigation_count:
                    observed = None
            now = monotonic()
            key = (observed, self.navigation_count)
            if observed is None or key != candidate:
                stable_since = now
                candidate = key
            if observed is not None and now - stable_since >= stable_for:
                return observed
            if now >= deadline:
                raise AgentError('BOSS_LOGIN_ENTRY_NOT_READY')
            if not self.wait_for_input():
                raise AgentError('BOSS_BROWSER_CLOSED')

    def _open_boss_entry(self, url):
        if self.page_state() not in ('page_blank', 'trusted'):
            self.trusted_page()  # Raise the specific error without navigating an escaped page.
        try:
            self.page.goto(url, wait_until='domcontentloaded', timeout=30000)
        except Exception:
            state = self.page_state()
            if state in ('page_untrusted', 'browser_closed'):
                self.trusted_page()
            raise AgentError('BOSS_LOGIN_NAVIGATION_FAILED') from None
        self.trusted_page()

    @contextmanager
    def operation(self, purpose):
        self.trusted_page()
        if not self.persistent or self.operation_active:
            raise AgentError('BOSS_ACCOUNT_OPERATION_BUSY')
        self.purpose = Purpose(purpose)
        self.operation_active = True
        try:
            yield self
        finally:
            self.purpose = Purpose.LOGIN
            self.operation_active = False

    def is_alive(self):
        self._check_owner()
        return not (self.closed or self.interrupted or self.shutdown_started or self.page.is_closed())

    def wait_for_input(self):
        self._check_owner()
        if not self.is_alive():
            return False
        try:
            self.page.wait_for_timeout(250)
            return self.is_alive()
        except Exception:
            self.interrupted = True
            return False

    def _login_page(self):
        page = self.trusted_page()
        path = urlsplit(page.url).path.rstrip('/')
        try:
            allowed = (self.purpose is Purpose.LOGIN and path == '/web/user'
                       and all(frame.url in ('about:blank', 'about:srcdoc') or trusted_document(frame.url)
                               for frame in page.frames)
                       and page.evaluate(LOGIN_PATH, [LOGIN_REGION, BLOCKED_TARGET]))
        except Exception:
            allowed = False
        if not allowed:
            raise AgentError('DESKTOP_LOGIN_INPUT_FORBIDDEN')
        return page

    def capture(self):
        page = self._login_page()
        # Screenshot only the bounded viewport of the known login surface. Discard
        # bytes if the document navigated or switched to recruiter UI during capture.
        url = page.url
        image = page.screenshot(type='jpeg', quality=65, timeout=5000,
                                style=f'''* {{ visibility: hidden !important; }}
                                  :is({LOGIN_REGION}), :is({LOGIN_REGION}) * {{ visibility: revert !important; }}
                                  iframe, :is({LOGIN_REGION}) iframe {{ visibility: hidden !important; }}''')
        if self._login_page().url != url:
            raise AgentError('BOSS_PAGE_UNTRUSTED')
        return image, WIDTH, HEIGHT

    def _surface_target(self, element, frame, operation):
        if self.purpose is Purpose.LOGIN:
            page = self._login_page()
            return frame == page.main_frame and element.evaluate(
                TARGET_ALLOWED, [LOGIN_REGION, BLOCKED_TARGET, operation in ('fill', 'focus')]) is True
        if self.purpose is Purpose.INSPECTION:
            return element.evaluate('''(el, [op, blocked]) => {
              if (!el.isConnected || el.closest(blocked) || !el.getClientRects().length ||
                  getComputedStyle(el).visibility !== 'visible') return false;
              if (op === 'click') return el.innerText?.trim() === '职位管理' &&
                el.matches('a,[role=link]');
              return el.matches('input,textarea') && !el.disabled && !el.readOnly &&
                     [el.placeholder,el.getAttribute('aria-label')].includes('搜索职位名称');
            }''', [operation, BLOCKED_TARGET]) is True
        return False

    def login_input_allowed(self, action):
        page = self._login_page()
        kind = action['kind']
        if kind == 'refresh' or (kind == 'pointer' and action['phase'] == 'cancel'):
            return True
        if kind in ('text', 'key'):
            if kind == 'key' and action['key'] in ('Tab', 'Escape'):
                return True
            handle = page.evaluate_handle('() => document.activeElement')
            return self._allowed_handle(handle, kind == 'text')
        if kind in ('click', 'drag', 'pointer'):
            return all(self._allowed_handle(page.evaluate_handle('(p) => document.elementFromPoint(p.x,p.y)', point))
                       for point in action.get('points', [action]))
        return False

    @staticmethod
    def _allowed_handle(handle, editable=False):
        try:
            return handle.evaluate(TARGET_ALLOWED, [LOGIN_REGION, BLOCKED_TARGET, editable]) is True
        finally:
            handle.dispose()

    def act(self, action, permitted):
        self._check_owner()
        kind = action['kind']
        if kind == 'pointer' and action['phase'] == 'cancel':
            self.page.mouse.up()
            return
        if not permitted() or not self.login_input_allowed(action):
            raise AgentError('DESKTOP_LOGIN_INPUT_FORBIDDEN')
        page = self._login_page()
        if kind == 'click':
            page.mouse.click(action['x'], action['y'])
        elif kind == 'key':
            page.keyboard.press(action['key'])
        elif kind == 'text':
            page.keyboard.insert_text(action['text'])
        elif kind == 'refresh':
            page.reload(wait_until='domcontentloaded', timeout=15000)
        elif kind == 'pointer':
            page.mouse.move(action['x'], action['y'])
            if action['phase'] == 'down':
                page.mouse.down()
            elif action['phase'] == 'up':
                page.mouse.up()
        elif kind == 'drag':
            start = action['points'][0]
            page.mouse.move(start['x'], start['y'])
            page.mouse.down()
            try:
                for point in action['points'][1:]:
                    if not permitted() or not self.login_input_allowed({'kind': 'click', **point}):
                        raise AgentError('DESKTOP_LOGIN_INPUT_FORBIDDEN')
                    page.mouse.move(point['x'], point['y'])
            finally:
                page.mouse.up()

    def paste_text(self, text, permitted):
        if not permitted() or self.purpose is not Purpose.LOGIN or not self.login_input_allowed({'kind': 'text'}):
            raise AgentError('DESKTOP_LOGIN_INPUT_FORBIDDEN')
        self._login_page().keyboard.insert_text(text)

    def _surface_for(self, purpose):
        if self.purpose is not purpose:
            raise AgentError('DESKTOP_SESSION_PURPOSE_INVALID')
        self.trusted_page()
        return self.surface

    def login_surface(self):
        return self._surface_for(Purpose.LOGIN)

    def inspection_surface(self):
        return self._surface_for(Purpose.INSPECTION)

    def publication_context(self):
        if self.purpose is not Purpose.PUBLICATION:
            raise AgentError('DESKTOP_SESSION_PURPOSE_INVALID')
        self.trusted_page()
        return self.context

    def publication_permitted(self):
        self.trusted_page()
        return True

    def verify_login(self):
        if self.purpose is not Purpose.LOGIN:
            raise AgentError('DESKTOP_SESSION_PURPOSE_INVALID')
        from ..sms_login import BossSmsLogin
        feedback = BossSmsLogin(self.login_surface()).guided({'kind': 'verify_login'})
        self.trusted_page()
        if feedback.get('loginVerified') is not True:
            raise AgentError('DESKTOP_LOGIN_NOT_VERIFIED')
        return feedback

    def close(self):
        self._check_owner()
        if self.closed:
            return True
        self.profile_ready = False
        if not self.shutdown_started:
            self._remember_processes()
            # Flush protocol events before accepting an explicit close as graceful.
            alive = False
            normal = False
            try:
                self.page.wait_for_timeout(0)
                normal = self.is_alive() and bool(self.profile_processes(self.profile))
                alive = (self.page_state() == 'trusted'
                         and bool(self.profile_processes(self.profile)))
            except Exception:
                pass
            self.shutdown_started = True
            try:
                self.context.close()
                self.graceful = alive
                self.normal_exit = normal
            except Exception:
                self.graceful = False
                self.normal_exit = False
        if not self.driver_stopped:
            try:
                self.playwright.stop()
                self.driver_stopped = True
            except Exception:
                return False
        if not self._exited(self.profile, self.processes):
            self.graceful = False
            self.normal_exit = False
            return False
        self.closed = True
        self.profile_ready = self.graceful
        return True

    @staticmethod
    def _remove_created_profile(profile):
        if (profile.parent != local_data_root() or not profile.name.startswith(PREFIX)
                or _is_reparse_point(profile) or profile.resolve() != profile):
            raise AgentError('BOSS_PROFILE_PATH_INVALID')
        shutil.rmtree(profile)

    def cleanup(self):
        self._check_owner()
        if not self.closed or self.profile_processes(self.profile):
            raise AgentError('BOSS_BROWSER_TERMINATION_UNCONFIRMED')
        if not self.persistent:
            self._remove_created_profile(self.profile)

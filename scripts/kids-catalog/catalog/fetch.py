"""Small request budget, robots checks and persistent stop-on-block policy."""

import re
import time
from email.utils import parsedate_to_datetime
from urllib.parse import urljoin, urlsplit

import requests
from bs4 import BeautifulSoup

from .parsers import canonical_url

USER_AGENT = 'KidsCatalog/0.1'


class Blocked(RuntimeError):
    """No further request should be attempted for this URL in this run."""


def robots_allowed(text, url):
    """Small REP matcher with wildcard/$ and longest-specific-user-agent group."""
    groups = []
    agents, rules = [], []
    for line in [*text.splitlines(), 'User-agent: __end__']:
        line = line.split('#', 1)[0].strip()
        if ':' not in line:
            continue
        key, value = (part.strip() for part in line.split(':', 1))
        key = key.lower()
        if key == 'user-agent':
            if rules:
                groups.append((agents, rules))
                agents, rules = [], []
            agents.append(value.lower())
        elif key in {'allow', 'disallow'} and agents:
            rules.append((key, value))
    if rules:
        groups.append((agents, rules))
    relevant = []
    for agents, rules in groups:
        specificity = max((0 if a == '*' else len(a) for a in agents
                           if a == '*' or a in USER_AGENT.lower()), default=-1)
        if specificity >= 0:
            relevant.append((specificity, rules))
    if not relevant:
        return True
    best = max(x[0] for x in relevant)
    parsed = urlsplit(url)
    path = parsed.path + ('?' + parsed.query if parsed.query else '')
    matches = []
    for specificity, rules in relevant:
        if specificity != best:
            continue
        for kind, pattern in rules:
            if not pattern:
                continue
            anchored = pattern.endswith('$')
            pattern = pattern[:-1] if anchored else pattern
            regex = '^' + '.*'.join(re.escape(p) for p in pattern.split('*')) + ('$' if anchored else '')
            if re.search(regex, path):
                matches.append((len(pattern.replace('*', '')), kind == 'allow'))
    return max(matches)[1] if matches else True


def challenge(html):
    soup = BeautifulSoup(html, 'html.parser')
    for tag in soup(['script', 'style']):
        tag.decompose()
    title = soup.title.get_text(' ', strip=True).lower() if soup.title else ''
    visible = soup.get_text(' ', strip=True).lower()
    return (any(x in title for x in ('安全验证', '访问验证', 'captcha', 'access denied', 'just a moment'))
            or any(x in visible for x in ('请完成验证', '拖动滑块完成', '访问过于频繁', '异常访问',
                                         'verify you are human', '请先登录后访问')))


def retry_after(value):
    try:
        return time.time() + max(0, int(value))
    except (ValueError, TypeError):
        try:
            return max(time.time(), parsedate_to_datetime(value).timestamp())
        except (ValueError, TypeError, OverflowError):
            return time.time() + 86400


class Fetcher:
    def __init__(self, store, interval=15, max_requests=30, session=None, sleep=time.sleep):
        self.store = store
        self.interval = max(10, interval)
        self.max_requests = max_requests
        self.session = session or requests.Session()
        self.sleep = sleep
        self.count = 0
        self.robots = {}

    def close(self):
        self.session.close()

    def slot(self, host):
        row = self.store.host(host)
        if row['paused']:
            raise Blocked(f'{host} 已暂停：{row["reason"]}；检查后使用 resume')
        if self.count >= self.max_requests:
            raise Blocked('本次请求预算已用完')
        self.sleep(max(0, self.interval - (time.time() - row['last_request'])))
        self.store.requested(host)
        self.count += 1

    def stop(self, host, reason, until=0):
        self.store.pause(host, reason, until)
        raise Blocked(f'{host} 已持久暂停：{reason}')

    def status(self, host, status, headers):
        if status in (401, 403, 429):
            self.stop(host, f'HTTP {status}', retry_after(headers.get('Retry-After')) if status == 429 else 0)
        if status >= 400:
            raise Blocked(f'HTTP {status}，不重试、不删除旧数据')

    def request(self, url):
        host = urlsplit(url).hostname
        self.slot(host)
        try:
            response = self.session.get(url, timeout=(10, 25), allow_redirects=False,
                                        headers={'User-Agent': USER_AGENT, 'Accept': 'text/html,text/plain'})
        except requests.RequestException as exc:
            raise Blocked(f'网络错误 {type(exc).__name__}，本轮不重试') from exc
        # These platforms serve UTF-8. Avoid requests' ISO-8859-1 default for HTML.
        response.encoding = 'utf-8'
        self.status(host, response.status_code, response.headers)
        return response

    def check_robots(self, url):
        host = urlsplit(url).hostname
        if self.store.host(host)['paused']:
            raise Blocked(f'{host} 已暂停；检查后使用 resume')
        if host not in self.robots:
            try:
                response = self.request(f'https://{host}/robots.txt')
            except Blocked as exc:
                if self.store.host(host)['paused']:
                    raise
                # Budget exhaustion doesn't imply the site itself is blocked.
                if self.count >= self.max_requests and not self.store.host(host)['paused']:
                    raise
                self.stop(host, f'robots 无法确认：{exc}')
            if response.status_code != 200 or '<html' in response.text[:500].lower():
                self.stop(host, 'robots 非有效 200 文本；请人工检查')
            self.robots[host] = response.text
        if not robots_allowed(self.robots[host], url):
            raise Blocked('robots 禁止此路径，本轮跳过')

    def get(self, url, mode='http'):
        url = canonical_url(url)
        self.check_robots(url)
        if mode == 'browser':
            return self.browser(url)
        for _ in range(4):
            response = self.request(url)
            if 300 <= response.status_code < 400:
                redirected = urljoin(url, response.headers.get('Location', ''))
                # No redirect to login, external hosts, queries or a different album.
                if redirected == url or canonical_url(redirected) != url:
                    raise Blocked('非预期重定向，停止跟随')
                if urlsplit(redirected).hostname != urlsplit(url).hostname:
                    raise Blocked('跨域重定向，停止跟随')
                self.check_robots(redirected)
                url = redirected
                continue
            if response.status_code != 200:
                raise Blocked(f'非预期 HTTP {response.status_code}')
            if challenge(response.text):
                self.stop(urlsplit(url).hostname, '检测到访问验证页面')
            if 'html' not in response.headers.get('Content-Type', '').lower():
                raise Blocked('响应不是 HTML')
            return response.text
        raise Blocked('重定向次数超过上限')

    def browser(self, url):
        # Optional extra; no persisted profile, cookies, stealth or media playback.
        try:
            from playwright.sync_api import Error, sync_playwright
        except ImportError as exc:
            raise Blocked('browser 模式需要可选 Playwright 镜像，见 README') from exc
        try:
            return self.render(url, sync_playwright)
        except Error as exc:
            raise Blocked(f'浏览器错误 {type(exc).__name__}；请检查 Chromium 安装和网络，不自动重试') from exc

    def render(self, url, sync_playwright):
        host = urlsplit(url).hostname
        self.slot(host)
        with sync_playwright() as pw:
            browser = pw.chromium.launch(headless=True)
            try:
                context = browser.new_context(service_workers='block', user_agent=USER_AGENT)
                page = context.new_page()
                failures = []
                subrequests = 0

                def route_request(route):
                    nonlocal subrequests
                    req = route.request
                    if failures:
                        route.abort()
                        return
                    p = urlsplit(req.url)
                    if req.is_navigation_request():
                        if req.url != url or req.frame != page.main_frame:
                            route.abort()
                            failures.append(('非预期浏览器导航', 0))
                            return
                    else:
                        subrequests += 1
                        allowed_host = p.hostname == host or (p.hostname or '').endswith(('.xmcdn.com', '.ximalaya.com', '.qtfm.cn', '.qingting.fm'))
                        if (subrequests > 100 or not allowed_host or req.method != 'GET'
                                or p.scheme != 'https' or req.resource_type in {'media', 'image', 'font', 'websocket'}
                                or re.search(r'/play(?:/|\?)|\.m(?:p3|4a|3u8)(?:\?|$)', req.url, re.IGNORECASE)):
                            route.abort()
                            return
                    route.continue_()

                def response_received(response):
                    if response.status in (401, 403, 429):
                        reason = f'浏览器 HTTP {response.status}'
                        until = retry_after(response.headers.get('retry-after')) if response.status == 429 else 0
                        self.store.pause(host, reason, until)
                        failures.append((reason, until))

                page.route('**/*', route_request)
                page.on('response', response_received)
                result = page.goto(url, wait_until='domcontentloaded', timeout=30000)
                for _ in range(12):
                    if failures:
                        break
                    html = page.content()
                    if challenge(html):
                        failures.append(('检测到访问验证页面', 0))
                        break
                    if page.locator('h1').count() and page.locator(
                        '.sound-list a[href^="/sound/"], a[href*="/programs/"]'
                    ).count():
                        break
                    page.wait_for_timeout(1000)
                if failures:
                    self.stop(host, *failures[0])
                if result is None:
                    raise Blocked('浏览器未返回页面')
                self.status(host, result.status, result.headers)
                return page.content()
            finally:
                browser.close()

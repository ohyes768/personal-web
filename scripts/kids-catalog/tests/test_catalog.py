import csv
import sqlite3
import time

import pytest

from catalog.fetch import Blocked, Fetcher, robots_allowed
from catalog.parsers import ParseError, canonical_url, parse_album, parse_discovery
from catalog.storage import Store, run_lock

QT = 'https://m.qingting.fm/vchannels/499868/'
XM = 'https://www.ximalaya.com/album/123'
HTML = '''<h1>测试儿歌</h1><div>主播:<a href="/podcasters/abc">贝乐虎</a></div>
<div>节目（3）</div><a href="/vchannels/499868/programs/10"><span>小星星</span> 01:48 2024-12-12</a>
<a href="/vchannels/499868/programs/11">两只老虎 02:03 2024-12-13</a>
<a href="/vchannels/999/programs/12">别的专辑 02:00</a>加载更多'''


def test_urls_are_canonical_and_restricted():
    assert canonical_url('https://www.ximalaya.com/album/123?from=share') == XM
    assert canonical_url(QT)[0:] == QT
    for bad in ['http://localhost/a', 'https://www.ximalaya.com.evil/album/1',
                'https://www.ximalaya.com/revision/play/1', 'https://user@www.ximalaya.com/album/1']:
        with pytest.raises(ValueError):
            canonical_url(bad)


def test_qingting_partial_and_no_foreign_tracks():
    album = parse_album(QT, HTML)
    assert album.title == '测试儿歌'
    assert album.author == '贝乐虎'
    assert album.total == 3 and not album.complete
    assert [t.id for t in album.tracks] == ['10', '11']
    assert album.tracks[0].duration == 108
    assert album.tracks[0].published == '2024-12-12'
    assert album.tracks[0].title == '小星星'


def test_ximalaya_list_only_not_recommendations():
    html = '''<h1>儿歌</h1><div>声音（2）</div><div class="sound-list">
    <a href="/sound/42">小星星</a><span>02:03</span>
    <a href="/sound/43">小兔子</a></div><aside><a href="/sound/999">推荐</a></aside>'''
    album = parse_album(XM, html)
    assert [t.id for t in album.tracks] == ['42', '43']
    assert album.complete


def test_empty_or_shell_is_not_success():
    for html in ['<div>Loading interface...</div>', '<h1>儿歌</h1>']:
        with pytest.raises(ParseError):
            parse_album(XM, html)


def test_discovery_deduplicates_without_claiming_rank():
    rows = parse_discovery('https://m.qingting.fm/categories/1599/',
                           '<a href="/vchannels/1/">儿歌</a><a href="/vchannels/1/">儿歌</a>')
    assert len(rows) == 1 and rows[0]['url'].endswith('/vchannels/1/')
    assert 'rank' not in rows[0]


def test_qingting_discovery_reads_page_embedded_catalogue_only():
    html = '''<div>儿歌</div><script>window.__initStores={"AttributeStore":{
      "FilterList":[{"id":123,"title":"儿歌","playcount":"1亿"}],
      "filterRes":[{"id":999,"title":"不是专辑"}]}};window.other=1;</script>'''
    rows = parse_discovery('https://m.qingting.fm/categories/1599/attrs/3823/', html)
    assert rows == [{'url': 'https://m.qingting.fm/vchannels/123/', 'title': '儿歌'}]


def test_upsert_preserves_unseen_tracks_and_exports_safe_csv(tmp_path):
    with Store(tmp_path) as store:
        album = parse_album(QT, HTML)
        store.save_album(album)
        store.save_album(album)
        smaller = parse_album(QT, HTML.replace('<a href="/vchannels/499868/programs/11">两只老虎 02:03 2024-12-13</a>', ''))
        smaller.title = '=SUM(1,2)'
        store.save_album(smaller)
        store.record(QT, 'parse_error', 'changed layout')
        store.export()
        assert store.db.execute('select count(*) from tracks').fetchone()[0] == 2
        assert store.db.execute('select count(*) from albums').fetchone()[0] == 1
    with (tmp_path / 'albums.csv').open(encoding='utf-8-sig', newline='') as f:
        assert next(csv.DictReader(f))['title'].startswith("'=")
    with sqlite3.connect(tmp_path / 'catalog.sqlite3') as db:
        assert db.execute('select title from albums').fetchone()[0] == '=SUM(1,2)'


def test_lock_prevents_overlap_and_releases(tmp_path):
    with run_lock(tmp_path), pytest.raises(RuntimeError), run_lock(tmp_path):
        pass
    with run_lock(tmp_path):
        pass


def test_robots_wildcards_and_longest_rule():
    rules = 'User-agent: *\nDisallow: /*?*\nDisallow: /private\nAllow: /private/public$'
    assert not robots_allowed(rules, 'https://m.qingting.fm/vchannels/1/?page=2')
    assert robots_allowed(rules, 'https://m.qingting.fm/private/public')
    assert not robots_allowed(rules, 'https://m.qingting.fm/private/public/other')


class Response:
    def __init__(self, status=200, text='', headers=None):
        self.status_code = status
        self.text = text
        self.headers = headers or {'Content-Type': 'text/html'}
        self.encoding = 'utf-8'


class Session:
    def __init__(self, responses):
        self.responses = iter(responses)
        self.calls = []

    def get(self, url, **kwargs):
        self.calls.append(url)
        return next(self.responses)

    def close(self):
        pass


def test_429_pauses_persistently_and_never_retries(tmp_path):
    session = Session([Response(text='User-agent: *\nAllow: /'), Response(429, headers={'Retry-After': '7200'})])
    with Store(tmp_path) as store:
        fetch = Fetcher(store, session=session, sleep=lambda _: None)
        with pytest.raises(Blocked):
            fetch.get(QT)
        with pytest.raises(Blocked):
            fetch.get(QT)
        assert len(session.calls) == 2
    with Store(tmp_path) as store:
        with pytest.raises(Blocked):
            Fetcher(store, session=session).get(QT)
        assert len(session.calls) == 2


def test_robots_failure_does_not_fetch_content(tmp_path):
    session = Session([Response(503)])
    with Store(tmp_path) as store, pytest.raises(Blocked):
        Fetcher(store, session=session).get(QT)
    assert session.calls == ['https://m.qingting.fm/robots.txt']


def test_challenge_html_pauses(tmp_path):
    session = Session([Response(text='User-agent: *\nAllow: /'), Response(text='<title>安全验证</title>请完成验证')])
    with Store(tmp_path) as store, pytest.raises(Blocked):
        Fetcher(store, session=session, sleep=lambda _: None).get(QT)


def test_request_budget_includes_robots(tmp_path):
    session = Session([Response(text='User-agent: *\nAllow: /')])
    with Store(tmp_path) as store, pytest.raises(Blocked):
        Fetcher(store, max_requests=1, session=session).get(QT)
    assert len(session.calls) == 1


def test_robots_429_keeps_retry_after(tmp_path):
    session = Session([Response(429, headers={'Retry-After': '7200'})])
    with Store(tmp_path) as store:
        with pytest.raises(Blocked):
            Fetcher(store, session=session).get(QT)
        assert store.host('m.qingting.fm')['resume_after'] > time.time() + 7100
        with pytest.raises(ValueError):
            store.resume('m.qingting.fm')


def test_success_cache_and_failure_preserve_old_success(tmp_path):
    with Store(tmp_path) as store:
        store.save_album(parse_album(QT, HTML))
        store.record(QT, 'parse_error', 'changed')
        assert store.fresh(QT, 7)
        assert store.db.execute('select count(*) from tracks').fetchone()[0] == 2


def test_rate_interval_is_persistent(tmp_path):
    with Store(tmp_path) as store:
        store.requested('m.qingting.fm')
    waits = []
    with Store(tmp_path) as store:
        fetch = Fetcher(store, interval=15, sleep=waits.append)
        fetch.slot('m.qingting.fm')
        assert waits[0] > 13
        fetch.close()


def test_robots_specific_agent_and_allow_tie():
    assert robots_allowed('User-agent: *\nDisallow: /\nUser-agent: KidsCatalog\nAllow: /', QT)
    assert robots_allowed('User-agent: *\nDisallow: /vchannels\nAllow: /vchannels', QT)


def test_foreign_redirect_is_not_followed(tmp_path):
    session = Session([Response(text='User-agent: *\nAllow: /'),
                       Response(302, headers={'Location': 'https://example.com/login'})])
    with Store(tmp_path) as store, pytest.raises((Blocked, ValueError)):
        Fetcher(store, session=session, sleep=lambda _: None).get(QT)
    assert len(session.calls) == 2


def test_cli_invalid_config_does_not_create_db(tmp_path):
    from catalog.cli import main
    config = tmp_path / 'bad.json'
    config.write_text('{"sources":[],"interval_seconds":0}')
    assert main(['--data-dir', str(tmp_path / 'data'), 'crawl', '--config', str(config)]) == 1
    assert not (tmp_path / 'data' / 'catalog.sqlite3').exists()

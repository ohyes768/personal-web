"""Parse visible catalogue HTML; never infer download URLs or private APIs."""

import json
import re
from dataclasses import dataclass, field
from urllib.parse import urljoin, urlsplit

from bs4 import BeautifulSoup


class ParseError(ValueError):
    pass


@dataclass
class Track:
    id: str
    title: str
    url: str
    duration: int | None = None
    published: str | None = None


@dataclass
class Album:
    platform: str
    id: str
    url: str
    title: str
    author: str = ''
    description: str = ''
    total: int | None = None
    complete: bool = False
    tracks: list[Track] = field(default_factory=list)


def canonical_url(url: str) -> str:
    """Only configured album/category entrypoints, no arbitrary hosts or APIs."""
    p = urlsplit(url)
    if p.scheme != 'https' or p.username or p.password or p.port:
        raise ValueError('仅支持无账号、无端口的 HTTPS 平台目录链接')
    path = p.path.rstrip('/')
    if p.hostname in {'m.qingting.fm', 'www.qingting.fm', 'www.qtfm.cn'}:
        path = re.sub(r'^/channels/', '/vchannels/', path)
        if re.fullmatch(r'/vchannels/\d+|/categories/1599(?:/attrs/\d+)?', path):
            return 'https://m.qingting.fm' + path + '/'
    if p.hostname in {'www.ximalaya.com', 'm.ximalaya.com'} and re.fullmatch(r'/album/\d+', path):
        return 'https://www.ximalaya.com' + path
    raise ValueError('仅支持蜻蜓儿童分类/专辑、喜马拉雅专辑链接')


def is_discovery(url: str) -> bool:
    return '/categories/' in urlsplit(url).path


def parse_album(url: str, html: str) -> Album:
    url = canonical_url(url)
    if is_discovery(url):
        raise ParseError('分类页不是专辑')
    soup = BeautifulSoup(html, 'html.parser')
    title = soup.find('h1')
    if not title or not title.get_text(strip=True):
        raise ParseError('未找到专辑标题：可能是加载占位、登录页或页面结构变化')
    qt = 'qingting.fm' in url
    platform = 'qingting' if qt else 'ximalaya'
    album_id = url.rstrip('/').rsplit('/', 1)[1]
    album = Album(platform, album_id, url, title.get_text(' ', strip=True))
    author = soup.select_one('a[href*="/podcasters/"]' if qt else 'a[href*="/zhubo/"]')
    if author:
        album.author = author.get_text(' ', strip=True)
    description = soup.find('meta', attrs={'name': 'description'})
    if description:
        album.description = str(description.get('content', ''))
    text = soup.get_text(' ', strip=True)
    count = re.search(r'(?:节目|声音)\s*[（(]\s*([\d,]+)\s*[）)]', text)
    if count:
        album.total = int(count[1].replace(',', ''))
    # Qingting embeds the owning album ID in every track link. Ximalaya does
    # not, so require an explicit sound list to avoid collecting recommendations.
    scope = soup if qt else soup.select_one(
        '.sound-list, .album-sound, .album-sound-list, [class*="sound-list"], '
        '[class*="soundList"], [class*="albumSound"]'
    )
    if scope is None:
        raise ParseError('未找到可确认归属的声音列表，不采集推荐区链接')
    seen = set()
    for a in scope.select('a[href]'):
        link = urlsplit(urljoin(url, a['href']))
        if link.hostname != urlsplit(url).hostname:
            continue
        match = re.fullmatch(
            rf'/vchannels/{album_id}/programs/(\d+)/?' if qt else r'/sound/(\d+)/?', link.path
        )
        if not match or match[1] in seen:
            continue
        name = a.get_text(' ', strip=True)
        if not name:
            continue
        duration = None
        published = None
        if qt:
            suffix = re.search(r'\s+(\d{1,3}:\d{2}(?::\d{2})?)\s+(\d{4}-\d{2}-\d{2})\s*$', name)
            if suffix:
                name = name[:suffix.start()].strip()
                parts = [int(x) for x in suffix[1].split(':')]
                duration = sum(x * 60 ** i for i, x in enumerate(reversed(parts)))
                published = suffix[2]
        seen.add(match[1])
        album.tracks.append(Track(match[1], name, f'https://{link.hostname}{link.path}', duration, published))
    if not album.tracks:
        raise ParseError('目录为空或仅客户端渲染；旧目录已保留')
    album.complete = album.total is not None and len(album.tracks) == album.total
    return album


def parse_discovery(url: str, html: str) -> list[dict]:
    """Current-page candidates only; DOM order is not a popularity ranking."""
    rows = {}
    soup = BeautifulSoup(html, 'html.parser')
    # Qingting's SSR cards have no <a>. Read only the known page catalogue
    # JSON assignment (never eval JavaScript or recursively treat every ID as an album).
    if urlsplit(url).hostname == 'm.qingting.fm':
        for script in soup.find_all('script'):
            match = re.search(r'window\.__initStores\s*=\s*', script.get_text())
            if not match:
                continue
            try:
                data, _ = json.JSONDecoder().raw_decode(script.get_text()[match.end():])
            except json.JSONDecodeError:
                continue
            state = data.get('AttributeStore', {}) if isinstance(data, dict) else {}
            items = state.get('FilterList', []) if isinstance(state, dict) else []
            for item in items if isinstance(items, list) else []:
                if not isinstance(item, dict):
                    continue
                album_id, name = str(item.get('id', '')), item.get('title')
                if album_id.isascii() and album_id.isdigit() and isinstance(name, str) and name.strip():
                    target = f'https://m.qingting.fm/vchannels/{album_id}/'
                    rows.setdefault(target, {'url': target, 'title': name.strip()})
        if rows:
            return list(rows.values())
    for a in soup.select('a[href]'):
        try:
            target = canonical_url(urljoin(url, a['href']))
        except ValueError:
            continue
        name = a.get_text(' ', strip=True)
        if not is_discovery(target) and name:
            rows.setdefault(target, {'url': target, 'title': name})
    if not rows:
        raise ParseError('未找到公开专辑链接，可能需要浏览器渲染')
    return list(rows.values())

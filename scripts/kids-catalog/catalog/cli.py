"""Run once; scheduling belongs to NAS Task Scheduler/cron."""

import argparse
import json
import logging
from pathlib import Path

from .fetch import Blocked, Fetcher
from .parsers import ParseError, canonical_url, is_discovery, parse_album, parse_discovery
from .storage import Store, run_lock

LOG = logging.getLogger('kids-catalog')


def load_config(path):
    config = json.loads(path.read_text(encoding='utf-8-sig'))
    interval = config.get('interval_seconds', 15)
    budget = config.get('max_requests', 30)
    cache = config.get('cache_days', 7)
    if not isinstance(interval, (int, float)) or not 10 <= interval <= 300:
        raise ValueError('interval_seconds 必须在 10–300 之间')
    if not isinstance(budget, int) or not 1 <= budget <= 30:
        raise ValueError('max_requests 必须在 1–30 之间')
    if not isinstance(cache, (int, float)) or not 1 <= cache <= 365:
        raise ValueError('cache_days 必须在 1–365 之间')
    entries = config.get('sources')
    if not isinstance(entries, list) or not entries or len(entries) > 30:
        raise ValueError('sources 必须包含 1–30 个入口')
    sources = {}
    for entry in entries:
        url = canonical_url(entry['url'])
        mode = entry.get('mode', 'http')
        if mode not in {'http', 'browser'}:
            raise ValueError('mode 只能为 http 或 browser')
        sources[url] = mode
    return interval, budget, cache, sources


def crawl(store, config, force=False):
    interval, budget, cache, sources = config
    fetch = Fetcher(store, interval, budget)
    failed = False
    try:
        for url, mode in sources.items():
            if not force and store.fresh(url, cache):
                LOG.info('缓存有效，跳过 %s', url)
                continue
            try:
                html = fetch.get(url, mode)
                if is_discovery(url):
                    rows = parse_discovery(url, html)
                    store.save_candidates(url, rows)
                    LOG.info('候选 %d 条（不会自动跟进） %s', len(rows), url)
                else:
                    album = parse_album(url, html)
                    store.save_album(album)
                    LOG.info('目录 %s：本页 %d / 总数 %s，完整=%s',
                             album.title, len(album.tracks), album.total, album.complete)
            except (Blocked, ParseError, ValueError) as exc:
                failed = True
                status = 'parse_error' if isinstance(exc, ParseError) else 'blocked'
                store.record(url, status, str(exc))
                LOG.warning('%s %s：%s', status, url, exc)
            except OSError as exc:
                failed = True
                store.record(url, 'error', type(exc).__name__)
                LOG.error('采集失败 %s：%s（详见 README 环境检查）', url, type(exc).__name__)
    finally:
        fetch.close()
        store.export()
    return 2 if failed else 0


def main(argv=None):
    parser = argparse.ArgumentParser(description='儿童音频公开目录：低频采集、SQLite 和 CSV，不下载音频')
    parser.add_argument('--data-dir', type=Path, default=Path('data'))
    sub = parser.add_subparsers(dest='command', required=True)
    collect = sub.add_parser('crawl', help='一次采集后退出')
    collect.add_argument('--config', type=Path, default=Path('config.json'))
    collect.add_argument('--force', action='store_true', help='忽略成功缓存；不绕过暂停或 robots')
    sub.add_parser('export', help='仅导出本地数据，不访问网络')
    register = sub.add_parser('register-download', help='登记已有本地音频，不联网、不复制或删除文件')
    register.add_argument('platform', choices=['qingting', 'ximalaya'])
    register.add_argument('track_id')
    register.add_argument('file', type=Path, help='数据目录 audio/ 内的完整音频路径')
    resume = sub.add_parser('resume', help='人工检查后解除站点暂停')
    resume.add_argument('host', choices=['m.qingting.fm', 'www.ximalaya.com'])
    args = parser.parse_args(argv)
    logging.basicConfig(level=logging.INFO, format='%(asctime)s %(levelname)s %(message)s')
    try:
        config = load_config(args.config) if args.command == 'crawl' else None
        with run_lock(args.data_dir), Store(args.data_dir) as store:
            if args.command == 'crawl':
                return crawl(store, config, args.force)
            if args.command == 'resume':
                store.resume(args.host)
                LOG.info('已解除 %s 暂停；下次请求仍检查 robots 和间隔', args.host)
            if args.command == 'register-download':
                digest = store.register_download(args.platform, args.track_id, args.file)
                LOG.info('已登记 %s/%s，SHA-256=%s', args.platform, args.track_id, digest)
            store.export()
        return 0
    except (OSError, ValueError, KeyError, TypeError, RuntimeError) as exc:
        LOG.error('%s', exc)
        return 1


if __name__ == '__main__':
    raise SystemExit(main())

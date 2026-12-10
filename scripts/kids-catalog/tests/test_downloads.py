import csv

import pytest

from catalog.parsers import Album, Track
from catalog.storage import Store


def seed(store):
    store.save_album(Album('qingting', '1', 'album', '儿歌', tracks=[
        Track('10', '同名儿歌', 'url1'), Track('11', '同名儿歌', 'url2')]))


def test_registered_download_survives_crawl_and_restart(tmp_path):
    audio = tmp_path / 'audio'
    audio.mkdir()
    file = audio / 'song.mp3'
    file.write_bytes(b'audio example')
    with Store(tmp_path) as store:
        seed(store)
        store.register_download('qingting', '10', file)
        store.register_download('qingting', '10', file)
        seed(store)
    with Store(tmp_path) as store:
        store.export()
        assert store.db.execute('select count(*) from downloads').fetchone()[0] == 1
    with (tmp_path / 'pending_tracks.csv').open(encoding='utf-8-sig', newline='') as f:
        assert [r['id'] for r in csv.DictReader(f)] == ['11']


def test_hash_duplicates_across_platforms_reported_not_deleted(tmp_path):
    audio = tmp_path / 'audio'
    audio.mkdir()
    a, b = audio / 'a.mp3', audio / 'b.mp3'
    a.write_bytes(b'same recording')
    b.write_bytes(a.read_bytes())
    with Store(tmp_path) as store:
        store.register_download('qingting', '10', a)
        store.register_download('ximalaya', '20', b)
        assert store.db.execute('select count(distinct sha256) from downloads').fetchone()[0] == 1
        store.export()
    with (tmp_path / 'duplicate_downloads.csv').open(encoding='utf-8-sig', newline='') as f:
        assert len(list(csv.DictReader(f))) == 2
    assert a.exists() and b.exists()


def test_missing_and_changed_files_return_to_pending(tmp_path):
    audio = tmp_path / 'audio'
    audio.mkdir()
    a, b = audio / 'a.mp3', audio / 'b.mp3'
    a.write_bytes(b'first'); b.write_bytes(b'second')
    with Store(tmp_path) as store:
        seed(store)
        store.register_download('qingting', '10', a)
        store.register_download('qingting', '11', b)
        a.unlink()
        b.write_bytes(b'edited recording')
        store.export()
        assert {r[0] for r in store.db.execute('select status from downloads')} == {'missing', 'changed'}
    with (tmp_path / 'pending_tracks.csv').open(encoding='utf-8-sig', newline='') as f:
        assert len(list(csv.DictReader(f))) == 2


def test_empty_partial_and_outside_files_rejected(tmp_path):
    audio = tmp_path / 'audio'
    audio.mkdir()
    files = [audio / 'empty.mp3', audio / 'a.part', tmp_path / 'outside.mp3']
    for file in files:
        file.write_bytes(b'' if file.name == 'empty.mp3' else b'example')
    with Store(tmp_path) as store:
        for file in files:
            with pytest.raises(ValueError):
                store.register_download('qingting', '10', file)
        assert store.db.execute('select count(*) from downloads').fetchone()[0] == 0


def test_pending_deduplicates_track_across_albums(tmp_path):
    with Store(tmp_path) as store:
        seed(store)
        store.save_album(Album('qingting', '2', 'album2', '另一个专辑', tracks=[Track('10', '儿歌', 'url1')]))
        store.export()
        assert store.db.execute('select count(*) from pending_tracks').fetchone()[0] == 2


def test_registration_before_catalog_and_moving_data_root(tmp_path):
    from catalog.cli import main
    original = tmp_path / 'old'
    audio = original / 'audio'
    audio.mkdir(parents=True)
    file = audio / 'a.mp3'
    file.write_bytes(b'complete file')
    assert main(['--data-dir', str(original), 'register-download', 'qingting', '10', str(file)]) == 0
    moved = tmp_path / 'nas'
    original.rename(moved)
    with Store(moved) as store:
        seed(store)
        store.export()
        assert store.db.execute('select relative_path,status from downloads').fetchone()[:] == ('a.mp3', 'present')
        assert store.db.execute('select id from pending_tracks').fetchone()[0] == '11'

"""Isolated tests; only fixture servers and temporary media, never user assets."""
import importlib.util
import json
from pathlib import Path
import subprocess
import sys
import threading
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
import urllib.request

import pytest

MODULE = Path(__file__).resolve().parents[1] / 'engine' / 'downloader.py'
spec = importlib.util.spec_from_file_location('dsh_test_downloader', MODULE)
downloader = importlib.util.module_from_spec(spec)
sys.modules[spec.name] = downloader
spec.loader.exec_module(downloader)


@pytest.fixture
def media_server(tmp_path, monkeypatch):
    root = tmp_path / 'fixtures'
    root.mkdir()
    ffmpeg = downloader._ffmpeg()
    subprocess.run([ffmpeg, '-v', 'error', '-nostdin', '-y', '-f', 'lavfi', '-i', 'testsrc=size=128x72:rate=10',
                    '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=24000', '-t', '1.2',
                    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-movflags', '+faststart', str(root / 'fixture.mp4')], check=True)
    (root / 'page.html').write_text('<html><title>Public fixture</title><video src="/fixture.mp4"></video></html>')
    requests = []
    class Handler(SimpleHTTPRequestHandler):
        def __init__(self, *args, **kwargs):
            super().__init__(*args, directory=str(root), **kwargs)
        def log_message(self, *args):
            pass
        def do_GET(self):
            requests.append(('GET', self.path))
            super().do_GET()
        def do_HEAD(self):
            requests.append(('HEAD', self.path))
            super().do_HEAD()
    server = ThreadingHTTPServer(('127.0.0.1', 0), Handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    # Deliberately allow only fixture networking in this isolated test process.
    monkeypatch.setattr(downloader, '_public_url', lambda url: url)
    try:
        yield f'http://127.0.0.1:{server.server_port}', root, requests
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=2)


def test_normalizes_exact_share_escaped_scheme_and_bare_domains():
    share = r'9.99 复制打开抖音，看看【差评前沿部的作品】还在北美豆包？Gemini早就进化成怪物 # Ge... https\://v.douyin.com/Dj3bgO8JWUo/ '
    assert downloader.normalize_url(share) == 'https://v.douyin.com/Dj3bgO8JWUo/'
    assert downloader.normalize_url('v.douyin.com/Dj3bgO8JWUo/') == 'https://v.douyin.com/Dj3bgO8JWUo/'
    assert downloader.normalize_url('看看 www.youtube.com/watch?v=abc。') == 'https://www.youtube.com/watch?v=abc'
    assert downloader.normalize_url('example.com?x=y') == 'https://example.com/?x=y'
    assert downloader.normalize_url('https://www.bilibili.com/video/BV123/?p=1#fragment') == 'https://www.bilibili.com/video/BV123/?p=1'
    for invalid in ('file:///tmp/a.mp4', 'https://user:password@example.com/video', '没有视频链接'):
        with pytest.raises(ValueError):
            downloader.normalize_url(invalid)


def test_public_strategy_refuses_private_addresses():
    for url in ('file:///tmp/media.mp4', 'http://127.0.0.1/a', 'http://[::1]/a', 'http://169.254.169.254/latest', 'http://192.168.1.1/a', 'https://localhost/a'):
        with pytest.raises(ValueError):
            downloader._public_url(url)


def test_progress_accumulates_real_track_counters_and_unknown_total():
    events = []
    progress = downloader.TransferProgress({'requested_formats': [{'format_id': 'video', 'filesize': 1000}, {'format_id': 'audio'}]}, events.append)
    progress({'status': 'downloading', 'info_dict': {'format_id': 'video'}, 'downloaded_bytes': 600, 'total_bytes': 1000, 'speed': 200})
    assert events[-1]['downloaded_bytes'] == 600 and events[-1]['total_bytes'] is None
    progress({'status': 'finished', 'info_dict': {'format_id': 'video'}, 'downloaded_bytes': 1000, 'total_bytes': 1000})
    progress({'status': 'downloading', 'info_dict': {'format_id': 'audio'}, 'downloaded_bytes': 100, 'total_bytes': 500, 'speed': 50})
    assert events[-1]['downloaded_bytes'] == 1100
    assert events[-1]['total_bytes'] == 1500
    assert events[-1]['speed_bps'] == 50
    assert events[-1]['tracks_finished'] == 1
    assert events[-1]['percent'] == pytest.approx(1100 / 1500 * 100)
    progress({'status': 'downloading', 'info_dict': {'format_id': 'audio'}, 'downloaded_bytes': 50, 'total_bytes': 500})
    assert events[-1]['downloaded_bytes'] == 1100


def test_route_defaults_new_domains_and_forced_connection(tmp_path, monkeypatch):
    monkeypatch.setattr(downloader.urllib.request, 'getproxies', lambda: {'https': 'http://user:secret@127.0.0.1:1087'})
    defaults = downloader.domain_routes(tmp_path)
    assert {'bilibili.com', 'youtube.com', 'douyin.com'} == {item['domain'] for item in defaults}
    assert all(not row['verified'] for row in defaults)
    downloader._register(tmp_path, 'media.example.org')
    added = next(item for item in downloader.domain_routes(tmp_path) if item['domain'] == 'media.example.org')
    assert added['source'] == 'discovered' and not added['verified']
    connections = downloader._connections({'connection': 'auto'}, 'youtube.com', {})
    assert [item.mode for item in connections] == ['proxy', 'direct']
    assert connections[0].public()['proxy'] == 'http://127.0.0.1:1087'
    assert [item.mode for item in downloader._connections({'connection': 'direct'}, 'youtube.com', {})] == ['direct']
    vimeo = downloader._attempts('https://vimeo.com/123456', {'connection': 'auto'}, tmp_path)
    assert [item[1].mode for item in vimeo] == ['direct', 'direct', 'proxy', 'proxy']
    attempts = downloader._attempts('https://media.example.org/sample.mp4', {'connection': 'auto'}, tmp_path)
    assert [item[1].mode for item in attempts] == ['direct', 'direct', 'direct', 'proxy', 'proxy', 'proxy']
    downloader._register(tmp_path, 'media.example.org', verified=True, successful_method='yt_dlp', successful_connection={'mode': 'proxy', 'proxy': 'http://127.0.0.1:1087'})
    row = next(item for item in downloader.domain_routes(tmp_path) if item['domain'] == 'media.example.org')
    assert row['preferred_connection'] == 'proxy' and row['connection_order'] == ['proxy', 'direct']


def test_manual_site_order_overrides_learning_and_applies_to_aliases(tmp_path, monkeypatch):
    monkeypatch.setattr(downloader, '_proxy', lambda payload: 'http://127.0.0.1:1087')
    downloader._register(tmp_path, 'youtube.com', verified=True, successful_connection={'mode': 'proxy'})
    downloader._register(tmp_path, 'media.example.org', verified=True, successful_connection={'mode': 'direct'})
    choices = {'youtube.com': 'direct', 'media.example.org': 'proxy'}
    payload = {'connection': 'auto', 'domain_connections': choices}
    rows = {row['domain']: row for row in downloader.domain_routes(tmp_path, choices)}
    for url, site, expected in [
        ('https://youtu.be/vid', 'youtube.com', ['direct', 'proxy']),
        ('https://media.example.org/watch', 'media.example.org', ['proxy', 'direct']),
        ('https://v.douyin.com/video', 'douyin.com', ['direct', 'proxy']),
    ]:
        modes = [conn.mode for _, conn, _ in downloader._plans(url, payload, tmp_path)]
        assert list(dict.fromkeys(modes)) == rows[site]['connection_order'] == expected
        assert modes == sorted(modes, key=expected.index)
    assert rows['youtube.com']['automatic_connection_order'] == ['proxy', 'direct']
    assert [c.mode for c in downloader._connections(dict(payload, connection='proxy'), 'youtube.com', {})] == ['proxy']
    monkeypatch.setattr(downloader, '_proxy', lambda payload: '')
    assert [c.mode for c in downloader._connections(payload, 'media.example.org', {})] == ['direct']


def test_probe_and_download_fall_back_without_replacing_manual_order(media_server, tmp_path, monkeypatch):
    base, fixture, _ = media_server
    url = base + '/fixture.mp4'
    state, output = tmp_path / 'state', tmp_path / 'out'
    domain = downloader._domain(url)
    payload = {'url': url, 'connection': 'auto', 'domain_connections': {domain: 'proxy'},
               'proxy_url': 'http://127.0.0.1:1087', 'llm_enabled': False}
    # Fail only the primary route. The secondary transfers the real local fixture.
    for name in ('_metadata', '_page_candidates'):
        original = getattr(downloader, name)
        def with_failed_proxy(url, connection, *args, _original=original, **kwargs):
            if connection.mode == 'proxy':
                raise ConnectionError('fixture proxy offline')
            return _original(url, connection, *args, **kwargs)
        monkeypatch.setattr(downloader, name, with_failed_proxy)
    preview = downloader.probe(payload, state)
    assert preview['status'] == 'ready' and preview['connection']['mode'] == 'direct'
    assert preview['attempts'] and all(step['connection']['mode'] == 'proxy' for step in preview['attempts'])
    events = []
    paths = downloader.download(payload, output, state, events.append)
    assert len(paths) == 1 and paths[0].stat().st_size > 0
    modes = [e['connection']['mode'] for e in events if e.get('phase') == 'probing']
    assert list(dict.fromkeys(modes)) == ['proxy', 'direct']
    row = next(r for r in downloader.domain_routes(state, payload['domain_connections']) if r['domain'] == domain)
    assert row['successful_connection']['mode'] == 'direct'
    assert row['connection_order'] == ['proxy', 'direct']
    assert row['automatic_connection_order'] == ['direct', 'proxy']


def test_direct_mp4_identifies_video_and_audio_from_container_metadata(media_server, tmp_path):
    base, fixture, _ = media_server
    params = {'url': base + '/fixture.mp4', 'connection': 'direct', 'llm_enabled': False}
    result = downloader.probe(params, tmp_path / 'state', identify=True)
    assert result['status'] == 'ready', result
    assert {s['format'] for s in result['specs']} == {'mp4', 'mp3'}
    assert next(s for s in result['specs'] if s['format'] == 'mp4')['label'].startswith('72p')
    subprocess.run([downloader._ffmpeg(), '-v', 'error', '-y', '-i', str(fixture / 'fixture.mp4'),
                    '-an', '-c:v', 'copy', '-movflags', '+faststart', str(fixture / 'silent.mp4')], check=True)
    silent = downloader.probe(dict(params, url=base + '/silent.mp4'), tmp_path / 'state', identify=True)
    assert [s['format'] for s in silent['specs']] == ['mp4']


def test_douyin_guest_player_refreshes_media_and_binds_choices_to_work(media_server, tmp_path, monkeypatch):
    base, _, _ = media_server
    monkeypatch.syspath_prepend(str(MODULE.parent))
    import douyin_player
    calls = []
    def public_player(video_id, proxy):
        calls.append((video_id, proxy))
        return {'id':video_id, 'title':'测试作品', 'extractor':'douyin:player', 'extractor_key':'DouyinPlayer',
                'webpage_url':'https://open.douyin.com/player/video?vid=' + video_id,
                'formats':[{'format_id':'player', 'ext':'mp4', 'url':base + '/fixture.mp4?visit=' + str(len(calls))}]}
    monkeypatch.setattr(douyin_player, 'public_video', public_player)
    video_id = '7679793216400404328'
    monkeypatch.setattr(downloader, '_page', lambda url, conn: ('', 'https://www.iesdouyin.com/share/video/' + video_id + '/', 'text/html'))
    monkeypatch.setattr(downloader, '_cookie_jar', lambda *a: pytest.fail('Guest player accessed website credentials'))
    state = tmp_path / 'state'
    downloader._register(state, 'douyin.com', verified=True, successful_method='yt_dlp')
    payload = {'url':r'复制打开抖音 https\://v.douyin.com/N61Z7aRpOjE/ i@P.XM', 'connection':'direct', 'llm_enabled':False}
    ready = downloader.probe(payload, state, identify=True)
    assert ready['method'] == 'douyin_player' and not ready['auth_used']
    assert [s['format'] for s in ready['specs']] == ['mp4','mp3']
    assert ready['duration'] > 1 and ready['total_bytes'] > 0
    other = downloader.probe(dict(payload, url='https://www.douyin.com/video/7679793216400404329'), state, identify=True)
    assert other['specs'][0]['id'] != ready['specs'][0]['id']
    events = []
    files = downloader.download(dict(payload, selected_spec=ready['specs'][0]), tmp_path / 'out', state, events.append)
    assert files[0].is_file() and calls == [(video_id,''),('7679793216400404329',''),(video_id,'')]
    assert any(e.get('downloaded_bytes',0) > 0 for e in events)
    row = next(r for r in downloader.domain_routes(state) if r['domain']=='douyin.com')
    assert row['successful_method']=='douyin_player' and row['auth_used'] is False


def test_youtube_restriction_keeps_public_identity_separate_from_specs(tmp_path, monkeypatch):
    url = 'https://youtu.be/I_oMJk6barY'
    monkeypatch.setattr(downloader, '_public_url', lambda value: value)
    def restricted(*args, **kwargs):
        raise downloader.DownloadError("Sign in to confirm you're not a bot")
    monkeypatch.setattr(downloader, '_metadata', restricted)
    details = {'title':'示例视频', 'author':'示例作者'}
    monkeypatch.setattr(downloader, '_youtube_public_details', lambda *_: details)
    for available in (True, False):
        if not available:
            details.clear()
        res = downloader.probe({'url':url,'connection':'direct','llm_enabled':True}, tmp_path, identify=True)
        assert res['status']=='access_required' and not res.get('specs') and res['total_bytes'] is None
        assert ('示例作者' in res['error']) is available
        assert '人机验证' in res['error'] and 'cookie' not in res['error'].lower()
        assert len(res['attempts']) == 1


def test_recognized_dash_tracks_control_actual_output(media_server, tmp_path):
    base, fixture, hits = media_server
    ff = downloader._ffmpeg()
    subprocess.run([ff, '-v', 'error', '-y', '-i', str(fixture / 'fixture.mp4'),
                    '-map', '0:v', '-map', '0:v', '-map', '0:a', '-filter:v:1', 'scale=64:36',
                    '-c:v', 'libx264', '-b:v:0', '200k', '-b:v:1', '100k', '-c:a', 'aac',
                    '-adaptation_sets', 'id=0,streams=v id=1,streams=a', '-f', 'dash',
                    str(fixture / 'variants.mpd')], check=True)
    params = {'url': base + '/variants.mpd', 'connection':'direct', 'llm_enabled':False}
    state = tmp_path / 'state'
    result = downloader.probe(params, state, identify=True)
    assert result['status'] == 'ready', result
    specs = result['specs']
    low = next(s for s in specs if s['format'] == 'mp4' and s['label'].startswith('36p'))
    higher = next(s for s in specs if s['format'] == 'mp4' and s['label'].startswith('72p'))
    audio = next(s for s in specs if s['format'] == 'mp3')
    assert len(low['track_ids']) == 2 and low['track_ids'] != higher['track_ids']
    assert not any(method == 'GET' and '.m4s' in path for method, path in hits)
    for spec in (low, audio):
        files = downloader.download(dict(params, selected_spec=spec, format=spec['format']),
                                    tmp_path / spec['format'], state, lambda _:None)
        info = subprocess.run([ff, '-hide_banner', '-i', str(files[0])], capture_output=True, text=True).stderr
        assert 'Audio:' in info
        if spec is low:
            assert '64x36' in info and '128x72' not in info
        else:
            assert files[0].suffix == '.mp3' and 'Video:' not in info
    with pytest.raises(downloader.DownloadError):
        downloader.download(dict(params, selected_spec=dict(low, id='stale')), tmp_path / 'expired', state, lambda _:None)


@pytest.mark.parametrize('output_format', ['mp4', 'mp3'])
def test_real_probe_download_decode_and_success_memory(media_server, tmp_path, output_format):
    base, fixture, requests = media_server
    state, out = tmp_path / 'state', tmp_path / 'out'
    payload = {'url': base + '/fixture.mp4', 'quality': '720', 'format': output_format, 'connection': 'direct', 'llm_enabled': False}
    metadata = downloader.probe(payload, state)
    assert metadata['status'] == 'ready', metadata
    assert metadata['total_bytes'] == (fixture / 'fixture.mp4').stat().st_size
    assert metadata['connection']['mode'] == 'direct'
    assert not next(item for item in downloader.domain_routes(state) if item['source'] == 'discovered')['verified']
    events = []
    outputs = downloader.download(payload, out, state, events.append)
    assert len(outputs) == 1 and outputs[0].suffix == '.' + output_format
    assert outputs[0].stat().st_size > 100
    downloader._media_check(outputs[0], downloader._ffmpeg(), output_format == 'mp4')
    assert events[-1]['type'] == 'complete' and events[-1]['verified']
    transfers = [item for item in events if item['type'] == 'progress']
    assert transfers and transfers[-1]['downloaded_bytes'] == (fixture / 'fixture.mp4').stat().st_size
    assert transfers[0]['downloaded_bytes'] == 0 and transfers[0]['speed_bps'] is None
    assert next(i for i, item in enumerate(events) if item['type'] == 'probe') < next(i for i, item in enumerate(events) if item['type'] == 'progress')
    row = next(item for item in downloader.domain_routes(state) if item['source'] == 'discovered')
    assert row['verified'] and row['success_count'] == 1 and row['successful_connection']['mode'] == 'direct'
    assert len(list(out.iterdir())) == 1  # No temporary or incomplete files published.


def test_public_html_candidates_are_observed_not_model_urls(media_server, tmp_path):
    base, _, _ = media_server
    candidates, final, title = downloader._page_candidates(base + '/page.html', downloader.Connection('direct'))
    assert title == 'Public fixture'
    assert candidates[0]['url'] == base + '/fixture.mp4'
    with pytest.raises(downloader.NeedsStrategy) as caught:
        downloader._request_strategy(base + '/page.html', {'connection': 'direct'}, tmp_path, [], candidates)
    request = caught.value.request
    assert 'url' not in request['candidates'][0]
    strategy = {'request_id': request['request_id'], 'method': 'direct_media', 'connection': 'direct', 'candidate_id': candidates[0]['id']}
    method, connection, target = downloader._strategy_attempt(base + '/page.html', {'connection': 'direct', 'strategy': strategy}, tmp_path)
    assert method == 'direct_media' and target == base + '/fixture.mp4'
    with pytest.raises(ValueError):
        downloader._strategy_attempt(base + '/page.html', {'strategy': {**strategy, 'url': 'https://attacker.example/video'}}, tmp_path)
    with pytest.raises(ValueError):
        downloader._strategy_attempt(base + '/other.html', {'strategy': strategy}, tmp_path)


def test_real_separate_dash_tracks_merge_and_cumulative_progress(media_server, tmp_path):
    base, fixture, _ = media_server
    subprocess.run([downloader._ffmpeg(), '-v', 'error', '-nostdin', '-y', '-i', str(fixture / 'fixture.mp4'),
                    '-map', '0:v:0', '-map', '0:a:0', '-c', 'copy', '-f', 'dash', str(fixture / 'separate.mpd')], check=True)
    events = []
    outputs = downloader.download({'url': base + '/separate.mpd', 'connection': 'direct', 'llm_enabled': False},
                                  tmp_path / 'out', tmp_path / 'state', events.append)
    assert outputs[0].suffix == '.mp4'
    progress = [event for event in events if event['type'] == 'progress']
    assert progress and max(event['tracks_total'] for event in progress) == 2
    finished = [event for event in progress if event['tracks_finished'] == 2]
    assert finished, progress
    assert finished[-1]['downloaded_bytes'] == finished[-1]['total_bytes']
    assert all(a['downloaded_bytes'] <= b['downloaded_bytes'] for a, b in zip(progress, progress[1:]))
    # Both tracks are decoded by the same output, not two files mistaken for a merge.
    decoded = subprocess.run([downloader._ffmpeg(), '-hide_banner', '-i', str(outputs[0]), '-t', '0.1', '-f', 'null', '-'], capture_output=True, text=True)
    assert decoded.returncode == 0 and 'Video:' in decoded.stderr and 'Audio:' in decoded.stderr


def test_failed_download_does_not_create_verified_route_or_publish_output(media_server, tmp_path):
    base, _, _ = media_server
    state, out = tmp_path / 'state', tmp_path / 'out'
    events = []
    with pytest.raises(downloader.NeedsStrategy) as caught:
        downloader.download({'url': base + '/missing.mp4', 'connection': 'direct'}, out, state, events.append)
    assert caught.value.request['request_id']
    assert not list(out.iterdir())
    assert not any(row['verified'] for row in downloader.domain_routes(state))
    assert not any(event['type'] == 'complete' for event in events)


@pytest.mark.parametrize('kind', ['json_path', 'meta'])
def test_verified_new_public_rule_works_for_later_url_with_llm_disabled(media_server, tmp_path, kind):
    base, fixture, _ = media_server
    (fixture / 'second.mp4').write_bytes((fixture / 'fixture.mp4').read_bytes())
    if kind == 'json_path':
        def document(media):
            data = json.dumps({'publication': {'primary': {'stream_location': '/' + media}}})
            return '<html><script id="asset-state" type="application/json">' + data + '</script></html>'
        rule = {'kind': 'json_path', 'script_id': 'asset-state', 'path': ['publication', 'primary', 'stream_location']}
    else:
        def document(media):
            return '<html><meta name="publication:stream" content="/' + media + '"></html>'
        rule = {'kind': 'meta', 'attribute': 'name', 'key': 'publication:stream'}
    (fixture / 'first.html').write_text(document('fixture.mp4'))
    (fixture / 'second.html').write_text(document('second.mp4'))
    state = tmp_path / 'state'
    with pytest.raises(downloader.NeedsStrategy) as caught:
        downloader.download({'url': base + '/first.html', 'connection': 'direct'}, tmp_path / 'failed', state, lambda _: None)
    request = caught.value.request
    assert request['page_evidence']
    if kind == 'json_path':
        assert request['page_evidence'][0]['json_url_fields'][0]['path'] == rule['path']
    else:
        assert request['page_evidence'][0]['meta'][0]['key'] == rule['key']
    strategy = {'request_id': request['request_id'], 'method': 'public_page', 'connection': 'direct', 'extraction_rule': rule}
    first = downloader.download({'url': base + '/first.html', 'connection': 'direct', 'strategy': strategy}, tmp_path / 'first-out', state, lambda _: None)
    assert first[0].stat().st_size > 0
    row = next(item for item in downloader.domain_routes(state) if item['source'] == 'discovered')
    assert row['successful_extraction_rule'] == rule and row['learned_from'] == 'host_strategy'
    assert 'candidate_id' not in json.dumps(row)
    events = []
    second = downloader.download({'url': base + '/second.html', 'connection': 'direct', 'llm_enabled': False}, tmp_path / 'second-out', state, events.append)
    assert second[0].stat().st_size > 0
    attempts = [item for item in events if item['type'] == 'attempt' and item['phase'] == 'probing']
    assert len(attempts) == 1 and attempts[0]['method'] == 'public_page'
    assert next(item for item in downloader.domain_routes(state) if item['source'] == 'discovered')['success_count'] == 2


def test_cookie_import_is_explicit_read_only_scoped_and_not_exposed(tmp_path, monkeypatch):
    cookie_file = tmp_path / 'private-cookies.txt'
    secret = 'do-not-echo-this-test-value'
    original = '# Netscape HTTP Cookie File\n.youtube.com\tTRUE\t/\tTRUE\t0\tSESSION\t' + secret + '\n.attacker.example\tTRUE\t/\tTRUE\t0\tOTHER\tunrelated\n'
    cookie_file.write_text(original)
    payload = {'_cookie_file': str(cookie_file), '_cookie_domain': 'youtube.com'}
    jar = downloader._cookie_jar(payload, 'https://www.youtube.com/watch?v=public')
    assert len(list(jar)) == 1 and next(iter(jar)).domain == '.youtube.com'
    assert jar.filename is None
    matched = urllib.request.Request('https://www.youtube.com/watch?v=public')
    unrelated = urllib.request.Request('https://attacker.example/video')
    jar.add_cookie_header(matched)
    jar.add_cookie_header(unrelated)
    assert secret in matched.get_header('Cookie') and unrelated.get_header('Cookie') is None
    with downloader._PublicYDL(downloader._ydl_options(downloader.Connection('direct'))) as ydl:
        ydl.cookiejar = jar
        ydl.save_cookies()
    assert cookie_file.read_text() == original
    with pytest.raises(ValueError):
        downloader._cookie_jar(payload, 'https://www.douyin.com/video/1')
    with pytest.raises(ValueError):
        downloader._cookie_jar({'_cookie_file': str(cookie_file), '_cookie_domain': 'attacker.example'}, 'https://attacker.example/video')
    with pytest.raises(downloader.NeedsStrategy) as caught:
        downloader._request_strategy('https://www.youtube.com/watch?v=public', {**payload, 'connection': 'direct'}, tmp_path / 'state', [], [])
    assert secret not in json.dumps(caught.value.request)
    assert str(cookie_file) not in json.dumps(caught.value.request)
    assert '_cookie' not in json.dumps(caught.value.request)


def test_errors_redact_private_paths_credentials_and_token_urls():
    message = 'cannot read "/Users/alice/My Private Files/cookies.txt"; URL https://example.com/token-secret/video.mp4?token=private; authorization=BearerSecret'
    cleaned = downloader._error_text(message)
    assert all(secret not in cleaned for secret in ('alice', 'My Private', 'cookies.txt', 'token-secret', 'private', 'BearerSecret'))
    assert 'https://example.com' in cleaned
    assert 'highly-secret' not in downloader._error_text('Authorization: Bearer highly-secret')


def test_proxy_fallback_uses_actual_proxy_and_remembers_only_valid_output(media_server, tmp_path, monkeypatch):
    base, _, _ = media_server
    proxy_requests = []
    class Forward(SimpleHTTPRequestHandler):
        def log_message(self, *args):
            pass
        def do_HEAD(self):
            self.forward('HEAD')
        def do_GET(self):
            self.forward('GET')
        def forward(self, method):
            proxy_requests.append(self.path)
            try:
                opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
                with opener.open(urllib.request.Request(self.path, method=method), timeout=5) as response:
                    self.send_response(response.status)
                    for key, value in response.headers.items():
                        if key.lower() not in ('connection', 'transfer-encoding'):
                            self.send_header(key, value)
                    self.end_headers()
                    if method == 'GET':
                        self.wfile.write(response.read())
            except Exception:
                self.send_error(502)
    proxy = ThreadingHTTPServer(('127.0.0.1', 0), Forward)
    thread = threading.Thread(target=proxy.serve_forever, daemon=True)
    thread.start()
    original_metadata = downloader._metadata
    def direct_fails(url, connection, *args, **kwargs):
        if connection.mode == 'direct':
            raise downloader.DownloadError('fixture: direct transport unavailable')
        return original_metadata(url, connection, *args, **kwargs)
    monkeypatch.setattr(downloader, '_metadata', direct_fails)
    try:
        events = []
        downloader.download({'url': base + '/fixture.mp4', 'connection': 'auto', 'proxy_url': f'http://127.0.0.1:{proxy.server_port}', 'llm_enabled': False},
                            tmp_path / 'out', tmp_path / 'state', events.append)
        assert proxy_requests and all(item.startswith(base) for item in proxy_requests)
        attempts = [item for item in events if item['type'] == 'attempt' and item['phase'] == 'probing']
        assert [item['connection']['mode'] for item in attempts] == ['direct', 'direct', 'direct', 'proxy']
        row = next(item for item in downloader.domain_routes(tmp_path / 'state') if item['source'] == 'discovered')
        assert row['successful_connection'] == {'mode': 'proxy', 'proxy': f'http://127.0.0.1:{proxy.server_port}'}
    finally:
        proxy.shutdown()
        proxy.server_close()
        thread.join(timeout=2)

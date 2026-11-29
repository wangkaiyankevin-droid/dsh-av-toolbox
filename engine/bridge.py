"""Private one-job worker. Only the DSH plugin launches this program."""
from pathlib import Path
import json
import sys



def send(event):
    print(json.dumps(event, ensure_ascii=False, allow_nan=False), flush=True)


def describe(path):
    from media import probe_media
    try:
        return probe_media(path)
    except Exception:
        return {"duration": None, "has_audio": False, "has_video": False}


def main(request):
    action = request['action']
    state = Path(request['state'])
    payload = request.get('params', {})
    if action in ('download', 'probe', 'identify'):
        from downloader import normalize_url, _domain
        domain = _domain(normalize_url(payload.get('url', '')))
        if domain in ('bilibili.com', 'douyin.com', 'youtube.com'):
            credential = state / 'website-sessions' / (domain + '.txt')
            if credential.is_file():
                payload = dict(payload, _cookie_domain=domain, _cookie_file=str(credential))
    inputs = [Path(p) for p in request.get('inputs', [])]
    if action == 'describe':
        return describe(inputs[0])
    if action == 'routes':
        from downloader import domain_routes
        return domain_routes(state, payload.get('domain_connections'))
    if action == 'voices':
        from media import voice_list
        return voice_list(state)
    if action == 'tts_models':
        from media import tts_models
        return tts_models(state)
    if action == 'voice_delete':
        from media import voice_delete
        voice_delete(payload['id'], state)
        return {"ok": True}
    if action == 'photos':
        from media import photos_import
        return photos_import([(Path(still), Path(mov)) for still, mov in request['pairs']])
    if action in ('probe', 'identify'):
        from downloader import probe, NeedsStrategy
        try:
            return probe(payload, state, identify=action == 'identify')
        except NeedsStrategy as error:
            send({'type': 'needs_strategy', 'request': error.request})
            return None
    out = Path(request['out'])
    out.mkdir(parents=True, exist_ok=False)
    if action == 'download':
        from downloader import download, NeedsStrategy
        try:
            paths = download(payload, out, state, send)
        except NeedsStrategy as error:
            send({"type": "needs_strategy", "request": error.request})
            return None
    else:
        from media import run
        paths = run(action, payload, inputs, out, state, send)
    files = []
    for value in paths:
        path = Path(value).resolve()
        if not path.is_relative_to(out.resolve()) or not path.is_file() or not path.stat().st_size:
            raise ValueError('输出文件校验失败。')
        files.append({"path": str(path), **describe(path)})
    return files


if __name__ == '__main__':
    try:
        result = main(json.load(sys.stdin))
        send({"type": "result", "value": result})
    except Exception as error:
        send({"type": "error", "message": str(error)[:900] or '处理失败。'})
        sys.exit(1)

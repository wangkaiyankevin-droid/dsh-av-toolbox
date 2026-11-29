"""Bounded public-source verification. Outputs stay under tests/artifacts/."""
import importlib.util
import json
import multiprocessing
from pathlib import Path
import sys
import tempfile
import time

ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location('download_smoke_engine', ROOT / 'engine/downloader.py')
engine = importlib.util.module_from_spec(spec)
sys.modules[spec.name] = engine
spec.loader.exec_module(engine)

SOURCES = {
    'public_mp4': 'https://www.w3schools.com/html/mov_bbb.mp4',
    'bilibili': 'https://www.bilibili.com/video/BV17x411w7KC/',
    'youtube': 'https://www.youtube.com/watch?v=jNQXAC9IVRw',
    'douyin': r'9.99 复制打开抖音，看看【差评前沿部的作品】还在北美豆包？Gemini早就进化成怪物 # Ge... https\://v.douyin.com/Dj3bgO8JWUo/ ',
}


def run_one(name, source, folder):
    folder = Path(folder)
    folder.mkdir(parents=True, exist_ok=True)
    started = time.monotonic()
    report = {'name': name, 'source': source, 'normalized_url': engine.normalize_url(source), 'timestamp': engine._now()}
    payload = {'url': source, 'quality': '480', 'format': 'mp4', 'connection': 'auto', 'llm_enabled': False}
    events = []
    try:
        metadata = engine.probe(payload, folder / 'state')
        report['probe'] = metadata
        (folder / 'result.json').write_text(json.dumps(report, ensure_ascii=False, indent=2))
        size = metadata.get('total_bytes')
        if metadata['status'] == 'ready' and size and size <= 15 * 1024 * 1024:
            outputs = engine.download(payload, folder / 'output', folder / 'state', events.append)
            report['download'] = {'status': 'verified', 'outputs': [{'name': item.name, 'bytes': item.stat().st_size} for item in outputs],
                                  'final_event': events[-1], 'progress_events': sum(item['type'] == 'progress' for item in events)}
        else:
            report['download'] = {'status': 'not_attempted', 'reason': 'probe unavailable or exceeds bounded 15 MiB download budget / unknown total'}
    except Exception as error:
        report['error'] = engine._error_text(error)
        report['error_code'] = getattr(error, 'code', type(error).__name__)
    report['elapsed_seconds'] = round(time.monotonic() - started, 2)
    (folder / 'result.json').write_text(json.dumps(report, ensure_ascii=False, indent=2))
    (folder / 'events.json').write_text(json.dumps(events, ensure_ascii=False, indent=2))


if __name__ == '__main__':
    folder = Path(tempfile.mkdtemp(prefix='dsh-download-smoke-private-'))
    evidence = []
    selected = sys.argv[1:] or list(SOURCES)
    processes = []
    for name in selected:
        process = multiprocessing.Process(target=run_one, args=(name, SOURCES[name], str(folder / name)))
        process.start()
        processes.append((name, process, time.monotonic()))
    while processes:
        remaining = []
        for name, process, started in processes:
            if process.is_alive() and time.monotonic() - started < 110:
                remaining.append((name, process, started))
                continue
            if process.is_alive():
                process.terminate()
                process.join(3)
                if process.is_alive():
                    process.kill()
                print(name, 'TIMEOUT (110 seconds)', flush=True)
            else:
                process.join()
                path = folder / name / 'result.json'
                data = json.loads(path.read_text()) if path.exists() else {}
                probe, download = data.get('probe', {}), data.get('download', {})
                evidence.append({'name': name, 'timestamp': data.get('timestamp'), 'source': SOURCES[name],
                                 'probe_status': probe.get('status'), 'probe_total_bytes': probe.get('total_bytes'),
                                 'connection': probe.get('connection'), 'method': probe.get('method'),
                                 'attempts': probe.get('attempts'), 'download_status': download.get('status'),
                                 'outputs': download.get('outputs', []), 'error': data.get('error'),
                                 'elapsed_seconds': data.get('elapsed_seconds')})
                print(json.dumps({'name': name, 'probe': data.get('probe', {}).get('status'),
                                  'download': data.get('download', {}).get('status'), 'error': data.get('error'),
                                  'elapsed_seconds': data.get('elapsed_seconds')}, ensure_ascii=False), flush=True)
        processes = remaining
        if remaining:
            time.sleep(.5)
    evidence_dir = ROOT / 'tests/artifacts'
    evidence_dir.mkdir(parents=True, exist_ok=True)
    (evidence_dir / 'download-live-results.json').write_text(json.dumps(evidence, ensure_ascii=False, indent=2))
    print('Media and runtime state kept outside the project:', folder, flush=True)

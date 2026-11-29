"""DSH local media engine. No HTTP/model API, UI, or implicit Photos writes."""
from __future__ import annotations
from contextlib import contextmanager
from datetime import datetime, timezone
import fcntl
import hashlib
import json
import math
import os
from pathlib import Path
import re
import shutil
import selectors
import subprocess
import threading
import time
import uuid

ROOT = Path(__file__).resolve().parent
SOURCE_MODELS = Path(os.environ.get('AV_TOOLBOX_MODEL_ROOT', Path.home() / 'Library/Application Support/DSH-AV-Toolbox/models'))
CUSTOM_MODEL = Path.home() / 'Library/Application Support/DSH-AV-Toolbox/models/custom-voice'
_compile_lock = threading.Lock()


def _now():
    return datetime.now(timezone.utc).isoformat()


def _json(path):
    return json.loads(Path(path).read_text(encoding='utf-8'))


def _save(path, data):
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name('.' + path.name + '-' + uuid.uuid4().hex)
    try:
        tmp.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding='utf-8')
        os.replace(tmp, path)
    finally:
        tmp.unlink(missing_ok=True)


def model_settings(state):
    settings = {'python': str(SOURCE_MODELS / 'venv/bin/python'),
                'asr_path': str(SOURCE_MODELS / 'asr_model'), 'tts_path': str(SOURCE_MODELS / 'model'),
                'custom_tts_path': str(CUSTOM_MODEL)}
    config = Path(state) / 'model-settings.json'
    if config.is_file():
        settings.update({k: str(v) for k, v in _json(config).items() if k in settings and v})
    return settings


def qwen_checkpoint(path, variant):
    root = Path(path)
    config_file = root / 'config.json'
    if not config_file.is_file() or not any(root.glob('*.safetensors')):
        raise ValueError(f'找不到本机 {variant} 模型权重，请检查本地模型路径')
    config = _json(config_file)
    if (config.get('model_type'), config.get('tts_model_size'), config.get('tts_model_type')) != ('qwen3_tts', '1b7', variant):
        raise ValueError(f'此配音功能需要 Qwen3-TTS 1.7B {variant} 权重，请检查本地模型路径')
    name = 'CustomVoice' if variant == 'custom_voice' else 'Base'
    bits = config.get('quantization', {}).get('bits')
    return f'Qwen3-TTS 1.7B {name}' + (f' · {bits}-bit' if bits else '')


def tts_models(state):
    settings = model_settings(state)
    result = {}
    for variant, field in [('custom_voice', 'custom_tts_path'), ('base', 'tts_path')]:
        try:
            result[variant] = qwen_checkpoint(settings[field], variant)
        except (ValueError, OSError) as error:
            result[variant] = str(error)
    return result


def _model_signature(settings):
    model = Path(settings['tts_path']).resolve()
    if not (model / 'config.json').is_file():
        raise ValueError('本地音色模型目录不存在')
    return hashlib.sha256((str(model) + (model / 'config.json').read_text()).encode()).hexdigest()


def _ffmpeg():
    if os.environ.get('DSH_AV_FFMPEG'):
        return os.environ['DSH_AV_FFMPEG']
    try:
        import imageio_ffmpeg
        return imageio_ffmpeg.get_ffmpeg_exe()
    except ImportError:
        found = shutil.which('ffmpeg')
        if found:
            return found
    raise RuntimeError('找不到本地 FFmpeg，请安装 imageio-ffmpeg')


def _execute(args, timeout=600):
    result = subprocess.run([str(x) for x in args], capture_output=True, text=True, timeout=timeout)
    if result.returncode:
        raise RuntimeError((result.stderr or result.stdout or '本地处理失败')[-1800:].strip())
    return result


def _native():
    source = ROOT / 'native/media_native.swift'
    binary = ROOT / 'runtime/media_native'
    with _compile_lock:
        if not binary.is_file() or binary.stat().st_mtime < source.stat().st_mtime:
            binary.parent.mkdir(parents=True, exist_ok=True)
            tmp = binary.with_name('media_native-' + uuid.uuid4().hex)
            try:
                _execute(['/usr/bin/swiftc', '-O', '-swift-version', '5', source,
                          '-Xlinker', '-sectcreate', '-Xlinker', '__TEXT', '-Xlinker', '__info_plist',
                          '-Xlinker', ROOT / 'native/PhotosInfo.plist', '-o', tmp], timeout=180)
                os.replace(tmp, binary)
            finally:
                tmp.unlink(missing_ok=True)
    return binary


def probe_media(path):
    path = Path(path).resolve()
    if not path.is_file():
        return {'duration': None, 'has_audio': False, 'has_video': False}
    # AVFoundation gives exact rational track duration, including very short clips.
    try:
        return json.loads(_execute([_native(), 'probe', path], timeout=30).stdout)
    except (RuntimeError, subprocess.TimeoutExpired, json.JSONDecodeError):
        # Formats unsupported by AVFoundation may still be usable by FFmpeg.
        result = subprocess.run([_ffmpeg(), '-hide_banner', '-nostdin', '-i', str(path)], capture_output=True, text=True, timeout=30)
        log = result.stderr
        match = re.search(r'Duration: (\d+):(\d+):(\d+(?:\.\d+)?)', log)
        duration = sum(float(v) * scale for v, scale in zip(match.groups(), (3600, 60, 1))) if match else None
        return {'duration': duration, 'has_audio': bool(re.search(r'Stream[^\n]+Audio:', log)),
                'has_video': bool(re.search(r'Stream[^\n]+Video:', log))}


def _safe_name(value):
    return re.sub(r'[\x00-\x1f<>:"/\\|?*]', '_', str(value)).strip(' .')[:90] or '文件'


def _target(out, name, suffix):
    stem = _safe_name(name)
    result = out / (stem + suffix)
    i = 2
    while result.exists():
        result = out / f'{stem}_{i}{suffix}'
        i += 1
    return result


def _audio(path, target, rate=24000):
    target.parent.mkdir(parents=True, exist_ok=True)
    _execute([_ffmpeg(), '-hide_banner', '-loglevel', 'error', '-nostdin', '-y', '-i', path,
              '-map', '0:a:0', '-vn', '-ac', '1', '-ar', str(rate), '-c:a', 'pcm_s16le', target])
    return target


def _model(request, state, work, emit):
    settings = model_settings(state)
    interpreter = Path(settings['python'])
    if not interpreter.is_file():
        raise ValueError('本地语音模型运行环境不存在')
    req = work / ('request-' + uuid.uuid4().hex + '.json')
    _save(req, request)
    # Parent task cancellation terminates the containing engine process group.
    env = dict(os.environ, HF_HUB_OFFLINE='1', TRANSFORMERS_OFFLINE='1', HF_DATASETS_OFFLINE='1')
    error_path = work / ('worker-' + uuid.uuid4().hex + '.log')
    with error_path.open('w') as errors:
        process = subprocess.Popen([str(interpreter), str(ROOT / 'voice_worker.py'), str(req)],
                                   stdout=subprocess.PIPE, stderr=errors, text=True, env=env)
        selector = selectors.DefaultSelector()
        selector.register(process.stdout, selectors.EVENT_READ)
        started = time.monotonic()
        try:
            while selector.get_map():
                if time.monotonic() - started > 7200:
                    raise TimeoutError('本地模型处理超过 2 小时，请缩短输入')
                for key, _ in selector.select(timeout=.25):
                    line = key.fileobj.readline()
                    if not line:
                        selector.unregister(key.fileobj)
                        continue
                    try:
                        event = json.loads(line)
                        if isinstance(event, dict) and event.get('type') in ('progress', 'phase'):
                            emit(event)
                    except json.JSONDecodeError:
                        pass
            process.wait(timeout=10)
        finally:
            selector.close()
            process.stdout.close()
            if process.poll() is None:
                process.kill()
                process.wait()
    if process.returncode:
        raise RuntimeError((error_path.read_text() or '本地模型运行失败')[-1800:].strip())


def _voice_root(voice_id, state):
    if not re.fullmatch(r'voice_[0-9a-f]{32}', str(voice_id)):
        raise ValueError('音色标识无效')
    root = Path(state).resolve() / 'voices'
    if root.is_symlink():
        raise ValueError('音色存储目录不能是符号链接')
    target = root / voice_id
    if target.is_symlink() or (target.exists() and not target.resolve().is_relative_to(root)):
        raise ValueError('音色目录无效')
    return target


@contextmanager
def _voice_lock(voice_id, state):
    locks = Path(state) / 'voices/.locks'
    locks.mkdir(parents=True, exist_ok=True)
    with (locks / _lock_name(voice_id)).open('a') as file:
        fcntl.flock(file.fileno(), fcntl.LOCK_EX)
        try:
            yield
        finally:
            fcntl.flock(file.fileno(), fcntl.LOCK_UN)


def _lock_name(voice_id):
    # A bounded set of shared synchronization files does not retain deleted
    # voice identifiers. Never unlink active per-voice locks (inode race).
    shard = int(hashlib.sha256(voice_id.encode()).hexdigest()[:8], 16) % 64
    return f'shard-{shard:02d}.lock'


def _voice_info(voice_id, state):
    root = _voice_root(voice_id, state)
    if not (root / 'voice.json').is_file():
        raise ValueError('音色不存在或已删除')
    info = _json(root / 'voice.json')
    # Validate every persisted relative path before using it.
    for name in [info['embedding'], info['report']] + [s[k] for s in info['samples'] for k in ('original', 'audio')]:
        path = (root / name).resolve()
        if not path.is_relative_to(root.resolve()) or not path.is_file():
            raise ValueError('音色文件缺失或路径无效，请重新训练')
    return root, info


def voice_list(state):
    _cleanup_abandoned_training(state)
    values = []
    custom = Path(model_settings(state)['custom_tts_path']) / 'config.json'
    if custom.is_file():
        speakers = _json(custom).get('talker_config', {}).get('spk_id', {})
        for speaker in sorted(speakers, key=lambda x: (x.lower() != 'serena', x)):
            values.append({'id': 'builtin:' + speaker, 'name': speaker.title(), 'builtin': True,
                           'deletable': False, 'revision': 0, 'sample_count': 0, 'samples': []})
    root = Path(state) / 'voices'
    if root.is_dir():
        for path in sorted(root.glob('voice_*/voice.json')):
            try:
                voice_root, info = _voice_info(path.parent.name, state)
                values.append(dict(info, builtin=False, deletable=True, path=str(voice_root)))
            except (ValueError, KeyError, OSError):
                continue
    return values


def voice_delete(voice_id, state):
    root = _voice_root(voice_id, state)
    with _voice_lock(voice_id, state):
        if not root.exists():
            raise ValueError('音色不存在或已删除')
        trash = root.with_name('.deleted-' + voice_id + '-' + uuid.uuid4().hex)
        os.replace(root, trash)
        shutil.rmtree(trash)
        for stage in root.parent.glob('.training-' + voice_id + '-*'):
            shutil.rmtree(stage)
    return {'id': voice_id, 'deleted': True}


def _cleanup_abandoned_training(state):
    """Reap killed-worker staging only after proving its voice lock is free."""
    root = Path(state) / 'voices'
    if not root.is_dir():
        return
    for stage in root.glob('.training-voice_*-*'):
        match = re.fullmatch(r'\.training-(voice_[0-9a-f]{32})-[0-9a-f]{32}', stage.name)
        if not match:
            continue
        voice_id = match.group(1)
        lock = root / '.locks' / _lock_name(voice_id)
        lock.parent.mkdir(parents=True, exist_ok=True)
        with lock.open('a') as file:
            try:
                fcntl.flock(file.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                continue
            try:
                shutil.rmtree(stage, ignore_errors=True)
                committed = root / voice_id / 'voice.json'
                if committed.is_file():
                    info = _json(committed)
                    samples = {s['id'] for s in info['samples']}
                    for child in (committed.parent / 'samples').iterdir():
                        if child.name not in samples:
                            shutil.rmtree(child)
                    for child in (committed.parent / 'versions').iterdir():
                        if child.name.startswith('v') and child.name[1:].isdigit() and int(child.name[1:]) > info['revision']:
                            shutil.rmtree(child)
            finally:
                fcntl.flock(file.fileno(), fcntl.LOCK_UN)


def _train(action, payload, inputs, out, state, work, emit):
    voice_id = str(payload.get('voice_id') or '') if action == 'voice_append' else 'voice_' + uuid.uuid4().hex
    root = _voice_root(voice_id, state)
    with _voice_lock(voice_id, state):
        prior = None
        if action == 'voice_append':
            root, prior = _voice_info(voice_id, state)
        name = str(payload.get('name') or (prior or {}).get('name') or '').strip()
        if not name or len(name) > 80:
            raise ValueError('音色名称需为 1–80 个字符')
        settings = model_settings(state)
        qwen_checkpoint(settings['tts_path'], 'base')
        signature = _model_signature(settings)
        revision = (prior or {}).get('revision', 0) + 1
        stage = root.parent / ('.training-' + voice_id + '-' + uuid.uuid4().hex)
        stage.mkdir(parents=True)
        try:
            previous_samples = (prior or {}).get('samples', [])
            samples, seen = [], {s['sha256'] for s in previous_samples}
            input_digests = []
            for path in inputs:
                with path.open('rb') as source:
                    digest = hashlib.file_digest(source, 'sha256').hexdigest()
                input_digests.append(digest)
                if digest in seen:
                    continue
                seen.add(digest)
                sample_id = 'sample_' + uuid.uuid4().hex
                folder = stage / 'samples' / sample_id
                folder.mkdir(parents=True)
                original = folder / ('original' + path.suffix.lower())
                shutil.copy2(path, original)
                audio = _audio(path, folder / 'audio.wav')
                media = probe_media(audio)
                duration = media['duration']
                if not duration or duration < 1:
                    raise ValueError(f'{path.name} 的音色样本不足 1 秒')
                if duration > 600:
                    raise ValueError('单份音色样本最多 10 分钟，请先裁剪')
                samples.append({'id': sample_id, 'name': path.name, 'sha256': digest, 'duration': duration,
                                'original': str(original.relative_to(stage)), 'audio': str(audio.relative_to(stage)),
                                'created_at': _now(), 'reference_text': str(payload.get('reference_text') or '')})
            if not samples:
                raise ValueError('请添加新的音视频样本，重复文件不会重复训练')
            version = stage / 'versions' / f'v{revision}'
            version.mkdir(parents=True)
            embedding, report = version / 'speaker.npz', version / 'training.json'
            emit({'type': 'phase', 'message': '正在提取并训练音色特征'})
            compatible = prior and prior.get('model_signature') == signature
            historical = [dict(s, path=str(root / s['audio'])) for s in previous_samples] if not compatible else []
            _model({'action': 'train', 'model': settings['tts_path'],
                    'previous': str(root / prior['embedding']) if compatible else None,
                    'samples': historical + [dict(s, path=str(stage / s['audio'])) for s in samples],
                    'output': str(embedding), 'report': str(report)}, state, work, emit)
            training = _json(report)
            info = {'id': voice_id, 'name': name, 'revision': revision,
                    'created_at': (prior or {}).get('created_at', _now()), 'updated_at': _now(),
                    'sample_count': len(previous_samples) + len(samples),
                    'segment_count': training['segment_count'], 'training_method': training['method'],
                    'embedding': str(embedding.relative_to(stage)), 'report': str(report.relative_to(stage)),
                    'model_signature': signature, 'samples': previous_samples + samples,
                    'last_training': {k: v for k, v in training.items() if k != 'loss_history'}}
            _save(stage / 'voice.json', info)
            if prior:
                moved = []
                try:
                    for sample in samples:
                        target = root / 'samples' / sample['id']
                        shutil.move(str(stage / 'samples' / sample['id']), str(target))
                        moved.append(target)
                    target = root / 'versions' / f'v{revision}'
                    shutil.move(str(version), str(target))
                    moved.append(target)
                    os.replace(stage / 'voice.json', root / 'voice.json')
                except BaseException:
                    for target in moved:
                        shutil.rmtree(target, ignore_errors=True)
                    raise
            else:
                os.replace(stage, root)
            by_digest = {s['sha256']: s['id'] for s in info['samples']}
            emit({'type': 'progress', 'message': '音色训练完成', 'percent': 100, 'voice_id': voice_id,
                  'sample_ids': [by_digest[digest] for digest in input_digests]})
            return []
        finally:
            shutil.rmtree(stage, ignore_errors=True)


def _subtitle(data, fmt):
    if fmt == 'txt':
        return str(data.get('text', '')).strip() + '\n'
    def timecode(sec):
        ms = max(0, round(float(sec) * 1000))
        h, ms = divmod(ms, 3600000)
        m, ms = divmod(ms, 60000)
        s, ms = divmod(ms, 1000)
        return f'{h:02d}:{m:02d}:{s:02d}{"," if fmt == "srt" else "."}{ms:03d}'
    lines = ['WEBVTT\n'] if fmt == 'vtt' else []
    for segment in data.get('segments', []):
        text = str(segment.get('text', '')).strip()
        if not text or segment['end'] <= segment['start']:
            continue
        lines.append(f'{len(lines) + 1}\n' if fmt == 'srt' else '')
        lines[-1] += f'{timecode(segment["start"])} --> {timecode(segment["end"])}\n{text}\n'
    return '\n'.join(lines)


def _text_segments(text, limit=600):
    """Keep ordered sentence content; split very long sentences at whitespace."""
    parts = re.split(r'(?<=[。！？!?；;\n])|(?<=[.])\s+', text)
    segments, current = [], ''
    for part in parts:
        while len(part) > limit:
            if current.strip():
                segments.append(current.strip())
                current = ''
            cut = part.rfind(' ', 0, limit + 1)
            if cut < limit // 2:
                cut = limit
            segments.append(part[:cut].strip())
            part = part[cut:].lstrip()
        if len(current) + len(part) + 1 > limit and current.strip():
            segments.append(current.strip())
            current = ''
        current += (' ' if current and part else '') + part
    if current.strip():
        segments.append(current.strip())
    return segments


def run(action, payload, inputs, out, state, emit):
    out, state = Path(out).resolve(), Path(state).resolve()
    inputs = [Path(p).resolve() for p in inputs]
    out.mkdir(parents=True, exist_ok=True)
    state.mkdir(parents=True, exist_ok=True)
    work = out / '.work' / uuid.uuid4().hex
    work.mkdir(parents=True)
    emit = emit or (lambda event: None)
    outputs = []
    try:
        if any(not p.is_file() for p in inputs):
            raise ValueError('输入文件不存在')
        if action != 'tts' and not inputs:
            raise ValueError('请先选择音视频文件')
        if action in ('voice_create', 'voice_append'):
            return _train(action, payload, inputs, out, state, work, emit)
        if action == 'tts':
            text = str(payload.get('text') or '').strip()
            if not text:
                raise ValueError('请输入需要配音的指定文字')
            spec = _json(ROOT / 'tts-parameters.json')
            options = {k: payload.get('tts_options', {}).get(k, rule['default']) for k, rule in spec.items()}
            for k, value in options.items():
                rule = spec[k]
                if type(value) not in (float, int) or not rule['min'] <= value <= rule['max'] or (rule['step'] == 1 and int(value) != value):
                    raise ValueError(f"{rule['label']}超出可用范围")
                if rule['step'] == 1:
                    options[k] = int(value)
            segments = _text_segments(text, options['segment_chars'])
            settings = model_settings(state)
            voice_id = str(payload.get('voice_id') or '')
            if not voice_id:
                voices = voice_list(state)
                voice_id = next((v['id'] for v in voices if v.get('builtin')), '')
            dest = _target(out, '配音', '.wav')
            raw = dest if options['speed'] == 1 else work / 'original.wav'
            req = {'action': 'tts', 'text': text, 'texts': segments,
                   'generation': {k: options[k] for k in ('temperature', 'top_k', 'top_p', 'repetition_penalty', 'max_tokens')},
                   'seed': options['seed'], 'language': payload.get('language', 'Chinese'), 'output': str(raw)}
            variant = 'custom_voice' if voice_id.startswith('builtin:') else 'base'
            model = qwen_checkpoint(settings['custom_tts_path' if variant == 'custom_voice' else 'tts_path'], variant)
            if voice_id.startswith('builtin:'):
                if voice_id not in {v['id'] for v in voice_list(state) if v.get('builtin')}:
                    raise ValueError('所选预置音色不存在')
                req.update(model=settings['custom_tts_path'], speaker=voice_id.split(':', 1)[1], instruct=payload.get('instruct') or None)
            elif voice_id:
                with _voice_lock(voice_id, state):
                    root, info = _voice_info(voice_id, state)
                    # Snapshot files under lock so deletion after this point does
                    # not invalidate a running generation's immutable inputs.
                    copied = work / 'speaker.npz'
                    if info.get('model_signature') == _model_signature(settings):
                        shutil.copy2(root / info['embedding'], copied)
                    else:
                        emit({'type': 'phase', 'message': '正在用新模型从原始样本重建音色'})
                        _model({'action': 'train', 'model': settings['tts_path'],
                                'samples': [dict(s, path=str(root / s['audio'])) for s in info['samples']],
                                'output': str(copied), 'report': str(work / 'training.json')}, state, work, emit)
                    reference = work / 'reference.wav'
                    shutil.copy2(root / info['samples'][0]['audio'], reference)
                req.update(model=settings['tts_path'], embedding=str(copied), reference=str(reference))
            elif inputs:
                reference = _audio(inputs[0], work / 'reference.wav')
                req.update(model=settings['tts_path'], reference=str(reference), reference_text=payload.get('reference_text'))
            else:
                raise ValueError('请选择已训练音色或配置本地预置音色模型')
            emit({'type': 'tts_model', 'model': model, 'speaker': req.get('speaker')})
            emit({'type': 'phase', 'message': '正在加载配音模型'})
            _model(req, state, work, emit)
            emit({'type': 'phase', 'message': '正在保存配音'})
            if raw != dest:
                _execute([_ffmpeg(), '-hide_banner', '-loglevel', 'error', '-nostdin', '-i', raw,
                          '-af', f"atempo={options['speed']}", '-c:a', 'pcm_s16le', dest])
            if not dest.is_file() or not probe_media(dest)['has_audio']:
                raise RuntimeError('配音未生成有效音频')
            return [dest]
        if action not in ('transcribe', 'extract_audio', 'livephoto'):
            raise ValueError('不支持的音视频操作')
        if action == 'livephoto':
            # Preflight entire batch before creating any pair; never silently trim.
            for path in inputs:
                meta = probe_media(path)
                duration = meta['duration']
                if not meta['has_video'] or not duration or not 0 < duration <= 10:
                    raise ValueError(f'{path.name} 必须为时长不超过 10 秒的完整视频')
        for index, path in enumerate(inputs):
            emit({'type': 'phase', 'message': f'正在处理 {index + 1}/{len(inputs)}：{path.name}'})
            if action == 'extract_audio':
                fmt = str(payload.get('format') or 'mp3').lower()
                codecs = {'mp3': ['-c:a', 'libmp3lame', '-q:a', '2'], 'wav': ['-c:a', 'pcm_s16le'],
                          'm4a': ['-c:a', 'aac', '-b:a', '192k'], 'flac': ['-c:a', 'flac']}
                if fmt not in codecs:
                    raise ValueError('提取音频支持 MP3、WAV、M4A、FLAC')
                dest = _target(out, path.stem + '_音频', '.' + fmt)
                _execute([_ffmpeg(), '-hide_banner', '-loglevel', 'error', '-nostdin', '-y', '-i', path,
                          '-map', '0:a:0', '-vn', *codecs[fmt], dest])
                outputs.append(dest)
            elif action == 'transcribe':
                fmt = str(payload.get('format') or 'txt').lower()
                if fmt not in ('txt', 'srt', 'vtt'):
                    raise ValueError('转录格式支持 TXT、SRT、VTT')
                audio = _audio(path, work / f'input-{index}.wav', 16000)
                result = work / f'transcript-{index}.json'
                _model({'action': 'transcribe', 'model': model_settings(state)['asr_path'], 'input': str(audio),
                        'output': str(result), 'language': payload.get('language', 'auto')}, state, work, emit)
                data = _json(result)
                if not str(data.get('text', '')).strip():
                    raise ValueError('没有识别到语音内容')
                dest = _target(out, path.stem + '_转录', '.' + fmt)
                dest.write_text(_subtitle(data, fmt), encoding='utf-8')
                outputs.append(dest)
            else:
                if __package__:
                    from .livephoto_pair import convert_livephoto
                else:
                    from livephoto_pair import convert_livephoto
                duration = probe_media(path)['duration']
                context = _LiveContext(emit)
                outputs.extend(convert_livephoto(path, out, {'start': 0, 'duration': duration,
                                                              'key_time': max(0, duration / 2 - .02)}, context))
        emit({'type': 'progress', 'message': '处理完成', 'percent': 100})
        return outputs
    finally:
        shutil.rmtree(out / '.work', ignore_errors=True)


class _LiveContext:
    def __init__(self, emit):
        self.ffmpeg = _ffmpeg()
        self.emit = emit
    def report(self, progress, message):
        self.emit({'type': 'progress', 'percent': progress, 'message': message})
    def check_cancelled(self):
        pass  # Host cancels the process group, including native/model workers.
    def run(self, args, timeout=600):
        return _execute(args, timeout)


def photos_import(pairs):
    """Explicit caller action only. May request macOS Photos add permission."""
    if not pairs:
        raise ValueError('请先选择需要导入的实况照片')
    if __package__:
        from .livephoto_pair import _native as pair_native
    else:
        from livephoto_pair import _native as pair_native
    ctx = _LiveContext(lambda event: None)
    validator = pair_native(ctx)
    values, seen = [], set()
    for photo, movie in pairs:
        photo, movie = Path(photo).resolve(), Path(movie).resolve()
        if not photo.is_file() or not movie.is_file():
            raise ValueError('实况照片配对文件缺失')
        pair = (str(photo), str(movie))
        if pair in seen:
            continue
        seen.add(pair)
        metadata = json.loads(_execute([validator, 'inspect', photo, movie]).stdout)
        if not metadata.get('identifiers_match') or len(metadata.get('still_image_times', [])) != 1:
            raise ValueError('实况照片配对信息不完整，未导入图库')
        values.append({'photo': str(photo), 'movie': str(movie)})
    # Native process receives JSON via stdin; no shell interpolation or UI automation.
    result = subprocess.run([str(_native()), 'import'], input=json.dumps(values), capture_output=True,
                            text=True, timeout=300)
    if result.returncode:
        raise RuntimeError((result.stderr or '照片图库导入失败').strip())
    outcome = json.loads(result.stdout)
    return dict(outcome, added=outcome['imported'])

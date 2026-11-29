"""Explicit real offline model validation; all mutations stay in a temporary dir.

Run with the toolbox Python. Never imports into Photos or changes source models.
The real-model smoke checks content and learned-vector persistence, not hearing.
"""
from pathlib import Path
import hashlib
import json
import subprocess
import sys
import tempfile

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from engine import media


def digest(path):
    with path.open('rb') as file:
        return hashlib.file_digest(file, 'sha256').hexdigest()


def main():
    root = Path(tempfile.mkdtemp(prefix='dsh-av-model-smoke-'))
    state = root / 'state'
    if len(sys.argv) != 3:
        raise SystemExit('用法：python tests/model_smoke.py 第一份参考音频.wav 第二份参考音频.wav')
    first, second = (Path(value).resolve(strict=True) for value in sys.argv[1:])
    before = [digest(first), digest(second)]
    emit = lambda e: print(json.dumps(e, ensure_ascii=False), flush=True)
    assert media.run('voice_create', {'name': '隔离测试音色'}, [first], root / 'create', state, emit) == []
    voice = next(v for v in media.voice_list(state) if not v.get('builtin'))
    voice_id = voice['id']
    old_embedding = digest(Path(voice['path']) / voice['embedding'])
    assert voice['last_training']['final_loss'] < voice['last_training']['initial_loss']
    assert media.run('voice_append', {'voice_id': voice_id}, [second], root / 'append', state, emit) == []
    voice = next(v for v in media.voice_list(state) if v['id'] == voice_id)
    assert voice['revision'] == 2 and voice['sample_count'] == 2
    assert voice['last_training']['initialized_from_previous']
    assert voice['last_training']['prior_segments'] > 0 and voice['last_training']['new_segments'] > 0
    assert voice['last_training']['final_loss'] < voice['last_training']['initial_loss']
    assert old_embedding != digest(Path(voice['path']) / voice['embedding'])
    voice_root = Path(voice['path'])
    verify = '''import numpy as np, sys, json
old=np.load(sys.argv[1],allow_pickle=False); new=np.load(sys.argv[2],allow_pickle=False)
assert np.array_equal(old['targets'],new['targets'][:len(old['targets'])])
assert not np.array_equal(old['embedding'],new['embedding'])
config=json.load(open(sys.argv[3]))
assert config['tts_model_size']=='1b7'
assert new['embedding'].shape==(1,config['speaker_encoder_config']['enc_dim'])
'''
    subprocess.run([media.model_settings(state)['python'], '-c', verify,
                    str(voice_root / 'versions/v1/speaker.npz'), str(voice_root / voice['embedding']),
                    str(Path(media.model_settings(state)['tts_path']) / 'config.json')], check=True)
    try:
        media.run('voice_append', {'voice_id': voice_id}, [second], root / 'duplicate', state, emit)
    except ValueError as error:
        assert '重复' in str(error)
    else:
        raise AssertionError('Duplicate sample silently trained again')
    tts = media.run('tts', {'text': 'This is a local voice test.', 'voice_id': voice_id, 'language': 'English'},
                    [], root / 'tts', state, emit)[0]
    transcript = media.run('transcribe', {'language': 'en', 'format': 'txt'}, [tts], root / 'asr', state, emit)[0]
    spoken = transcript.read_text().strip()
    assert spoken.lower() == 'this is a local voice test.', spoken
    report = {'voice_id': voice_id, 'revision': voice['revision'], 'sample_count': voice['sample_count'],
              'training': voice['last_training'], 'tts_file': str(tts), 'asr_text': spoken,
              'tts_metadata': media.probe_media(tts), 'perceptual_voice_similarity_reviewed': False,
              'photos_library_modified': False}
    media.voice_delete(voice_id, state)
    assert not voice_root.exists()
    assert not list((state / 'voices').glob('.training-*'))
    assert not list(root.glob('**/*.npz'))
    assert before == [digest(first), digest(second)]
    report['voice_delete_verified'] = True
    report['original_files_unchanged'] = True
    (root / 'verification.json').write_text(json.dumps(report, ensure_ascii=False, indent=2))
    print(json.dumps({'passed': True, 'report': str(root / 'verification.json')}, ensure_ascii=False))


if __name__ == '__main__':
    main()

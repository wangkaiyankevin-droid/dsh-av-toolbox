"""Offline MLX subprocess. Learns a speaker vector, never mutates base weights."""
from __future__ import annotations
import json
import os
import sys
import time
from pathlib import Path

for key in ('HF_HUB_OFFLINE', 'TRANSFORMERS_OFFLINE', 'HF_DATASETS_OFFLINE'):
    os.environ[key] = '1'
os.environ['TOKENIZERS_PARALLELISM'] = 'false'


def emit(message, percent=None, **details):
    print(json.dumps({'type': 'progress', 'message': message, 'percent': percent, **details}, ensure_ascii=False), flush=True)


def fit_embedding(targets, weights, initial=None, steps=100):
    """Fit a speaker vector of the encoder's native dimension to sample targets.

    The convex objective is duration-weighted squared feature error. Full-batch
    gradient descent initializes from zero for new voices or the prior learned
    vector for append. All historical targets participate in append, preventing
    silent loss of prior sample evidence. This is feature fitting, NOT Qwen
    model-weight fine-tuning or a guarantee of perceptual speaker similarity.
    """
    import numpy as np
    targets = np.asarray(targets, dtype=np.float32)
    weights = np.asarray(weights, dtype=np.float64)
    if targets.ndim != 2 or not len(targets) or weights.shape != (len(targets),):
        raise ValueError('Invalid speaker training data')
    if not np.isfinite(targets).all() or not np.isfinite(weights).all() or (weights <= 0).any():
        raise ValueError('Non-finite speaker features')
    weights /= weights.sum()
    vector = np.zeros(targets.shape[1], dtype=np.float32) if initial is None else np.asarray(initial, dtype=np.float32).reshape(-1).copy()
    if vector.shape != targets.shape[1:]:
        raise ValueError('Speaker dimension changed; create a new voice')
    loss = lambda v: float(np.sum(weights * np.mean((targets - v) ** 2, axis=1)))
    history = [loss(vector)]
    # Dimension-scaled gradient gives a stable 0.2 contraction toward the
    # least-squares optimum per step. No model gradients or model mutations.
    for _ in range(steps):
        gradient = 2 * np.sum(weights[:, None] * (vector - targets), axis=0)
        vector = (vector - .1 * gradient).astype(np.float32)
        history.append(loss(vector))
    return vector[None, :], history


def train(request):
    import numpy as np
    import soundfile as sf
    import mlx.core as mx
    from mlx_audio.tts.utils import load_model
    model = load_model(request['model'])
    if model.speaker_encoder is None:
        raise ValueError('当前本地模型不包含说话人编码器，需使用 Qwen3-TTS Base')
    vectors, weights, segment_sources = [], [], []
    initial = None
    if request.get('previous'):
        with np.load(request['previous'], allow_pickle=False) as old:
            vectors.extend(old['targets'])
            weights.extend(old['weights'].tolist())
            segment_sources.extend(old['segment_sources'].tolist())
            initial = old['embedding']
    prior_segments = len(vectors)
    for index, sample in enumerate(request['samples']):
        audio, sr = sf.read(sample['path'], dtype='float32')
        if sr != 24000 or audio.ndim != 1:
            raise ValueError('音色样本必须为 24 kHz 单声道')
        if len(audio) < sr:
            raise ValueError('音色样本至少需要 1 秒有效声音')
        added = 0
        for start in range(0, len(audio), 8 * sr):
            chunk = audio[start:start + 8 * sr]
            if len(chunk) < sr or float(np.sqrt(np.mean(chunk ** 2))) < .001:
                continue
            encoded = np.asarray(model.extract_speaker_embedding(mx.array(chunk)), dtype=np.float32).reshape(-1)
            if not np.isfinite(encoded).all():
                raise ValueError('本地说话人编码器返回无效向量')
            vectors.append(encoded)
            weights.append(len(chunk) / sr)
            segment_sources.append(f"{sample['id']}:{start / sr:.3f}")
            added += 1
        if not added:
            raise ValueError(f"{sample.get('name', '样本')} 中没有至少 1 秒可用声音")
        emit(f'已提取 {index + 1}/{len(request["samples"])} 份样本的音色特征', 25 + int(45 * (index + 1) / len(request['samples'])))
    emit('正在拟合音色向量', 75)
    vector, losses = fit_embedding(vectors, weights, initial)
    output = Path(request['output'])
    np.savez_compressed(output, embedding=vector, targets=np.asarray(vectors, dtype=np.float32),
                        weights=np.asarray(weights, dtype=np.float32), segment_sources=np.asarray(segment_sources))
    report = {'method': 'qwen-speaker-embedding-fit-v1', 'base_weights_modified': False,
              'parameter_dimension': int(vector.size), 'optimizer': 'full-batch-gradient-descent',
              'steps': len(losses) - 1, 'initial_loss': losses[0], 'final_loss': losses[-1],
              'loss_history': losses, 'prior_segments': prior_segments,
              'new_segments': len(vectors) - prior_segments, 'segment_count': len(vectors),
              'initialized_from_previous': initial is not None}
    Path(request['report']).write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding='utf-8')


def synthesize(request):
    import numpy as np
    import soundfile as sf
    import mlx.core as mx
    from mlx_audio.tts.utils import load_model
    model = load_model(request['model'])
    kwargs = {}
    if request.get('embedding'):
        with np.load(request['embedding'], allow_pickle=False) as saved:
            vector = mx.array(saved['embedding'].astype(np.float32))
        if vector.shape != (1, model.config.speaker_encoder_config.enc_dim):
            raise ValueError('音色向量与当前模型不匹配')
        # The installed MLX API has no embedding= parameter. Override ONLY this
        # process-local instance hook; _prepare_generation_inputs consumes it.
        model.extract_speaker_embedding = lambda audio, sr=24000: vector
        kwargs['ref_audio'] = request['reference']
    elif request.get('speaker'):
        kwargs['voice'] = request['speaker']
        kwargs['instruct'] = request.get('instruct')
    elif request.get('reference'):
        kwargs['ref_audio'] = request['reference']
        if request.get('reference_text'):
            kwargs['ref_text'] = request['reference_text']
    mx.random.seed(int(request.get('seed', 42)))
    texts = request.get('texts') or [request['text']]
    total_chars = sum(map(len, texts))
    completed_chars = 0
    total_samples = 0
    try:
        # One model load, ordered segments, direct PCM concatenation. No lossy
        # transcoding and no giant in-memory concatenation for long articles.
        with sf.SoundFile(request['output'], mode='w', samplerate=model.sample_rate,
                          channels=1, subtype='PCM_16') as output:
            started = time.monotonic()
            for index, text in enumerate(texts):
                message = '正在生成配音' if len(texts) == 1 else f'正在合成第 {index + 1}/{len(texts)} 段'
                if completed_chars:
                    # Use only finished text and this run's synthesis speed; max_tokens is a safety limit.
                    remaining = (time.monotonic() - started) * (total_chars - completed_chars) / completed_chars
                    emit(message, 100 * completed_chars / total_chars, phase='synthesizing', eta_seconds=remaining)
                else:
                    emit(message, phase='synthesizing')
                segment_samples = 0
                for item in model.generate(text=text, lang_code=request.get('language', 'Chinese'),
                                           verbose=False, stream=False, **request['generation'], **kwargs):
                    if item.token_count >= request['generation']['max_tokens']:
                        raise ValueError(f'第 {index + 1} 段达到生成上限，请减少每段字数或提高音频 token 上限')
                    audio = np.asarray(item.audio, dtype=np.float32).reshape(-1)
                    if not audio.size or not np.isfinite(audio).all():
                        raise ValueError('配音结果无效')
                    peak = float(np.max(np.abs(audio)))
                    if peak > .98:
                        audio = audio * (.98 / peak)
                    output.write(audio)
                    segment_samples += len(audio)
                if not segment_samples:
                    raise ValueError(f'本地模型未返回第 {index + 1} 段配音')
                total_samples += segment_samples
                completed_chars += len(text)
    except BaseException:
        Path(request['output']).unlink(missing_ok=True)
        raise
    if not total_samples:
        raise ValueError('本地模型未返回配音')


def transcribe(request):
    from mlx_audio.stt.models.whisper.whisper import Model
    model = Model.from_pretrained(request['model'])
    language = request.get('language', 'auto')
    result = model.generate(request['input'], language=None if language in ('auto', 'Auto') else language,
                            temperature=0., verbose=None, condition_on_previous_text=False)
    Path(request['output']).write_text(json.dumps({'text': result.text, 'segments': result.segments,
                                                 'language': result.language}, ensure_ascii=False), encoding='utf-8')


def main():
    request = json.loads(Path(sys.argv[1]).read_text(encoding='utf-8'))
    if not Path(request['model']).is_dir():
        raise ValueError('本地模型目录不存在')
    {'train': train, 'tts': synthesize, 'transcribe': transcribe}[request['action']](request)


if __name__ == '__main__':
    main()

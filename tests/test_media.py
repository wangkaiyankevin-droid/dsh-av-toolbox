"""Headless isolated engine checks; never calls Photos import."""
from pathlib import Path
import json
import os
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from engine import media


class MediaTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix='dsh-av-unit-')
        self.root = Path(self.temp.name)
        self.state = self.root / 'state'

    def tearDown(self):
        self.temp.cleanup()

    def video(self, name, duration, audio=True):
        path = self.root / name
        cmd = [media._ffmpeg(), '-hide_banner', '-loglevel', 'error', '-y',
               '-f', 'lavfi', '-i', 'testsrc2=s=128x192:r=30']
        if audio:
            cmd += ['-f', 'lavfi', '-i', 'sine=frequency=600:sample_rate=24000']
        cmd += ['-t', str(duration), '-c:v', 'libx264', '-pix_fmt', 'yuv420p']
        if audio:
            cmd += ['-c:a', 'aac']
        subprocess.run(cmd + [str(path)], check=True, capture_output=True)
        return path

    def test_probe_and_audio_extraction(self):
        source = self.video('audio-video.mp4', .4)
        probe = media.probe_media(source)
        self.assertTrue(probe['has_video'] and probe['has_audio'])
        self.assertAlmostEqual(probe['duration'], .4, delta=.07)
        paths = media.run('extract_audio', {'format': 'wav'}, [source], self.root / 'output', self.state, None)
        probe = media.probe_media(paths[0])
        self.assertTrue(probe['has_audio'])
        self.assertFalse(probe['has_video'])
        self.assertFalse((self.root / 'output/.work').exists())

    def test_batch_livephoto_including_sub_half_second_silent(self):
        first = self.video('short.mp4', .2, False)
        second = self.video('audio.mp4', .8, True)
        output = self.root / 'output'
        paths = media.run('livephoto', {}, [first, second], output, self.state, None)
        self.assertEqual(len(paths), 4)
        self.assertEqual({p.suffix for p in paths}, {'.JPG', '.MOV'})
        from engine.livephoto_pair import _native
        binary = _native(media._LiveContext(lambda e: None))
        for photo, movie in zip(paths[::2], paths[1::2]):
            metadata = json.loads(media._execute([binary, 'inspect', photo, movie]).stdout)
            self.assertTrue(metadata['identifiers_match'])
            self.assertEqual(len(metadata['still_image_times']), 1)
            self.assertEqual(metadata['video_tracks'], 1)
        self.assertFalse((output / '.work').exists())

    def test_livephoto_batch_preflight_does_not_silently_trim(self):
        first = self.video('good.mp4', .2)
        second = self.video('long.mp4', 10.2)
        with self.assertRaisesRegex(ValueError, '不超过 10 秒'):
            media.run('livephoto', {}, [first, second], self.root / 'output', self.state, None)
        self.assertEqual(list((self.root / 'output').iterdir()), [])

    def test_voice_path_and_complete_delete(self):
        with self.assertRaises(ValueError):
            media.voice_delete('../outside', self.state)
        voice_id = 'voice_' + 'a' * 32
        root = self.state / 'voices' / voice_id
        (root / 'samples').mkdir(parents=True)
        (root / 'samples/audio.wav').write_bytes(b'owned')
        (root / 'versions').mkdir()
        (root / 'versions/speaker.npz').write_bytes(b'owned')
        stage = root.parent / ('.training-' + voice_id + '-' + 'b' * 32)
        stage.mkdir()
        (stage / 'original.wav').write_bytes(b'owned')
        source = self.root / 'original.wav'
        source.write_bytes(b'source-preserved')
        self.assertTrue(media.voice_delete(voice_id, self.state)['deleted'])
        self.assertFalse(root.exists())
        self.assertFalse(stage.exists())
        self.assertEqual(source.read_bytes(), b'source-preserved')
        self.assertFalse(any(voice_id in str(p.relative_to(self.state)) for p in self.state.rglob('*')))

    def test_long_text_segmentation_preserves_order_and_content(self):
        text = 'Opening sentence. ' + ('This is a sentence about the local toolbox. ' * 40) + 'Final sentence.'
        parts = media._text_segments(text)
        self.assertGreater(len(parts), 2)
        self.assertTrue(all(0 < len(p) <= 600 for p in parts))
        self.assertEqual(''.join(''.join(parts).split()), ''.join(text.split()))
        self.assertEqual(media._text_segments('一' * 1201), ['一' * 600, '一' * 600, '一'])

    def test_invalid_pair_never_invokes_photokit(self):
        photo, movie = self.root / 'invalid.jpg', self.root / 'invalid.mov'
        photo.write_bytes(b'invalid')
        movie.write_bytes(b'invalid')
        with patch.object(media, '_native') as native:
            with self.assertRaises(RuntimeError):
                media.photos_import([(photo, movie)])
            native.assert_not_called()


if __name__ == '__main__':
    unittest.main()

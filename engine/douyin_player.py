"""Read the video element offered to a guest by Douyin's official embed player."""
from pathlib import Path
import re
from urllib.parse import urlsplit, unquote


def public_video(video_id, proxy):
    from playwright.sync_api import sync_playwright, Error as BrowserError

    if not re.fullmatch(r'[0-9]{10,30}', video_id):
        raise ValueError('无法确认抖音作品编号。')
    embed = 'https://open.douyin.com/player/video?vid=' + video_id + '&autoplay=0'
    proxy_config = None
    if proxy:
        route = urlsplit(proxy)
        proxy_config = {'server': route.scheme + '://' + route.netloc.rsplit('@', 1)[-1]}
        if route.username:
            proxy_config.update(username=unquote(route.username), password=unquote(route.password or ''))
    with sync_playwright() as pw:
        exe = pw.chromium.executable_path
        if not Path(exe).is_file():
            raise RuntimeError('抖音播放器所需的本地 Chromium 尚未安装。')
        browser = pw.chromium.launch(executable_path=exe, headless=True, chromium_sandbox=True,
                                     proxy=proxy_config, args=['--mute-audio'] + ([] if proxy else ['--no-proxy-server']))
        try:
            page = browser.new_page(locale='zh-CN', viewport={'width':1280, 'height':800})
            # Only resolve the offered source here. The media worker owns transfer and progress.
            page.route('**/*', lambda r: r.abort() if r.request.resource_type == 'media' else r.continue_())
            page.goto(embed, wait_until='domcontentloaded', timeout=20000)
            value = page.wait_for_function("""() => {
                const video = document.querySelector('video');
                const src = video?.currentSrc || video?.src || video?.querySelector('source')?.src;
                if (!src || !src.startsWith('https://') || video.mediaKeys) return false;
                const lines = document.body.innerText.split(/\\n/).map(s => s.trim()).filter(Boolean);
                const author = lines.findIndex(s => s.startsWith('@'));
                return {src, caption:author >= 0 ? lines[author+1] : '', agent:navigator.userAgent};
            }""", timeout=12000).json_value()
        except BrowserError as exc:
            raise RuntimeError('抖音官方播放器暂未提供可读取的视频。') from exc
        finally:
            browser.close()
    src = urlsplit(value['src'])
    if not (src.hostname or '').endswith('.douyinvod.com') or src.username or src.password:
        raise ValueError('抖音播放器返回的资源不属于已识别的视频分发域名。')
    caption = (value.get('caption') or '').split('#')[0].strip()
    return {'id':video_id, 'title':caption[:120] or '抖音视频 ' + video_id,
            'extractor':'douyin:player', 'extractor_key':'DouyinPlayer', 'webpage_url':embed,
            'http_headers':{'Referer':'https://open.douyin.com/', 'User-Agent':value['agent']},
            'formats':[{'format_id':'player', 'ext':'mp4', 'url':value['src']}]}

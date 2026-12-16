from pathlib import Path

HTML = Path(__file__).parents[1] / 'omni_duplex' / 'web' / 'realtime.html'


def test_audio_context_is_unlocked_before_websocket_and_browser_recognition_is_not_authoritative():
    source = HTML.read_text(encoding='utf-8')
    start = source.index('async function start()')
    onopen = source.index('ws.onopen=', start)
    assert source.index('new AudioContextClass()', start) < onopen
    assert 'startRecognition();' not in source[source.index('ws.onopen=', start):]
    assert 'conversation.item.input_audio_transcription.completed' in source


if __name__ == '__main__':
    test_audio_context_is_unlocked_before_websocket_and_browser_recognition_is_not_authoritative()
    print('ok')

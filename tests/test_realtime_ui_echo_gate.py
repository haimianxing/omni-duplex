from pathlib import Path

HTML = Path(__file__).parents[1] / 'omni_duplex' / 'web' / 'realtime.html'


def test_echo_gate_uses_audio_context_clock():
    source = HTML.read_text(encoding='utf-8')
    assert 'function isOutputPlaying()' in source
    assert 'ctx.currentTime < playbackBusyUntil' in source
    assert 'performance.now()/1000<playbackBusyUntil' not in source


if __name__ == '__main__':
    test_echo_gate_uses_audio_context_clock()
    print('ok')

from pathlib import Path

HTML = Path(__file__).parents[1] / 'omni_duplex' / 'web' / 'realtime.html'


def test_text_send_pauses_vad_and_empty_responses_are_removed():
    source = HTML.read_text(encoding='utf-8')
    assert 'textRequestActive=false' in source
    assert 'if(textRequestActive)return' in source
    assert "send({type:'input_audio_buffer.clear'})" in source
    assert "if(!finalText){item.box.remove()}" in source
    assert 'pendingTextResponseId' in source


if __name__ == '__main__':
    test_text_send_pauses_vad_and_empty_responses_are_removed()
    print('ok')

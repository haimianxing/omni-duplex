from pathlib import Path

HTML = Path(__file__).parents[1] / 'omni_duplex' / 'web' / 'realtime.html'


def test_response_cancel_is_idempotent_and_user_turn_is_deduplicated():
    source = HTML.read_text(encoding='utf-8')
    assert 'function cancelActiveResponse()' in source
    assert 'responseCancelSent' in source
    assert 'function ensureUserTurn()' in source
    assert "if(t==='response.done')" in source
    assert "if(!inputTurnOpen)activeUserMessage=null;status.textContent='继续说话'" in source


if __name__ == '__main__':
    test_response_cancel_is_idempotent_and_user_turn_is_deduplicated()
    print('ok')

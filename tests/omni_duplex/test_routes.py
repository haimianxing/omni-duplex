from fastapi.testclient import TestClient

from src.omni_duplex_gateway.app import create_app
from src.omni_duplex_gateway.config import OmniSettings


def test_demo_route_contains_browser_audio_client():
    app = create_app(
        OmniSettings(
            service_url="http://example.invalid",
            service_token="",
            business_chat_url="",
        )
    )
    with TestClient(app) as client:
        response = client.get("/api/omni/demo")
    assert response.status_code == 200
    assert "getUserMedia" in response.text
    assert "speechSynthesis" in response.text
    assert "sendText" in response.text
    assert "silence" in response.text
    assert "echoCancellation" in response.text
    assert "turn_done" in response.text


def test_standalone_settings_do_not_require_business_workflow(monkeypatch):
    monkeypatch.delenv("OMNI_FORWARD_BUSINESS_TURNS", raising=False)
    settings = OmniSettings.from_env()
    assert settings.forward_business_turns is False

import json
from unittest.mock import patch

import pytest

from omni_duplex import eas_launcher


def service(**overrides):
    return dict({
        "ServiceName": "demo", "Status": "Running", "RunningInstance": 1,
        "InternetEndpoint": "http://123.cn-beijing.pai-eas.aliyuncs.com/api/predict/demo",
        "AccessToken": "dummy-credential",
    }, **overrides)


def test_launcher_uses_tls_and_never_passes_token_on_command_line(monkeypatch):
    monkeypatch.setenv("OMNI_SERVICE_TOKEN", "old-value")
    with patch("subprocess.check_output", return_value=json.dumps(service()).encode()) as cli:
        env = eas_launcher.resolve("demo", "cn-beijing", "test-profile")
    assert env["OMNI_UPSTREAM_WS"] == (
        "wss://123.cn-beijing.pai-eas.aliyuncs.com/api/predict/demo/v1/realtime?"
        "duplex=1&model=Qwen3-Omni-30B"
    )
    assert env["OMNI_SERVICE_TOKEN"] == "dummy-credential"
    assert "dummy-credential" not in str(cli.call_args)
    assert "describe-service" in cli.call_args.args[0]


@pytest.mark.parametrize("change", [
    {"Status": "Waiting"}, {"RunningInstance": 0}, {"AccessToken": ""},
    {"ServiceName": "other"},
    {"InternetEndpoint": "http://evil.test/api/predict/demo"},
    {"InternetEndpoint": "http://123.cn-beijing.pai-eas.aliyuncs.com/api/predict/other"},
    {"InternetEndpoint": "http://123.cn-beijing.pai-eas.aliyuncs.com/api/predict/demo?token=test"},
])
def test_launcher_rejects_wrong_or_inactive_service(change):
    with patch("subprocess.check_output", return_value=json.dumps(service(**change)).encode()):
        with pytest.raises(ValueError) as exc:
            eas_launcher.resolve("demo", "cn-beijing", None)
        assert "dummy-credential" not in str(exc.value)

import subprocess
from pathlib import Path


def test_realtime_round_audio():
    suite = Path(__file__).with_name("realtime_ui.cjs")
    subprocess.run(
        ["node", "--test", "--test-name-pattern=^rounds:", str(suite)],
        check=True,
        timeout=15,
    )

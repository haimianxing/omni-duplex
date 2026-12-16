import subprocess
from pathlib import Path


def test_realtime_text_mode():
    suite = Path(__file__).with_name("realtime_ui.cjs")
    subprocess.run(
        ["node", "--test", "--test-name-pattern=^text:", str(suite)],
        check=True,
        timeout=15,
    )

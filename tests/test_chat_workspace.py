"""在标准 pytest 回归中覆盖多模态输入、工作区和富文本。"""
import subprocess
from pathlib import Path

import pytest


@pytest.mark.parametrize("suite", ["attachments.cjs", "markdown.cjs", "workspace.cjs"])
def test_chat_workspace(suite):
    subprocess.run(
        ["node", "--test", str(Path(__file__).with_name(suite))], check=True, timeout=15
    )

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))  # fake_tools/, for fakelib

from fakelib import main  # noqa: E402

main("separate")

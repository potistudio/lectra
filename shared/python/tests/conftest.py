import pytest

from lectra_core import llm_providers


@pytest.fixture(autouse=True)
def _forget_rejected_features():
    llm_providers._REJECTED_FEATURES.clear()

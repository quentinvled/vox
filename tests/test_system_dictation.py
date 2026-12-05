"""Transcription du son du PC par un second raccourci (son du systeme simule)."""

from __future__ import annotations

import os
from pathlib import Path
from typing import ClassVar

import pytest

os.environ.setdefault("QT_QPA_PLATFORM", "offscreen")

pytest.importorskip("PySide6.QtWidgets")

from PySide6.QtWidgets import QApplication

from vox import models
from vox.config import Settings
from vox.hotkey import EVENT_CANCEL, EVENT_START, EVENT_STOP
from vox.ui.settings_window import SettingsWindow


@pytest.fixture(autouse=True)
def _data_dir(tmp_path: Path, monkeypatch) -> None:
    monkeypatch.setenv("VOX_DATA_DIR", str(tmp_path / "donnees"))
    monkeypatch.setattr(models, "load", lambda provider, *args, **kwargs: models.fallback(provider))


@pytest.fixture(scope="module")
def qapp():
    app = QApplication.instance() or QApplication([])
    yield app


class _FakeSystem:
    """Meme interface que SystemRecorder, sans carte son."""

    instances: ClassVar[list[_FakeSystem]] = []

    def __init__(self, info, max_seconds: int = 0, **_kwargs) -> None:
        self.info = info
        self.max_seconds = max_seconds
        self.samplerate = 16000
        self.level = 0.0
        self.hit_max = False
        self.has_speech = False
        self.started = False
        self.stopped = False
        self.closed = False
        _FakeSystem.instances.append(self)

    def start(self) -> None:
        self.started = True

    def stop(self) -> bytes:
        self.stopped = True
        return b""

    def cancel(self) -> None:
        self.stopped = True

    def close(self) -> None:
        self.closed = True


@pytest.fixture
def vox(qapp, monkeypatch):
    from vox import app as app_module

    monkeypatch.setenv("OPENROUTER_API_KEY", "cle-de-test")
    monkeypatch.setattr(
        app_module.sources,
        "wasapi_loopback",
        lambda: {"index": 7, "name": "Haut-parleurs", "rate": 48000, "channels": 2},
    )
    monkeypatch.setattr(app_module, "SystemRecorder", _FakeSystem)
    _FakeSystem.instances.clear()
    instance = app_module.VoxApp(qapp)
    instance.settings.sounds = False
    yield instance
    instance.quit()


def test_system_hotkey_starts_then_stops_on_system_sound(vox) -> None:
    vox._on_system_hotkey()
    source = _FakeSystem.instances[-1]
    assert source.started
    assert source.info["index"] == 7
    assert vox.pipeline.recording
    assert vox.pipeline.source is source
    assert vox._system_recording()
    assert "Son du PC" in vox._recording_detail()
    # L'Espace (consigne) n'est pas armée : elle reste au clavier.
    assert not vox.hotkey.armed
    # Une prise plus longue que la dictée au micro (vidéo, vocal).
    assert 300 <= source.max_seconds <= 600

    vox._on_system_hotkey()
    assert source.stopped
    assert not vox.pipeline.recording


def test_dictation_hotkey_does_not_cut_system_sound(vox) -> None:
    vox._on_system_hotkey()
    vox.hotkey.events.put(EVENT_STOP)
    vox._drain_hotkey()
    assert vox._system_recording()

    vox.system_hotkey.events.put(EVENT_START)
    vox._drain_hotkey()
    assert not vox.pipeline.recording


def test_system_hotkey_waits_for_a_mic_dictation(vox, monkeypatch) -> None:
    monkeypatch.setattr(vox.pipeline.recorder, "start", lambda: None)
    assert vox.pipeline.start_recording()
    vox._on_system_hotkey()
    assert _FakeSystem.instances == []
    assert vox.pipeline.source is vox.pipeline.recorder
    vox.pipeline.cancel_recording()


def test_system_push_to_talk_is_independent_of_dictation_mode(vox) -> None:
    # La dictée reste en bascule, le son du PC passe en « maintenir ».
    vox.settings.hotkey_mode = "toggle"
    vox.settings.system_hotkey_mode = "push_to_talk"

    vox.system_hotkey.events.put(EVENT_START)
    vox._drain_hotkey()
    source = _FakeSystem.instances[-1]
    assert vox._system_recording()
    assert "relâche" in vox._recording_detail()

    vox.system_hotkey.events.put(EVENT_STOP)
    vox._drain_hotkey()
    assert source.stopped
    assert not vox.pipeline.recording


def test_system_push_to_talk_cancels_on_other_key(vox) -> None:
    vox.settings.system_hotkey_mode = "push_to_talk"
    vox.system_hotkey.events.put(EVENT_START)
    vox.system_hotkey.events.put(EVENT_CANCEL)
    vox._drain_hotkey()
    assert _FakeSystem.instances[-1].stopped
    assert not vox.pipeline.recording


def test_system_toggle_stays_toggle_when_dictation_is_push_to_talk(vox) -> None:
    vox.settings.hotkey_mode = "push_to_talk"
    vox.settings.system_hotkey_mode = "toggle"
    vox.system_hotkey.events.put(EVENT_START)
    vox._drain_hotkey()
    assert vox._system_recording()
    # Relâcher ne coupe rien en bascule : il faut un second appui.
    vox.system_hotkey.events.put(EVENT_STOP)
    vox._drain_hotkey()
    assert not vox.pipeline.recording


def test_settings_window_round_trips_system_hotkey(qapp) -> None:
    window = SettingsWindow(
        Settings(system_hotkey="alt+shift", hotkey_mode="toggle", system_hotkey_mode="push_to_talk"),
        models.fallback("openrouter"),
    )
    try:
        assert window.system_hotkey_combo.currentData() == "alt+shift"
        assert window.values().system_hotkey == "alt+shift"
        assert window.values().system_hotkey_mode == "push_to_talk"
        assert window.values().hotkey_mode == "toggle"
        window._select_data(window.system_hotkey_combo, "")
        assert window.values().system_hotkey == ""
    finally:
        window.deleteLater()

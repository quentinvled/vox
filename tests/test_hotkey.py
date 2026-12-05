"""Machine à états du raccourci global (sans hook clavier réel).

On appelle `_handle` directement, comme le ferait un hook : c'est ce qui rend
la bascule « Espace » testable sans clavier ni Windows.
"""

from __future__ import annotations

from vox.hotkey import (
    EVENT_CANCEL,
    EVENT_MODE,
    EVENT_START,
    EVENT_STOP,
    HotkeyManager,
)


def _manager(mode: str = "push_to_talk") -> HotkeyManager:
    # min_tap_seconds=0 : pas de temporisation dans les tests.
    return HotkeyManager(combo="ctrl+shift", mode=mode, min_tap_seconds=0.0)


def test_space_toggles_mode_without_cancelling_push_to_talk() -> None:
    hotkey = _manager()
    hotkey.set_armed(True)
    hotkey._handle("ctrl", True)
    hotkey._handle("shift", True)
    assert hotkey.drain() == [EVENT_START]

    hotkey._handle("space", True)
    assert hotkey.drain() == [EVENT_MODE]
    # Une auto-répétition de l'Espace ne bascule pas deux fois.
    hotkey._handle("space", True)
    assert hotkey.drain() == []
    hotkey._handle("space", False)

    # Relâcher la combinaison arrête l'écoute : l'Espace n'a pas invalidé le tap.
    hotkey._handle("shift", False)
    hotkey._handle("ctrl", False)
    assert hotkey.drain() == [EVENT_STOP]


def test_space_is_a_plain_key_when_not_armed() -> None:
    hotkey = _manager()
    hotkey.set_armed(False)
    hotkey._handle("ctrl", True)
    hotkey._handle("shift", True)
    assert hotkey.drain() == [EVENT_START]

    # Sans armement, l'Espace est une frappe comme une autre : elle invalide le
    # tap en cours (comportement historique, pour ne pas confondre avec Ctrl+Maj+X).
    hotkey._handle("space", True)
    assert hotkey.drain() == []
    hotkey._handle("shift", False)
    hotkey._handle("ctrl", False)
    assert hotkey.drain() == [EVENT_CANCEL]


def test_space_toggles_in_toggle_mode() -> None:
    hotkey = _manager(mode="toggle")
    hotkey.set_armed(True)
    # En bascule, l'écoute démarre au relâchement de la combinaison.
    hotkey._handle("ctrl", True)
    hotkey._handle("shift", True)
    hotkey._handle("shift", False)
    hotkey._handle("ctrl", False)
    assert hotkey.drain() == [EVENT_START]

    hotkey._handle("space", True)
    hotkey._handle("space", False)
    assert hotkey.drain() == [EVENT_MODE]
    hotkey._handle("space", True)
    hotkey._handle("space", False)
    assert hotkey.drain() == [EVENT_MODE]


def test_set_armed_resets_the_space_state() -> None:
    hotkey = _manager()
    hotkey.set_armed(True)
    hotkey._handle("space", True)
    assert hotkey.drain() == [EVENT_MODE]
    # Désarmement puis réarmement : un nouvel appui rebascule.
    hotkey.set_armed(False)
    hotkey.set_armed(True)
    hotkey._handle("space", True)
    assert hotkey.drain() == [EVENT_MODE]


class _Event:
    """Événement minimal, comme ceux du module `keyboard` sous Windows."""

    def __init__(self, name: str, event_type: str = "down") -> None:
        self.name = name
        self.event_type = event_type


def test_space_filter_toggles_and_swallows_the_key() -> None:
    """Le filtre bloquant Windows : bascule le mode ET avale l'Espace."""
    hotkey = _manager(mode="toggle")
    hotkey.set_armed(True)

    assert hotkey._space_filter(_Event("space", "down")) is False
    assert hotkey.drain() == [EVENT_MODE]
    # Le relâchement est avalé aussi, sans rebasculer.
    assert hotkey._space_filter(_Event("space", "up")) is False
    assert hotkey.drain() == []

    # Un second appui rebascule.
    hotkey._space_filter(_Event("space", "down"))
    assert hotkey.drain() == [EVENT_MODE]


def test_space_filter_lets_every_other_key_through() -> None:
    hotkey = _manager()
    hotkey.set_armed(True)
    assert hotkey._space_filter(_Event("a", "down")) is True
    assert hotkey._space_filter(_Event("ctrl", "down")) is True
    assert hotkey.drain() == []



def test_system_hotkey_tap_ignores_ctrl_win_arrow() -> None:
    # Raccourci du son du PC : bascule, et Ctrl+Win+→ (changer de bureau)
    # ne doit rien déclencher.
    hotkey = HotkeyManager(combo="ctrl+win", mode="toggle", min_tap_seconds=0.0)
    hotkey._handle("ctrl", True)
    hotkey._handle("left windows", True)
    hotkey._handle("right", True)
    hotkey._handle("right", False)
    hotkey._handle("left windows", False)
    hotkey._handle("ctrl", False)
    assert hotkey.drain() == []

    hotkey._handle("ctrl", True)
    hotkey._handle("left windows", True)
    hotkey._handle("left windows", False)
    hotkey._handle("ctrl", False)
    assert hotkey.drain() == [EVENT_START]


def test_dictation_hotkey_ignores_system_combo() -> None:
    # Les deux raccourcis écoutent en parallèle : Ctrl+Win ne déclenche pas
    # la dictée sur Ctrl+Maj.
    hotkey = _manager()
    hotkey._handle("ctrl", True)
    hotkey._handle("left windows", True)
    hotkey._handle("left windows", False)
    hotkey._handle("ctrl", False)
    assert hotkey.drain() == []

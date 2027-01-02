"""Radio settings: CHIRP's settings tree as JSON, and JSON applied back.

CHIRP models settings as a tree of ``RadioSettingGroup`` containers holding
``RadioSetting`` leaves with typed values. The serializer flattens that into
JSON groups the settings panel can render; the applier walks the panel's
edits back onto a live tree, validates them the way CHIRP's own UI would,
and prunes what the driver cannot write. Settings need backing state -- an
image or a live session -- so the entry points report "unavailable" rather
than guessing from a blank instance.
"""

from __future__ import annotations

import copy
import traceback
from typing import TYPE_CHECKING

from chirp import (
    chirp_common,
    errors as chirp_errors,
    settings as chirp_settings,
)

from webchirp_bridge import workarounds
from webchirp_bridge.jsbridge import _log_debug
from webchirp_bridge.runtime_errors import SettingsRefusedError
from webchirp_bridge.session import resolve_session

if TYPE_CHECKING:
    from typing import Any, Callable, Iterable, Optional, Sequence, TypeAlias

    # What the settings walkers recurse over: the top-level RadioSettings is a
    # list subclass, every node below it is a RadioSettingGroup -- including
    # RadioSetting leaves, which CHIRP derives from the group class. Only the
    # checker needs the alias: annotations are lazy, so nothing reads it at runtime.
    SettingsContainer: TypeAlias = (
        chirp_settings.RadioSettings | chirp_settings.RadioSettingGroup
    )
    # What the user submitted for each value CHIRP refused, keyed by the
    # value object's id(): the tree is alive for the whole apply-and-serialize
    # pass, and position or path cannot tell apart duplicate sibling names.
    RejectedValues: TypeAlias = dict[int, Any]
    # A driver's refusal of a setting the user edited: the setting's path and
    # the driver's reason.
    Refusals: TypeAlias = list[tuple[list[str], str]]


# How CHIRP says a value is unacceptable. There are two classes of that name,
# chirp.settings' for setting values and chirp.errors' for memories, and
# drivers' set_settings() raise both.
SETTING_REFUSALS = (chirp_settings.InvalidValueError, chirp_errors.InvalidValueError)


def _settings_unavailable_payload(
    message: str, requires_image: bool = False, error_text: str = ""
) -> dict[str, Any]:
    """Standard payload when radio-wide settings cannot currently be loaded."""
    return {
        "supported": False,
        "available": False,
        "requiresImage": bool(requires_image),
        "message": str(message or ""),
        "error": str(error_text or ""),
        "groups": [],
    }


SETTINGS_NEED_IMAGE_MESSAGE = (
    "Download from radio or load a codeplug image to edit radio-wide settings."
)
SETTINGS_NEED_STATE_MESSAGE = (
    "Radio-wide settings are unavailable until this driver's backing state is loaded."
)


def _settings_validation_payload(
    result: Optional[dict[str, Any]] = None,
    *,
    requires_image: bool = False,
    message: str = "",
    error_text: str = "",
    blocking: bool = False,
) -> dict[str, Any]:
    """The validate_radio_settings reply.

    result is the outcome of _validate_and_apply_radio_settings when the
    settings could be checked; without it the reply says why they could not,
    and reports the payload as valid so an unavailable panel never blocks an
    upload of channels alone. ``blocking`` is the exception: the caller
    submitted settings that now cannot be checked, and an upload that went
    ahead would write the channels without them.
    """
    return {
        "valid": bool(result["valid"]) if result is not None else not blocking,
        "issues": result["issues"] if result is not None else [],
        "settings": result["settings"] if result is not None else [],
        "available": result is not None,
        "requiresImage": bool(requires_image),
        "message": str(message or ""),
        "error": str(error_text or ""),
    }


def _setting_path(parts: Iterable[Any]) -> list[str]:
    """Normalize a settings path list into a JSON-safe list of strings."""
    return [str(part) for part in parts]


def _setting_issue(path: Sequence[Any], value_index: int, message: Any) -> dict[str, Any]:
    """One settings finding: the setting's path, which of its values, and why."""
    return {"path": _setting_path(path), "valueIndex": int(value_index), "message": str(message)}


def _setting_value_bound(
    value: chirp_settings.RadioSettingValue,
    getter_name: str,
    attr_name: str,
    setting_name: str,
) -> Any:
    """Read one numeric bound of a setting value, never letting the driver raise.

    The getter is what CHIRP's own editor reads, and a driver may replace it on
    the instance with a bound computed from a sibling value. Such a getter can
    raise -- reading a sibling that never initialized, say -- and one bad bound
    would fail the whole settings tree, and with it every load, download and
    export of the radio. The bound the value was constructed with is still on
    it, so that is reported instead and the failure goes to the debug panel,
    the same way a driver whose whole get_settings() raises is handled in
    _validate_and_apply_radio_settings. A known defect of this kind is
    repaired by its workaround before the tree gets here; this is for the next
    one. A getter that answers None falls back the same way.

    CHIRP's settings objects are untyped and expose these bounds either as a
    getter or as a bare attribute depending on the value class, so what comes
    back is genuinely unknown until the caller's int() or float().
    """
    getter = getattr(value, getter_name, None)
    bound: Any = None
    if callable(getter):
        try:
            bound = getter()
        except Exception:
            _log_debug(
                "Setting %s: the driver's %s() raised, showing the declared bound %r instead:\n%s"
                % (
                    setting_name or "<unnamed>",
                    getter_name,
                    getattr(value, attr_name, None),
                    traceback.format_exc(),
                )
            )
    if bound is None:
        bound = getattr(value, attr_name, None)
    return bound


def _serialize_setting_value(
    value: chirp_settings.RadioSettingValue,
    rejected: Optional[RejectedValues] = None,
    *,
    setting_name: str = "",
) -> dict[str, Any]:
    """Convert a CHIRP RadioSettingValue into UI-friendly JSON metadata.

    rejected maps a value object to what the user submitted for it when CHIRP
    refused it; that submission is reported as the current value, so the panel
    shows the user's value marked invalid rather than the old one.
    setting_name only labels a bound the driver failed to compute in the debug
    panel.
    """
    current = value.get_value() if value.initialized else None
    if rejected and id(value) in rejected:
        current = rejected[id(value)]
    data = {
        "mutable": bool(value.get_mutable()),
        "initialized": bool(value.initialized),
        "current": current,
    }

    def _put_bound(
        key: str, getter_name: str, attr_name: str, convert: Callable[[Any], float | int]
    ) -> None:
        """Store one bound under key in the JSON shape, or leave key out.

        A bound neither the getter nor the attribute supplies is omitted rather
        than sent as null: the panel reads a missing min/max/step as no limit
        (`setting-values.ts` checks Number.isFinite), and convert(None) would
        raise.
        """
        bound = _setting_value_bound(value, getter_name, attr_name, setting_name)
        if bound is not None:
            data[key] = convert(bound)

    if isinstance(value, chirp_settings.RadioSettingValueBoolean):
        data["type"] = "boolean"
    elif isinstance(value, chirp_settings.RadioSettingValueMap):
        data["type"] = "enum"
        data["options"] = [str(option) for option in value.get_options()]
        data["mapped"] = True
    elif isinstance(value, chirp_settings.RadioSettingValueList):
        data["type"] = "enum"
        data["options"] = [str(option) for option in value.get_options()]
    elif isinstance(value, chirp_settings.RadioSettingValueInteger):
        data["type"] = "integer"
        _put_bound("min", "get_min", "_min", int)
        _put_bound("max", "get_max", "_max", int)
        _put_bound("step", "get_step", "_step", int)
    elif isinstance(value, chirp_settings.RadioSettingValueFloat):
        data["type"] = "float"
        _put_bound("min", "get_min", "_min", float)
        _put_bound("max", "get_max", "_max", float)
    elif isinstance(value, chirp_settings.RadioSettingValueString):
        data["type"] = "string"
        data["minLength"] = int(value.minlength)
        data["maxLength"] = int(value.maxlength)
        data["charset"] = str(getattr(value, "_charset", "") or "")
        data["autopad"] = bool(value.autopad)
    else:
        data["type"] = value.__class__.__name__

    return data


def _serialize_setting_node(
    node: chirp_settings.RadioSettingGroup,
    path_parts: list[Any],
    rejected: Optional[RejectedValues] = None,
) -> dict[str, Any]:
    """Serialize a CHIRP settings tree node for browser rendering."""
    if isinstance(node, chirp_settings.RadioSetting):
        raw_values = node.value if isinstance(node.value, list) else [node.value]
        values = []
        for value_index, value in enumerate(raw_values):
            serialized = _serialize_setting_value(
                value, rejected, setting_name=str(node.get_name())
            )
            serialized["index"] = int(value_index)
            values.append(serialized)

        current_value = values[0]["current"] if len(values) == 1 else None
        warning = node.get_warning(current_value) if len(values) == 1 else None
        return {
            "kind": "setting",
            "id": str(node.get_name()),
            "label": str(node.get_shortname()),
            "doc": getattr(node, "__doc__", None),
            "path": _setting_path(path_parts + [node.get_name()]),
            "volatile": bool(getattr(node, "volatile", False)),
            "warning": warning,
            "values": values,
        }

    children = [
        _serialize_setting_node(child, path_parts + [node.get_name()], rejected)
        for child in node
    ]
    return {
        "kind": "group",
        "id": str(node.get_name()),
        "label": str(node.get_shortname()),
        "doc": getattr(node, "__doc__", None),
        "path": _setting_path(path_parts + [node.get_name()]),
        "children": children,
    }


def _serialize_radio_settings(
    settings_tree: Iterable[chirp_settings.RadioSettingGroup],
    rejected: Optional[RejectedValues] = None,
) -> list[dict[str, Any]]:
    """Serialize the top-level RadioSettings collection."""
    return [_serialize_setting_node(group, [], rejected) for group in settings_tree]


def _settings_container_children(
    container: SettingsContainer,
) -> list[chirp_settings.RadioSettingGroup]:
    """List a settings container's child nodes in tree order.

    CHIRP hands us three shapes of container and only two of them index by
    name: `RadioSettings` (a list subclass with a name-aware `__getitem__`),
    `RadioSettingGroup` (a name dict), and the bare `list` some drivers return
    from `get_settings()` -- `icf520.py:1417` returns `list(RadioSettingGroup(
    "top", ...))`, which indexes only by integer. Position is the one form of
    addressing all three answer to.
    """
    if isinstance(container, chirp_settings.RadioSettingGroup):
        return list(container.values())
    return list(container)


def _match_serialized_child(
    actual_children: Sequence[chirp_settings.RadioSettingGroup], child_id: str, position: int
) -> Optional[chirp_settings.RadioSettingGroup]:
    """Resolve the CHIRP node a serialized child refers to, position first.

    Names are not unique: `kguv920pa.py:770` names its Repeater group
    "rmt_grp" alongside the Remote Control group of the same name, and
    `retevis_ha2.py:1212` has two "aprsinfo" groups. A name lookup returns the
    first of the pair every time, so every setting under the second was
    reported as missing from the image. The tree we replay onto is built by
    the same driver code from the same bytes, so the child at the same
    position is the right one, and the name is a consistency check rather
    than the lookup key.

    The name scan is only a fallback for two trees that genuinely differ in
    shape, and it refuses an ambiguous name rather than guessing: with a
    duplicate name and a shifted shape, taking the first match would write an
    edited value into the wrong group. Reporting the mismatch is the safer
    failure -- it stops the upload instead of silently miswriting it.
    """
    if 0 <= position < len(actual_children):
        candidate = actual_children[position]
        if str(candidate.get_name()) == child_id:
            return candidate
    named = [
        candidate
        for candidate in actual_children
        if str(candidate.get_name()) == child_id
    ]
    return named[0] if len(named) == 1 else None


def _setting_value_at(
    setting: chirp_settings.RadioSetting, value_index: int
) -> Optional[chirp_settings.RadioSettingValue]:
    """Return the CHIRP value object a serialized value index addresses."""
    try:
        return setting[value_index] if len(setting) > 1 else setting.value
    except Exception:
        return None


def _setting_value_is_mutable(setting: chirp_settings.RadioSetting, value_index: int) -> bool:
    """Report whether the selected CHIRP setting value accepts updates."""
    target = _setting_value_at(setting, value_index)
    if target is None:
        return False
    return bool(getattr(target, "get_mutable", lambda: True)())


def _serialized_value_matches(target: chirp_settings.RadioSettingValue, next_value: Any) -> bool:
    """Report whether a serialized value already equals CHIRP's current one.

    Writing back a value the driver itself emitted is a no-op at best and a
    validation failure at worst, because CHIRP's read and write sides are not
    symmetric. `RadioSettingValueString.set_value()` autopads to maxlength, so
    a driver that narrows the charset afterwards (`retevis_c2.py:1189`) rejects
    the padded string it just handed us; a `RadioSettingValueList` whose stored
    index is outside its own options rejects the option it just reported. Only
    values the user actually changed are worth writing.
    """
    try:
        current = target.get_value()
    except Exception:
        return False
    if current is None:
        return False
    if current == next_value:
        return True
    return str(current) == str(next_value)


def _apply_serialized_settings(
    actual_container: SettingsContainer,
    payload_children: Optional[Sequence[Any]],
    issues: list[dict[str, Any]],
    prefix: list[str],
    rejected: RejectedValues,
    changed: list[list[str]],
) -> None:
    """Apply serialized UI settings onto a fresh CHIRP settings tree.

    A value CHIRP refuses is reported in issues and its submission recorded in
    rejected, so the reply can echo what the user typed (issue 97). The path
    of every setting that took a new value is appended to changed, so the
    caller can tell an edit from a payload that only echoes the radio.
    """
    children = payload_children or []
    actual_children = _settings_container_children(actual_container)
    for position, payload in enumerate(children):
        child_id = str(payload.get("id", ""))
        if not child_id:
            continue
        actual_child = _match_serialized_child(actual_children, child_id, position)
        if actual_child is None:
            issues.append(
                _setting_issue(
                    prefix + [child_id], 0, "Setting is not available for this radio image."
                )
            )
            continue

        path = prefix + [child_id]
        if payload.get("kind") == "group":
            _apply_serialized_settings(
                actual_child, payload.get("children") or [], issues, path, rejected, changed
            )
            continue

        if not isinstance(actual_child, chirp_settings.RadioSetting):
            issues.append(
                _setting_issue(path, 0, "Payload expected a setting but CHIRP returned a group.")
            )
            continue

        payload_values = payload.get("values") or []
        edited: list[int] = []
        for value_index, value_payload in enumerate(payload_values):
            if not _setting_value_is_mutable(actual_child, value_index):
                continue
            target = _setting_value_at(actual_child, value_index)
            if target is None:
                continue
            # An uninitialized value is one CHIRP could not load: the driver
            # built it from image content its own validation rejects, and
            # `RadioSettingGroup.__init__` logged and swallowed the error
            # (`settings.py:493-504`), leaving `_current` at None. It
            # serializes as null, and the panel sends null back until the
            # user fills it in. Replaying that null would reach `len(None)`
            # inside set_value(), so it is skipped, and the setting stays
            # out of the write (`_prune_dead_settings`), as desktop CHIRP
            # leaves it out (`chirp/chirp/wxui/settingsedit.py:186-200`).
            # A value the user did enter is applied like any other edit,
            # which initializes it: desktop CHIRP's editor shows the field
            # blank and passes over it while it stays blank
            # (`wxui/common.py:821`), and its change handler sets whatever is
            # typed there (`settingsedit.py:156`).
            initialized = bool(getattr(target, "initialized", True))
            next_value = value_payload.get("current")
            if next_value is None:
                if not initialized:
                    continue
                # The live value exists, so a null is not CHIRP declining to
                # load it -- it is a payload that lost a value the radio has.
                # Skipping would silently keep the old one and report the
                # upload as clean, so say so instead. Measured across every
                # upstream image that carries settings, a serialized null and
                # an uninitialized target always coincide, so this reports a
                # malformed payload rather than a driver quirk.
                issues.append(_setting_issue(path, value_index, "Setting has no value to write."))
                continue
            if initialized and _serialized_value_matches(target, next_value):
                continue
            try:
                target.set_value(next_value)
            except Exception as exc:
                issues.append(_setting_issue(path, value_index, exc))
                rejected[id(target)] = next_value
                continue
            if not initialized:
                # set_value() marks a value changed only when it already held
                # one (`settings.py:82-89`), so a value filled in after it
                # failed to load still reads as unchanged, and a driver that
                # writes only changed settings (`ft4.py` set_settings) would
                # drop the user's entry. Desktop CHIRP drops it the same way.
                target._has_changed = True
            edited.append(value_index)
            if path not in changed:
                changed.append(path)
        if edited and not _settings_child_is_writable(actual_child):
            _report_unwritable_edit(actual_child, path, edited, issues)


def _report_unwritable_edit(
    setting: chirp_settings.RadioSetting,
    path: list[str],
    edited: Sequence[int],
    issues: list[dict[str, Any]],
) -> None:
    """Say why an edit to a setting the write would drop is not saved.

    A setting holding several values is written whole or not at all
    (`_settings_child_is_writable`), so an edit beside a value CHIRP could not
    load would be pruned from the write while the panel kept showing it. The
    blank values the user can fill in are the ones to point at; when none of
    them is editable, the edit itself cannot be saved.
    """
    blanks = [
        index
        for index in range(len(setting))
        if not bool(getattr(_setting_value_at(setting, index), "initialized", True))
    ]
    fillable = [index for index in blanks if _setting_value_is_mutable(setting, index)]
    if fillable:
        for index in fillable:
            issues.append(
                _setting_issue(
                    path, index, "Fill in this value too: the setting is saved only as a whole."
                )
            )
        return
    for index in edited:
        issues.append(
            _setting_issue(
                path,
                index,
                "This setting cannot be saved: one of its values could not be read "
                "and cannot be changed.",
            )
        )


def _settings_child_is_writable(setting: chirp_settings.RadioSettingGroup) -> bool:
    """Report whether CHIRP can hand one setting back to the driver.

    A multi-value setting is written as a unit, so it is dropped when any one
    value never initialized: the driver built it from image content its own
    validation rejects, so `RadioSettingGroup.__init__` logged the failure and
    swallowed it (`settings.py:493-504`), leaving `_current` at None, and the
    driver would write None. Immutability is per value, though: the panel lets
    the user edit a mutable sibling of a locked value, so the setting is kept
    while any value is mutable, and the locked one is written back unchanged.
    Desktop CHIRP drops the whole setting when any value is immutable
    (`chirp/chirp/wxui/settingsedit.py:186-200`) while its editor enables the
    sibling -- see FINDINGS.md **mixed-mutability-settings**.
    """
    values = list(setting)
    if not all(bool(getattr(value, "initialized", True)) for value in values):
        return False
    return any(bool(getattr(value, "get_mutable", lambda: True)()) for value in values)


def _remove_settings_child(
    container: SettingsContainer, element: chirp_settings.RadioSettingGroup
) -> None:
    """Detach one child from whichever container shape CHIRP handed us.

    `RadioSettingGroup` deletes by element (`settings.py:591-593`), while a
    `RadioSettings` root and the bare list `icf520` returns are plain lists.
    """
    if isinstance(container, chirp_settings.RadioSettingGroup):
        del container[element]
    else:
        container.remove(element)


def _prune_dead_settings(container: SettingsContainer) -> list[str]:
    """Drop settings CHIRP cannot write, and report what was dropped.

    Drivers differ in how defensive their `set_settings` is. `uv5r.py:2156`
    writes every element it is handed straight through
    (`setattr(obj, setting, element.value)`), so an uninitialized value reaches
    `int(None)` in `bitwise.py` and aborts the upload -- for a setting the user
    never touched, on a radio whose byte is merely outside the range the driver
    declares. Desktop CHIRP never hands those to a driver at all, so neither do
    we; pruning a copy keeps them in the tree we serialize back to the UI.

    `RadioSetting` subclasses `RadioSettingGroup`, so the isinstance order
    matters: recursing into a setting would walk its values, not settings.
    """
    dropped: list[str] = []
    for element in _settings_container_children(container):
        if isinstance(element, chirp_settings.RadioSetting):
            if _settings_child_is_writable(element):
                continue
            _remove_settings_child(container, element)
            dropped.append(str(element.get_name()))
        elif isinstance(element, chirp_settings.RadioSettingGroup):
            dropped.extend(_prune_dead_settings(element))
    return dropped


def _attributed_apply_callback(
    setting: chirp_settings.RadioSetting,
    path: list[str],
    refusals: Refusals,
) -> Callable[[], Any]:
    """An edited setting's apply callback, recording a refusal against its path.

    See ``_attribute_apply_callbacks``.
    """
    run = setting.run_apply_callback

    def attributed() -> Any:
        try:
            return run()
        except SETTING_REFUSALS as exc:
            refusals.append((path, str(exc)))
            raise

    return attributed


def _attribute_apply_callbacks(
    container: SettingsContainer,
    prefix: list[str],
    changed: list[list[str]],
    refusals: Refusals,
) -> None:
    """Wrap each edited setting's apply callback so a driver's refusal names it.

    A driver that writes through apply callbacks can check ranges inside the
    callback, so a value set_value() accepted can still be refused once
    ``set_settings()`` runs, and the exception names no setting. A refusal of
    an edited value is recorded in refusals and re-raised, so the write stops
    and the user is told which value to correct. A setting the user left
    alone holds the value the driver rendered from the image, so a refusal of
    it is the driver failing to write back its own tree -- an upstream defect,
    worked around per driver in ``workarounds`` -- and is left to raise as the
    driver's own error. Paths are matched by name, so an unedited twin of an
    edited setting under a duplicate group name counts as edited: that errs
    toward naming a setting the user can correct.
    """
    for element in _settings_container_children(container):
        path = prefix + [str(element.get_name())]
        if isinstance(element, chirp_settings.RadioSetting):
            if path in changed and element.has_apply_callback():
                # An instance attribute shadows the method, which is what the
                # driver calls: chirp/chirp/settings.py:647-648.
                setattr(
                    element,
                    "run_apply_callback",
                    _attributed_apply_callback(element, path, refusals),
                )
        elif isinstance(element, chirp_settings.RadioSettingGroup):
            _attribute_apply_callbacks(element, path, changed, refusals)


def _validate_and_apply_radio_settings(
    radio: chirp_common.Radio,
    serialized_groups: Sequence[dict[str, Any]],
    apply_changes: bool = False,
) -> dict[str, Any]:
    """Validate serialized settings against a fresh CHIRP settings tree.

    A driver whose ``get_settings()`` raises has no settings to show or write.
    When the caller submitted none either -- every download, image load,
    channel-only upload and export -- that is reported as "no settings" (empty,
    valid) with the traceback in the debug panel, so the channels still make
    it through. Submitted settings cannot be applied without a tree, so that
    case still raises rather than silently dropping the user's edits.

    The driver's ``set_settings()`` runs only when a submitted value differs
    from the one the tree read. Export and upload submit the panel's whole
    tree, so without that gate every write replayed every setting through the
    driver, and a driver that cannot write back a value it rendered itself
    failed every write on a setting nobody edited. Desktop CHIRP calls
    ``set_settings()`` only from the editor's change handler (``_changed``,
    ``chirp/chirp/wxui/settingsedit.py:202-209``); a write with no edit leaves
    the image's settings bytes exactly as they were read. When the write does
    run, a driver's refusal of an edited value comes back as an issue on that
    setting (``_attribute_apply_callbacks``).
    """
    rf = radio.get_features()
    if not bool(getattr(rf, "has_settings", False)):
        return {"valid": True, "issues": [], "settings": []}

    try:
        settings_tree = workarounds.get_settings(radio)
    except Exception:
        if serialized_groups:
            raise
        _log_debug(
            "Radio-wide settings could not be read and are unavailable:\n"
            + traceback.format_exc()
        )
        return {"valid": True, "issues": [], "settings": []}
    issues = []
    rejected: RejectedValues = {}
    changed: list[list[str]] = []
    _apply_serialized_settings(settings_tree, serialized_groups, issues, [], rejected, changed)
    if issues:
        return {
            "valid": False,
            "issues": issues,
            "settings": _serialize_radio_settings(settings_tree, rejected),
        }
    if apply_changes and not changed:
        _log_debug("No radio setting was changed; the image's settings are written as read.")
    elif apply_changes:
        # Prune a copy, not the tree itself: the serialized reply below still
        # has to show the user every setting the radio reported, including the
        # ones CHIRP declined to load.
        writable_tree = copy.deepcopy(settings_tree)
        dropped = _prune_dead_settings(writable_tree)
        if dropped:
            _log_debug(
                "Skipping %d setting(s) CHIRP cannot write: %s"
                % (len(dropped), ", ".join(dropped))
            )
        refusals: Refusals = []
        _attribute_apply_callbacks(writable_tree, [], changed, refusals)
        try:
            radio.set_settings(writable_tree)
        except SETTING_REFUSALS:
            # Only a refusal pinned on an edit is the user's to fix; any other
            # is the driver refusing its own tree or a value the runtime
            # handed it, and stays a defect.
            if not refusals:
                raise
        # Checked after a clean return too: a driver that logs a callback's
        # exception and carries on has still not written the user's edit.
        if refusals:
            return {
                "valid": False,
                "issues": [_setting_issue(path, 0, reason) for path, reason in refusals],
                "settings": _serialize_radio_settings(settings_tree),
            }
    return {"valid": True, "issues": [], "settings": _serialize_radio_settings(settings_tree)}


def _setting_label(nodes: Sequence[dict[str, Any]], path: Sequence[str]) -> str:
    """The labels along a setting's path in a serialized tree, for a message.

    Falls back to the dotted ids when the path does not resolve, so a message
    always names something.
    """
    labels: list[str] = []
    children = nodes
    for setting_id in path:
        node = next((child for child in children if child.get("id") == setting_id), None)
        if node is None:
            return ".".join(path)
        labels.append(str(node.get("label") or setting_id))
        children = node.get("children") or []
    return " > ".join(labels)


def _raise_for_refused_settings(result: dict[str, Any], action: str) -> None:
    """Raise SettingsRefusedError when a write's settings step refused a value.

    result is what ``_validate_and_apply_radio_settings`` returned for the
    write; action is the user's word for it ("export", "upload"). Every issue
    goes to the debug panel; the message names the first, which is what the
    notice shows.
    """
    if result["valid"]:
        return
    issues = result["issues"]
    for issue in issues:
        _log_debug(
            "Setting %s refused: %s" % (".".join(issue["path"]), issue["message"])
        )
    first = issues[0] if issues else {"path": [], "message": "no reason given"}
    others = len(issues) - 1
    raise SettingsRefusedError(
        "The radio refused %s: %s. Correct it in Settings, then %s again.%s"
        % (
            _setting_label(result["settings"], first["path"]) or "a setting",
            str(first["message"]).rstrip("."),
            action,
            " %d other setting(s) were refused too; see Debug Output." % others
            if others > 0
            else "",
        ),
        issues,
    )


def get_radio_settings(session_id: str) -> dict[str, Any]:
    """RPC: build CHIRP settings-group metadata for the UI when supported.

    A clone-mode radio's settings are read from its image, so until the
    session holds one that came from the radio or a file the panel reports
    that an image is required rather than values parsed from nothing.
    """
    session = resolve_session(session_id)
    if (
        issubclass(session.radio_cls, chirp_common.CloneModeRadio)
        and not session.has_backing_image
    ):
        return _settings_unavailable_payload(SETTINGS_NEED_IMAGE_MESSAGE, requires_image=True)

    radio = session.radio_instance()
    rf = radio.get_features()
    if not bool(getattr(rf, "has_settings", False)):
        return _settings_unavailable_payload(
            "This radio does not expose radio-wide settings."
        )
    try:
        settings_tree = workarounds.get_settings(radio)
    except Exception as exc:
        return _settings_unavailable_payload(SETTINGS_NEED_STATE_MESSAGE, error_text=str(exc))
    return {
        "supported": True,
        "available": True,
        "requiresImage": False,
        "message": "",
        "error": "",
        "groups": _serialize_radio_settings(settings_tree),
    }


def validate_radio_settings(
    session_id: str, settings_groups: Sequence[dict[str, Any]]
) -> dict[str, Any]:
    """RPC: validate serialized radio settings using CHIRP's typed value objects."""
    session = resolve_session(session_id)
    if (
        issubclass(session.radio_cls, chirp_common.CloneModeRadio)
        and not session.has_backing_image
    ):
        return _settings_validation_payload(
            requires_image=True, message=SETTINGS_NEED_IMAGE_MESSAGE
        )
    radio = session.radio_instance()
    try:
        result = _validate_and_apply_radio_settings(radio, settings_groups or [], apply_changes=False)
    except Exception as exc:
        # Settings the user submitted cannot be written without a tree to apply
        # them to, so the preflight must stop the upload rather than let it
        # through as channels only (the upload itself would raise the same way).
        if settings_groups:
            _log_debug(
                "Upload blocked: the submitted radio settings cannot be checked because "
                "the driver's settings could not be read:\n" + traceback.format_exc()
            )
        return _settings_validation_payload(
            message=SETTINGS_NEED_STATE_MESSAGE,
            error_text=str(exc),
            blocking=bool(settings_groups),
        )
    return _settings_validation_payload(result)

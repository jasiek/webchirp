"""The upload preflight: which rows the selected radio will refuse, and why.

``validate_rows_for_upload`` runs every row through the driver's own
``validate_memory`` and the runtime's immutable-field policy before a byte
goes to the radio, reporting one issue per offending cell so the grid can
mark it. The row-change classification (skip, erase or set) is shared with
the write path in ``web/python/webchirp_bridge/radio_memories.py`` so the
preflight and the upload can never disagree about what a row means.
"""

from __future__ import annotations

import re
import traceback
from typing import TYPE_CHECKING

from chirp import chirp_common

from webchirp_bridge.channel_extra import (
    ROW_EXTRA_KEY,
    _apply_row_extras_to_memory,
    _memory_once_written,
    _row_extras_from_memory,
)
from webchirp_bridge.channel_rows import (
    CSV_HEADERS,
    DV_FIELD_HEADERS,
    _coerce_csv_vals_for_chirp,
    _memory_from_row_values,
    _memory_to_overwrite,
    _row_from_memory,
    _row_text_values,
)
from webchirp_bridge.column_metadata import _cached_column_metadata
from webchirp_bridge.jsbridge import _log_debug
from webchirp_bridge.power_levels import (
    _closest_power_label,
    _level_map_for_radio,
    _valid_power_levels_for_driver,
)
from webchirp_bridge.radio_files import _scratch_copy
from webchirp_bridge.row_normalization import CellOutcome, _rejected, normalize_cell
from webchirp_bridge.session import resolve_optional_session

if TYPE_CHECKING:
    from typing import AbstractSet, Any, Literal, Optional, Sequence
    from webchirp_bridge.channel_rows import Row, Rows
    from webchirp_bridge.session import RadioSession

    # One invalid cell reported by the upload preflight: which row, which column,
    # and CHIRP's own message for it.
    ValidationIssue = dict[str, Any]
    # One finding before it is tied to a row: the grid column and the message.
    CellFinding = tuple[str, str]
    # One row's edits as the grid sends them: the stored row and the ordered
    # {"column", "value", "allowReadOnly"} writes to apply to it.
    RowEditRequest = dict[str, Any]
    ValidationMessage = str | Exception
    RowChangeAction = Literal["skip", "erase", "set"]

# CHIRP Memory attribute -> the grid column (CSV header) that shows it, in
# Memory.CSV_FORMAT order. Every translation between the driver's field
# names and the grid's columns reads this one table, so a field listed here is
# detected as a change, kept when immutable and reported in the right cell all
# at once; the three copies this replaced could each drift on their own.
MEMORY_FIELD_HEADERS: dict[str, str] = {
    "name": "Name",
    "freq": "Frequency",
    "duplex": "Duplex",
    "offset": "Offset",
    "tmode": "Tone",
    "rtone": "rToneFreq",
    "ctone": "cToneFreq",
    "dtcs": "DtcsCode",
    "dtcs_polarity": "DtcsPolarity",
    "rx_dtcs": "RxDtcsCode",
    "cross_mode": "CrossMode",
    "mode": "Mode",
    "tuning_step": "TStep",
    "skip": "Skip",
    "power": "Power",
    "comment": "Comment",
    **DV_FIELD_HEADERS,
}
# The grid's synthetic column for driver extras, which every findings message
# about them is reported against so the cell the button sits in is the one that
# highlights. Spelled the same way web/js/ui/channel-table.ts spells it.
EXTRA_COLUMN = "Extra"

# Fields an immutable-field error can name that are not grid fields: number
# is the row's Location, and empty has no column, so it lands on Frequency,
# the cell that defines whether a channel exists.
_ERROR_FIELD_COLUMNS: dict[str, str] = {
    **MEMORY_FIELD_HEADERS,
    "number": "Location",
    "empty": "Frequency",
}


def _infer_csv_error_column(error_text: str) -> str:
    """Best-effort mapping from CHIRP parse error text to CSV column name."""
    text = str(error_text or "")
    match = re.search(r"vals\[(\d+)\]", text)
    if match:
        idx = int(match.group(1))
        if 0 <= idx < len(CSV_HEADERS):
            return CSV_HEADERS[idx]

    lowered = text.lower()
    keywords = {
        "location": "Location",
        "frequency": "Frequency",
        "duplex": "Duplex",
        "offset": "Offset",
        "tuning step": "TStep",
        "tone": "Tone",
        "rtonefreq": "rToneFreq",
        "ctonefreq": "cToneFreq",
        "dtcscode": "DtcsCode",
        "dtcspolarity": "DtcsPolarity",
        "rxdtcscode": "RxDtcsCode",
        "crossmode": "CrossMode",
        "mode": "Mode",
        "tstep": "TStep",
        "skip": "Skip",
        "power": "Power",
        "comment": "Comment",
        "name": "Name",
        "dvcode": "DVCODE",
    }
    for token, column in keywords.items():
        if token in lowered:
            return column
    return ""


def _memory_bounds_for_driver(
    session: Optional[RadioSession],
) -> Optional[tuple[int, int]]:
    """Return the session driver's (lo, hi) memory bounds, or None if unavailable."""
    rf = session.features() if session else None
    bounds = getattr(rf, "memory_bounds", None) if rf else None
    if not bounds:
        return None
    try:
        lo, hi = bounds
        return int(lo), int(hi)
    except Exception:
        return None


def _immutable_field_errors(
    existing: chirp_common.Memory, new: chirp_common.Memory
) -> list[ValidationMessage]:
    """Return errors for driver-declared fields changed by a row.

    CHIRP's grid prevents edits to ``Memory.immutable`` fields before its
    driver policy hook is involved. Some drivers deliberately relax that hook
    for bulk import, so the browser must retain this explicit check to match
    the grid and avoid writing fields the driver presented as read-only.
    """
    immutable_errors: list[ValidationMessage] = []
    for field in list(getattr(existing, "immutable", None) or []):
        if getattr(existing, field) != getattr(new, field):
            immutable_errors.append(
                chirp_common.ImmutableValueError(
                    f"Field {field} is not mutable on this memory"
                )
            )
    return immutable_errors


def _preserve_unedited_immutable_fields(
    row: Row, existing: chirp_common.Memory, mem: chirp_common.Memory
) -> None:
    """Keep immutable values whose grid representation was not edited.

    A few drivers expose an immutable value that their feature list cannot
    reconstruct (notably fixed power levels). Comparing the source row avoids
    turning an edit to another column into an accidental immutable-field edit.
    """
    existing_row = _row_from_memory(existing)
    for field in list(getattr(existing, "immutable", None) or []):
        header = MEMORY_FIELD_HEADERS.get(field)
        if header and str(row.get(header, "") or "") == existing_row[header]:
            setattr(mem, field, getattr(existing, field))


def _prepare_and_validate_memory(
    radio: chirp_common.Radio,
    existing: chirp_common.Memory,
    mem: chirp_common.Memory,
    row: Optional[Row] = None,
) -> tuple[chirp_common.Memory, list[str], list[ValidationMessage]]:
    """Apply CHIRP's name filter and return driver warnings and errors."""
    mem.name = radio.filter_name(mem.name)
    if row is not None:
        _preserve_unedited_immutable_fields(row, existing, mem)

    validation_errors = _immutable_policy_errors(radio, existing, mem)

    try:
        messages = radio.validate_memory(chirp_common.FrozenMemory(mem))
    except Exception as exc:
        validation_errors.append(exc)
        messages = []
    warnings, driver_errors = chirp_common.split_validation_msgs(messages)
    validation_errors.extend(driver_errors)
    return mem, list(warnings), validation_errors


def _immutable_policy_errors(
    radio: chirp_common.Radio,
    existing: chirp_common.Memory,
    new: chirp_common.Memory,
) -> list[ValidationMessage]:
    """Run both the declared-field and driver-specific immutable policies."""
    validation_errors = _immutable_field_errors(existing, new)
    try:
        radio.check_set_memory_immutable_policy(existing, new)
    except Exception as exc:
        if str(exc) not in {str(error) for error in validation_errors}:
            validation_errors.append(exc)
    return validation_errors


def _erased_copy(existing: chirp_common.Memory) -> chirp_common.Memory:
    """``existing`` as it would be once erased, for the immutable policy to judge.

    ``Memory.__setattr__`` refuses any field listed in ``immutable``, and
    drivers list ``empty`` there for slots that always exist, such as the
    fixed GMRS channels of ``radioddity_gm30``. Setting it directly would
    raise before the policy could refuse the erase in its own words, so the
    guard is lifted for that one assignment, the way desktop CHIRP's paste
    lifts it to renumber a memory. ``dupe`` shares the list with
    ``existing``, which is why it is replaced rather than emptied.
    """
    erased = existing.dupe()
    immutable = list(erased.immutable)
    erased.immutable = []
    erased.empty = True
    erased.immutable = immutable
    return erased


def _memory_row_changed(
    existing: chirp_common.Memory, new: chirp_common.Memory
) -> bool:
    """Return whether any field represented by the channel grid changed.

    The D-STAR fields exist only on a DVMemory, so a plain Memory on either
    side reads them as absent: a channel that turns into or out of a DVMemory
    has changed.
    """
    fields = (*MEMORY_FIELD_HEADERS, "empty")
    for field in fields:
        existing_value = getattr(existing, field, None)
        new_value = getattr(new, field, None)
        if field == "power":
            # Rows carry only the driver's display label. Some drivers use the
            # same label for multiple wattages or return an unadvertised level,
            # so object equality would turn a lossless row round-trip into an
            # apparent edit of an immutable field.
            if str(existing_value) != str(new_value):
                return True
        elif existing_value != new_value:
            return True
    return False


def _row_matches_memory(row: Row, memory: chirp_common.Memory) -> bool:
    """Compare a grid row at exactly the fidelity exposed by the grid."""
    row_values = [str(row.get(header, "") or "") for header in CSV_HEADERS]
    memory_values = _row_text_values(memory)
    return row_values == memory_values


def _prepare_row_change(
    radio: chirp_common.Radio,
    row: Row,
    existing: chirp_common.Memory,
    mem: chirp_common.Memory,
) -> tuple[
    RowChangeAction,
    chirp_common.Memory,
    list[str],
    list[ValidationMessage],
]:
    """Prepare one grid row for validation and writing.

    Validation must compare against the driver's current memory so immutable
    policies see the original values. Exact grid round trips are skipped:
    legacy images may contain values rejected by today's driver, and writing
    an untouched row should neither reject nor normalize them. Empty frequency
    means erase, which is itself checked against the immutable policy.
    """
    if _row_matches_memory(row, existing):
        return "skip", existing, [], []
    if not str(row.get("Frequency", "") or "").strip():
        if existing.empty:
            return "skip", existing, [], []
        erased = _erased_copy(existing)
        return "erase", erased, [], _immutable_policy_errors(
            radio, existing, erased
        )

    if not mem.mode:
        mem.mode = "FM"
    mem, warnings, validation_errors = _prepare_and_validate_memory(
        radio, existing, mem, row
    )
    if not _memory_row_changed(existing, mem):
        return "skip", existing, [], []
    return "set", mem, warnings, validation_errors


def _extras_target(
    radio: chirp_common.Radio,
    row: Row,
    existing: chirp_common.Memory,
    mem: chirp_common.Memory,
    action: RowChangeAction,
) -> chirp_common.Memory:
    """The memory a row's extras will be replayed onto when it is written.

    A "set" row's sidecar is replayed onto the memory read back after ``mem``
    is written (``_apply_row_extras``), so an extra the sidecar does not name
    is whatever that write left in the slot: the driver's default for the
    many drivers that clear the record first, not the previous occupant's
    value. The editor stores only the extras the user changed on a channel
    created, pasted or imported over a slot (``channel-extra.ts``), and most
    drivers build no extras at all for an empty slot, so the same write is
    made here, on a copy of the radio, since ``radio`` may be the per-edit
    check's shared instance.

    ``existing`` stands in for it, without the copy, for any other row, and
    for a sidecar that names every extra ``existing`` holds -- a row read
    from the image carries them all -- since that sidecar sets each of them
    whatever the write left.
    """
    stored = row.get(ROW_EXTRA_KEY)
    if action != "set" or not isinstance(stored, dict) or not stored:
        return existing
    held = _row_extras_from_memory(existing)
    if held and held.keys() <= stored.keys():
        return existing
    try:
        return _memory_once_written(_scratch_copy(radio), mem.dupe())
    except Exception:
        _log_debug(
            f"Channel {mem.number} extra settings could not be checked: writing "
            f"it to a copy of the radio failed\n{traceback.format_exc()}"
        )
        return existing


def _row_extra_findings(
    radio: chirp_common.Radio,
    row: Row,
    existing: chirp_common.Memory,
    mem: chirp_common.Memory,
    action: RowChangeAction,
) -> tuple[list[str], list[str], list[str]]:
    """What a row's driver extras would do to the memory they land on.

    Returned as (refused, errors, warnings), two things nothing else looks
    at. ``refused`` are the stored values the driver refuses -- an option
    this slot does not offer, a number outside its range -- which are a
    silent loss at write time: the rest of the channel is written and that
    one setting keeps the destination's value. ``errors`` and ``warnings``
    are the driver's ``validate_memory`` on the channel as it will be
    written, extras included, for a driver with an extras-dependent rule
    (``hf90`` on scan/selcall, ``ft450d`` on mode/filter, ``ar8200``).
    Nothing else gives it that: a row whose grid columns match the memory
    exactly is classified "skip", which returns before ``validate_memory`` is
    ever called, and a changed row is validated in
    ``_prepare_and_validate_memory`` as the row builds it, with no extras at
    all (issue #356). So a changed row that carries a sidecar is validated
    again with the extras the write will leave on it: the slot's once ``mem``
    is written (``_extras_target``), with the sidecar applied. A row without
    one is left to the driver's defaults (``_apply_row_extras_to_memory``),
    so it has no extras to judge. The caller drops what the pass without
    extras already reported.

    The upload preflight reports all three; the write path
    (``_apply_rows_to_radio_instance``) refuses a "set" row on ``errors``,
    as it does on the errors of the pass without extras, and a "skip" row
    whose extras changed on what ``_memory_findings`` says of the memory it
    is about to write, which is the one judged here. Applying the
    sidecar to ``existing`` is safe in both: the preflight builds a throwaway
    radio and re-reads each memory, so the mutated setting objects are
    discarded with it, and the write path writes a "set" row's slot from
    ``mem`` and re-reads it before replaying the sidecar
    (``_apply_row_extras``), so ``existing`` is never written.
    """
    if action == "erase":
        return [], [], []
    target = _extras_target(radio, row, existing, mem, action)
    changed, rejected = _apply_row_extras_to_memory(target, row)
    stored = row.get(ROW_EXTRA_KEY)
    if action == "set" and isinstance(stored, dict) and stored and target.extra:
        judged = mem.dupe()
        judged.extra = target.extra
    elif action == "skip" and changed:
        judged = existing
    else:
        return list(rejected), [], []
    errors, warnings = _memory_findings(radio, judged)
    return list(rejected), errors, warnings


def _memory_findings(
    radio: chirp_common.Radio, memory: chirp_common.Memory
) -> tuple[list[str], list[str]]:
    """The driver's ``validate_memory`` on one memory, as (errors, warnings).

    The check a channel's extras are judged by, in the preflight
    (``_row_extra_findings``) and in the write path's extras-only edit, which
    writes the memory it judges. A driver that raises instead of answering
    has refused the channel.
    """
    try:
        messages = radio.validate_memory(chirp_common.FrozenMemory(memory))
    except Exception as exc:
        return [str(exc)], []
    warnings, errors = chirp_common.split_validation_msgs(messages)
    return [str(error) for error in errors], [str(warning) for warning in warnings]


def _validation_column(message: ValidationMessage) -> str:
    """Map a CHIRP validation or immutable-field message to a grid column."""
    text = str(message or "")
    match = re.search(r"Field ([A-Za-z_]+) is not mutable", text)
    if match:
        return _ERROR_FIELD_COLUMNS.get(match.group(1), "")
    return _infer_csv_error_column(text)


def _issue(row_index: int, column: str, message: ValidationMessage) -> ValidationIssue:
    """One preflight finding: the row, the grid column to mark, and the message."""
    return {"rowIndex": int(row_index), "column": column, "message": str(message)}


def _row_location(row: Row) -> Optional[int]:
    """The row's memory number, or None when its Location is not an integer."""
    location = (row or {}).get("Location")
    try:
        return int(str("" if location is None else location).strip())
    except (TypeError, ValueError):
        return None


def _memory_slot_key(row: Row, location: int) -> int:
    """The memory slot a row writes to, which no two rows may share.

    Just the Location today. A radio with sub-devices numbers each device's
    memories from the same range (issue #30), so its slot will have to name
    the device too. The upload preflight and ``_apply_rows_to_radio_instance``
    both key their one-row-per-slot check through here, so the two cannot
    disagree about what a duplicate is.
    """
    return location


def _row_findings(
    radio: Optional[chirp_common.Radio],
    level_map: dict[str, Any],
    bounds: Optional[tuple[int, int]],
    row: Row,
    unreadable: AbstractSet[int] = frozenset(),
) -> tuple[list[CellFinding], list[CellFinding]]:
    """Everything one row's own values say about it, as (column, message) errors and warnings.

    The per-row half of the preflight, shared by the upload
    (``validate_rows_for_upload``) and the grid's per-edit check
    (``normalize_and_validate_rows``) so the two can never disagree about a
    row: the memory bounds, CHIRP's own parse of the row, then -- with a radio
    and an in-bounds Location -- the change classification, the driver's
    ``validate_memory``, the immutable-field policy and the extras. What needs
    the whole grid (one Location used twice) stays with the upload.
    ``unreadable`` are the memories that would not decode when the image was
    read, which a row replaces (``_memory_to_overwrite``).
    """
    errors: list[CellFinding] = []
    warnings: list[CellFinding] = []
    location = _row_location(row)
    in_bounds = location is not None and (
        not bounds or bounds[0] <= location <= bounds[1]
    )
    # Location is checked here as well as in _apply_rows_to_radio_instance,
    # because that one raises partway through a clone: the radio is already
    # open and some memories written. Preflight is the only place a bad
    # Location can be reported while it is still just a highlighted cell.
    if location is not None and bounds and not in_bounds:
        errors.append(
            (
                "Location",
                f"Channel Location {location} is outside radio "
                f"memory bounds {bounds[0]}-{bounds[1]}",
            )
        )
    vals = [str((row or {}).get(header, "") or "") for header in CSV_HEADERS]
    vals = _coerce_csv_vals_for_chirp(vals)
    # A non-integer Location already raises out of _memory_from_row_values, so
    # only its range was checked above.
    try:
        mem = _memory_from_row_values(vals, level_map)
    except Exception as exc:
        error_text = str(exc)
        errors.append((_infer_csv_error_column(error_text), error_text))
        return errors, warnings

    if radio is None or location is None or not in_bounds:
        return errors, warnings
    try:
        existing = _memory_to_overwrite(radio, location, unreadable)
        action, mem, row_warnings, row_errors = _prepare_row_change(
            radio, row, existing, mem
        )
        # Extras ride on the row, not in a column, so they are checked against
        # the memory they will land on rather than through the column
        # machinery above -- including for a row the change classification
        # skipped, which an extras-only edit always is. A changed row is
        # validated twice, with and without its extras, so what the driver
        # says either way is reported once, against its column.
        refused, extra_errors, extra_warnings = _row_extra_findings(
            radio, row, existing, mem, action
        )
        known = {str(message) for message in (*row_errors, *row_warnings)}
        errors.extend(
            (EXTRA_COLUMN, message)
            for message in (*refused, *extra_errors)
            if message not in known
        )
        warnings.extend(
            (EXTRA_COLUMN, message) for message in extra_warnings if message not in known
        )
        if action == "skip":
            return errors, warnings
    except Exception as exc:
        row_warnings = []
        row_errors = [exc]
    errors.extend((_validation_column(message), str(message)) for message in row_errors)
    warnings.extend(
        (_validation_column(message), str(message)) for message in row_warnings
    )
    return errors, warnings


def _session_radio_context(
    session: Optional[RadioSession],
) -> tuple[Optional[chirp_common.Radio], dict[str, Any], Optional[tuple[int, int]]]:
    """The radio, power-level map and memory bounds a row is checked against.

    The same image-backed radio a later upload or export will write to; None
    with no session, which checks rows against CHIRP's generic limits only.
    """
    radio = session.radio_instance() if session else None
    return radio, _level_map_for_radio(radio, session), _memory_bounds_for_driver(session)


def _readable_radio_context(
    session: Optional[RadioSession],
) -> tuple[Optional[chirp_common.Radio], dict[str, Any], Optional[tuple[int, int]]]:
    """``_session_radio_context`` without a blank radio that cannot read a memory.

    Without an image some drivers build an instance whose memory map is unset
    (``baofeng_wp970i.BFA58S``, the ``kg935g`` family), and every get_memory
    then raises an internal error that says nothing about the row. Probing one
    memory tells a usable blank instance from one of those; for the latter the
    rows get the column rules only, and the upload or export that follows,
    which needs an image from such a driver, says so itself. A radio built
    from an image is not probed: what it raises is the image's fault, and is
    reported as it is. The probe's traceback goes to the debug panel, since
    no later check sees this radio: a driver failing some other way would
    otherwise look exactly like the unset map.
    """
    radio, level_map, bounds = _session_radio_context(session)
    if radio is None or session is None or session.has_backing_image:
        return radio, level_map, bounds
    try:
        radio.get_memory(bounds[0] if bounds else 0)
    except Exception:
        _log_debug(
            f"ROW CHECK column rules only for {session.session_id}: its radio, "
            f"built without an image, cannot read a memory\n{traceback.format_exc()}"
        )
        return None, _level_map_for_radio(None, session), bounds
    return radio, level_map, bounds


def _edit_check_context(
    session: Optional[RadioSession],
) -> tuple[Optional[chirp_common.Radio], dict[str, Any], Optional[tuple[int, int]]]:
    """``_readable_radio_context`` for the per-edit check, built once per image.

    Shared across calls because it is only read: ``_row_findings`` asks the
    radio for memories, validates copies of them and never writes one back.
    A live-mode radio is left out -- its memories are on the radio, so reading
    one would need the serial link the editor does not hold -- and so is a
    radio whose image will not build, which the upload preflight reports in
    full. Either way the edit still gets the column rules, and the upload,
    which needs an image anyway, still runs the driver.
    """
    if session is None:
        return _session_radio_context(None)

    def build() -> tuple[Optional[chirp_common.Radio], dict[str, Any], Optional[tuple[int, int]]]:
        if issubclass(session.image_cls, chirp_common.LiveRadio):
            return None, _level_map_for_radio(None, session), _memory_bounds_for_driver(session)
        try:
            return _readable_radio_context(session)
        except Exception as exc:
            _log_debug(f"ROW CHECK column rules only for {session.session_id}: {exc}")
            return None, _level_map_for_radio(None, session), _memory_bounds_for_driver(session)

    return session.image_memo("edit_check_context", build)


def validate_rows_for_upload(rows: Rows, session_id: str = "") -> dict[str, Any]:
    """RPC: validate rows with the session's driver and return errors and warnings.

    An empty ``session_id`` means no radio is selected; the rows are then
    checked against CHIRP's generic limits only, since nothing more specific
    is known yet. Each row goes through ``_row_findings``, the same check a
    grid edit gets; only the duplicate-Location check, which needs every row,
    is done here. The UI runs it before an upload and before a binary export.
    """
    session = resolve_optional_session(session_id)
    radio, level_map, bounds = _readable_radio_context(session)
    unreadable = session.unreadable_channels if session else frozenset()
    seen_slots: dict[int, int] = {}
    issues: list[ValidationIssue] = []
    warnings: list[ValidationIssue] = []
    for row_index, row in enumerate(rows or []):
        location = _row_location(row)
        if location is not None and (not bounds or bounds[0] <= location <= bounds[1]):
            slot = _memory_slot_key(row, location)
            if slot in seen_slots:
                issues.append(
                    _issue(
                        row_index,
                        "Location",
                        f"Channel Location {location} is already used by "
                        f"row {seen_slots[slot] + 1}",
                    )
                )
            else:
                seen_slots[slot] = row_index
        row_errors, row_warnings = _row_findings(radio, level_map, bounds, row, unreadable)
        issues.extend(_issue(row_index, column, message) for column, message in row_errors)
        warnings.extend(
            _issue(row_index, column, message) for column, message in row_warnings
        )
    return {"valid": len(issues) == 0, "issues": issues, "warnings": warnings}


def _closest_power_outcome(value: Any, levels: Sequence[chirp_common.PowerLevel]) -> CellOutcome:
    """What a Power carried over from another radio's schema stores on this one.

    The grid sends one when the selected radio changes under channels whose
    level the new radio does not offer (adoptPowerLevels in
    web/js/ui/channel-table.ts), spelled as the watts that level stood for.
    It becomes the radio's closest level, as on a CSV import
    (``_closest_power_label``). Text that names no wattage, or a radio with no
    levels, clears the cell: "no level chosen" is what the runtime writes as
    the driver's default, where a level the radio lacks fails the upload.
    """
    text = str(value or "").strip()
    label = _closest_power_label(text, levels)
    if label is not None:
        return CellOutcome(label, True, f"{label} is this radio's closest level to {text}")
    return CellOutcome("", False, f"{text} is not a level this radio has, and gives no wattage to match; cleared")


def _refuse_undeletable_erase(
    outcome: CellOutcome, column: str, row: Row, undeletable: frozenset[int]
) -> CellOutcome:
    """``outcome``, unless it clears the Frequency of a channel the radio will not erase.

    A blank Frequency erases the channel (``_prepare_row_change``), which
    desktop CHIRP refuses for a memory whose driver lists ``empty`` as
    immutable and the upload refuses too. Keeping the frequency, with a note,
    is that refusal made while it is still one cell. ``undeletable`` is the
    Location column's list (``_column_metadata_for_session``), the same one
    the grid refuses a row delete by.
    """
    if column != "Frequency" or outcome.value.strip():
        return outcome
    location = _row_location(row)
    if location is None or location not in undeletable:
        return outcome
    return _rejected(
        row.get(column),
        f"Channel {location} cannot be deleted on this radio; kept the previous value",
    )


def normalize_and_validate_rows(
    session_id: str, rows: list[RowEditRequest]
) -> dict[str, Any]:
    """RPC: apply the grid's edits to rows by the radio's rules, then check each row.

    Each request is ``{"row": <the row as stored>, "edits": [{"column",
    "value", "allowReadOnly", "closestPower"}, ...]}``. The edits are applied
    in order, each through ``normalize_cell`` (web/python/webchirp_bridge/row_normalization.py)
    against the column metadata the grid shows for this session, with the
    cell's current value as the fallback a rejected write keeps -- except a
    Power edit marked ``closestPower``, a level carried over from another
    radio, which takes this radio's closest level instead
    (``_closest_power_outcome``), and a Frequency cleared on a channel the
    radio will not erase, which keeps its value
    (``_refuse_undeletable_erase``). The row that
    results is then checked by ``_row_findings``, the per-row half of the
    upload preflight, so a driver's objection reaches the cell when it is
    committed rather than when the radio is written.

    Per row rather than per cell because the driver judges a memory, not a
    field: whether a duplex, offset, mode or tone is acceptable can depend on
    the rest of the channel. Returns ``{"rows": [...]}`` in request order, each
    ``{"cells": [{column, value, accepted, note}], "issues": [{column,
    message}], "warnings": [...]}``. An empty ``session_id`` means no radio:
    the default schema's rules apply and no driver is consulted.
    """
    session = resolve_optional_session(session_id)
    columns = _cached_column_metadata(session)["columns"]
    undeletable = frozenset((columns.get("Location") or {}).get("undeletable") or ())
    radio, level_map, bounds = _edit_check_context(session)
    unreadable = session.unreadable_channels if session else frozenset()
    # Built on the first edit that asks for it: reading a driver's features
    # can build a radio instance, and almost no check needs them.
    power_levels: Optional[list[chirp_common.PowerLevel]] = None
    results: list[dict[str, Any]] = []
    for request in rows or []:
        row: Row = dict((request or {}).get("row") or {})
        cells: list[dict[str, Any]] = []
        for edit in (request or {}).get("edits") or []:
            column = str((edit or {}).get("column") or "")
            if column == "Power" and (edit or {}).get("closestPower"):
                if power_levels is None:
                    power_levels = _valid_power_levels_for_driver(session)
                outcome = _closest_power_outcome((edit or {}).get("value"), power_levels)
            else:
                outcome = normalize_cell(
                    column,
                    (edit or {}).get("value"),
                    columns.get(column),
                    row.get(column),
                    bool((edit or {}).get("allowReadOnly")),
                )
            outcome = _refuse_undeletable_erase(outcome, column, row, undeletable)
            row[column] = outcome.value
            cells.append({"column": column, **outcome.as_json()})
        errors, warnings = _row_findings(radio, level_map, bounds, row, unreadable)
        results.append(
            {
                "cells": cells,
                "issues": [
                    {"column": column, "message": message} for column, message in errors
                ],
                "warnings": [
                    {"column": column, "message": message}
                    for column, message in warnings
                ],
            }
        )
    return {"rows": results}

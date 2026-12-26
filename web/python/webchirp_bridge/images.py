"""CHIRP ``.img`` files: loading one into a session, and exporting one from it.

Images cross the JS boundary as base64. Loading reads the metadata trailer
first so the browser can import just the matching driver, then falls back
to CHIRP's ``match_model`` sweep over every imported driver, and opens a new
radio session for whichever driver the image turns out to need; exporting
rebuilds a radio from the session's image and applies the grid's rows and
settings before serializing it, the same way an upload would.
"""

from __future__ import annotations

import base64
from typing import TYPE_CHECKING

from chirp import (
    chirp_common,
    directory,
)

from webchirp_bridge.clone import _ensure_clone_mode_radio
from webchirp_bridge.radio_files import _temp_image_path
from webchirp_bridge.radio_memories import (
    _apply_rows_to_radio_instance,
    _read_radio_payload,
)
from webchirp_bridge.radio_settings import (
    _raise_for_refused_settings,
    _validate_and_apply_radio_settings,
)
from webchirp_bridge.runtime_errors import (
    ImageDetectionError,
    RuntimePreconditionError,
    RuntimeUnsupportedError,
)
from webchirp_bridge.session import (
    ImageOrigin,
    close_session,
    open_radio_session,
    resolve_session,
)

if TYPE_CHECKING:
    from typing import Any, Optional, Sequence
    from webchirp_bridge.channel_rows import Rows

# The key WebCHIRP adds to CHIRP's own metadata trailer (the base64 JSON after
# ``CloneModeRadio.MAGIC``) of an image it fabricated offline. The trailer is
# the one part of a .img every clone-mode driver writes and reads the same way
# (``save_mmap``/``load_mmap``), and CHIRP keeps keys it does not know when it
# saves the image again, so the mark survives desktop CHIRP as well; the
# image bytes themselves are untouched. Without it a reopened offline export
# would be indistinguishable from a radio's codeplug (issue 318).
SYNTHETIC_IMAGE_METADATA_KEY = "webchirp_origin"


def _image_origin_from_metadata(raw_image: bytes) -> ImageOrigin:
    """What a loaded file is evidence of: a synthetic export if it says so, else a file."""
    _, metadata = chirp_common.CloneModeRadio._strip_metadata(raw_image)
    if metadata.get(SYNTHETIC_IMAGE_METADATA_KEY) == ImageOrigin.SYNTHETIC.value:
        return ImageOrigin.SYNTHETIC
    return ImageOrigin.FILE


def _decode_image_b64(image_b64: str) -> bytes:
    """Decode an image the browser sent as base64, refusing a malformed payload."""
    try:
        return base64.b64decode(str(image_b64 or ""), validate=True)
    except Exception as exc:
        raise RuntimeUnsupportedError("Invalid image base64 payload") from exc


def _image_payload(image: bytes) -> dict[str, Any]:
    """The two fields every image-returning reply shares: base64 text and byte size."""
    return {"imageBase64": base64.b64encode(bytes(image)).decode("ascii"), "size": len(image)}


def get_cached_image_base64(session_id: str) -> dict[str, Any]:
    """RPC: return the session's radio image as base64 text.

    Only an image read from the radio or a file counts; a synthetic export is
    not a codeplug anyone should save as one.
    """
    image = resolve_session(session_id).backing_image
    if not image:
        raise RuntimeUnsupportedError(
            "No cached radio image for this model. Download from radio first."
        )
    return _image_payload(image)


def export_image_base64(
    session_id: str,
    rows: Rows,
    settings_groups: Optional[Sequence[Any]] = None,
) -> dict[str, Any]:
    """RPC: build a CHIRP .img payload from rows for the session's clone-mode driver.

    With no image on the session the export starts from fabricated zero
    bytes. That file is returned to the user, and recorded on the session as
    ``ImageOrigin.SYNTHETIC`` so the runtime can say what the last export was
    made from -- but it never becomes a backing image, so the upload and
    settings gates stay closed.
    The file says so too, in its metadata trailer, so opening it again
    restores that origin rather than reading it as a radio's image.
    """
    session = resolve_session(session_id)
    radio_cls = session.radio_cls
    _ensure_clone_mode_radio(radio_cls)
    origin = session.image_origin
    if not session.has_backing_image:
        # A driver that declares no image size gives the export nothing to
        # fabricate, but the user can still supply the bytes: with an image
        # downloaded or opened, the export works. So this is a step not yet
        # taken rather than a fault, and is raised as one
        # (WEBCHIRP-FRONTEND-1P: the UV-5G Mini family declares none).
        if session.memory_size <= 0:
            raise RuntimePreconditionError(
                "This radio's driver cannot build an image from scratch. "
                "Download from radio or open an image file first, then export."
            )
        origin = ImageOrigin.SYNTHETIC

    # With a backing image this is that image; without one, radio_instance()
    # is the zeroed map of the driver's declared size the export starts from.
    radio = session.radio_instance()
    replaced = _apply_rows_to_radio_instance(radio, rows or [], session)
    # Settings are read from an image, and zeroes are none: an offline export
    # neither applies settings nor parses any to echo back, as
    # get_radio_settings refuses them for this session. Settings parsed from
    # zeroes would come back with the next export and could name a channel
    # that has since changed (issue 342).
    settings: list[Any] = []
    if origin is not ImageOrigin.SYNTHETIC:
        settings_result = _validate_and_apply_radio_settings(
            radio, settings_groups or [], apply_changes=True
        )
        _raise_for_refused_settings(settings_result, "export")
        settings = settings_result["settings"]
    if origin is ImageOrigin.SYNTHETIC and isinstance(radio, chirp_common.CloneModeRadio):
        radio.metadata = {SYNTHETIC_IMAGE_METADATA_KEY: ImageOrigin.SYNTHETIC.value}
    image_data = session.record_radio(radio, origin)
    # A memory that would not decode and that a row was written over holds
    # the row in this image, so it no longer needs protecting from erasure.
    session.record_unreadable_channels(session.unreadable_channels - replaced)
    return {
        **_image_payload(image_data),
        "vendor": str(getattr(radio_cls, "VENDOR", "")),
        "model": str(getattr(radio_cls, "MODEL", "")),
        "variant": str(getattr(radio_cls, "VARIANT", "")),
        "settings": settings,
    }


def read_image_metadata_base64(image_b64: str) -> dict[str, Any]:
    """RPC: parse the CHIRP metadata trailer from a .img payload without importing drivers."""
    raw_image = _decode_image_b64(image_b64)

    _, metadata = chirp_common.CloneModeRadio._strip_metadata(raw_image)
    if not metadata:
        return {"hasMetadata": False}

    vendor = str(metadata.get("vendor", "") or "")
    model = str(metadata.get("model", "") or "")
    variant = metadata.get("variant")
    # Match directory.get_radio_by_image(): prefer a compat entry that names
    # the variant, else fall back to vendor/model alone. MODEL_COMPAT is
    # populated by @directory.model_compat as drivers import, so before any
    # driver is loaded this is a no-op and the catalog's compat entries handle
    # the fast-path lookup in web/js/image-metadata.ts.
    compat = directory.MODEL_COMPAT.get(
        (vendor, model, variant),
        directory.MODEL_COMPAT.get((vendor, model)),
    )
    if compat:
        vendor, model, variant = compat
    return {
        "hasMetadata": True,
        "rclass": str(metadata.get("rclass", "") or ""),
        "vendor": str(vendor),
        "model": str(model),
        # None (no variant recorded) and "" (an explicitly empty variant) are
        # different to CHIRP: get_radio_by_image skips the variant comparison
        # for the former and demands VARIANT == "" for the latter. Collapsing
        # them here would make catalog matching disagree with detection.
        "variant": None if variant is None else str(variant),
    }


def load_image_base64(image_b64: str) -> dict[str, Any]:
    """RPC: load a CHIRP .img payload into a new session for the driver it detects.

    The image decides the driver, so the session is opened here rather than
    by the caller: the reply carries its ``sessionId`` for the browser to
    adopt in place of whatever radio was selected before the load, along with
    the rows, settings and radio identity the image holds. A file WebCHIRP
    exported offline is reopened as the synthetic image it is, with no
    settings and no backing image for an upload.
    """
    raw_image = _decode_image_b64(image_b64)
    origin = _image_origin_from_metadata(raw_image)

    with _temp_image_path(raw_image, prefix="webchirp-") as image_path:
        try:
            radio = directory.get_radio_by_image(image_path)
        except Exception as exc:
            raise ImageDetectionError(f"Unable to detect radio from image: {exc}") from exc

    if not isinstance(radio, chirp_common.CloneModeRadio):
        raise RuntimeUnsupportedError("Loaded image is not a clone-mode CHIRP image")

    # get_radio_by_image may answer with a DynamicRadioAlias subclass; the
    # session is opened for the catalog's own class and records the alias as
    # the class that parses these bytes.
    base_cls = getattr(radio.__class__, "_orig_rclass", radio.__class__)
    module_short = str(base_cls.__module__).rsplit(".", 1)[-1]
    class_name = str(base_cls.__name__)
    session = open_radio_session(module_short, class_name)
    try:
        payload = _read_radio_payload(session, radio, origin)
    except Exception:
        # The session is registered before the driver reads the image, but its
        # id only reaches the browser with a successful reply: a session left
        # behind by a failed read could never be closed, and every retry of
        # the same image would keep another copy of it in the interpreter.
        close_session(session.session_id)
        raise
    return {
        "sessionId": session.session_id,
        "module": module_short,
        "className": class_name,
        "vendor": str(getattr(radio.__class__, "VENDOR", "")),
        "model": str(getattr(radio.__class__, "MODEL", "")),
        "variant": str(getattr(radio.__class__, "VARIANT", "")),
        **payload,
    }

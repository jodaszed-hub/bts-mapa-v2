"""Shared advanced-mode credential for O₂ MAX6 in the desktop Secret Service."""

from contextlib import suppress

from h5_credentials import BACKEND_ERRORS, _collection


_ATTRIBUTES = {"application": "btsmapa.max6", "model": "H362-383", "purpose": "advanced-admin"}


class Max6AdminStore:
    def available(self) -> bool:
        with suppress(*BACKEND_ERRORS), _collection() as collection:
            return collection is not None
        return False

    def get(self) -> str | None:
        with suppress(*BACKEND_ERRORS, UnicodeError), _collection() as collection:
            if collection is not None:
                item = next(collection.search_items(_ATTRIBUTES), None)
                if item is not None and not item.is_locked():
                    return item.get_secret().decode("utf-8") or None
        return None

    def save(self, password: str) -> bool:
        if not isinstance(password, str) or not password:
            return False
        with suppress(*BACKEND_ERRORS, UnicodeError), _collection() as collection:
            if collection is None or any(item.is_locked() for item in collection.search_items(_ATTRIBUTES)):
                return False
            collection.create_item("BTS mapa · MAX6 · rozšířený režim", _ATTRIBUTES,
                                   password.encode("utf-8"), replace=True, content_type="text/plain")
            return True
        return False

    def delete(self) -> bool:
        with suppress(*BACKEND_ERRORS), _collection() as collection:
            if collection is not None:
                items = list(collection.search_items(_ATTRIBUTES))
                if any(item.is_locked() for item in items):
                    return False
                for item in items:
                    item.delete()
                return True
        return False

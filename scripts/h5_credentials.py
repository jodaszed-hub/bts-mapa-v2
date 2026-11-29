"""Store an H5 login in the user's existing, unlocked Secret Service collection."""

from contextlib import closing, contextmanager, suppress
import json

try:
    import secretstorage
    from jeepney.wrappers import DBusErrorResponse
    from secretstorage.exceptions import SecretStorageException
except ImportError:
    secretstorage = None
    BACKEND_ERRORS = (OSError, EOFError)
else:
    BACKEND_ERRORS = (OSError, EOFError, SecretStorageException, DBusErrorResponse)


@contextmanager
def _collection():
    if secretstorage is None:
        yield None
        return
    with closing(secretstorage.dbus_init()) as connection:
        # get_default_collection would try to create a collection if none exists.
        collection = secretstorage.Collection(connection)
        yield None if collection.is_locked() else collection


def _attributes(device_id):
    return {"application": "btsmapa.h5", "device": device_id}


class CredentialStore:
    def available(self) -> bool:
        with suppress(*BACKEND_ERRORS), _collection() as collection:
            return collection is not None
        return False

    def get(self, device_id: str) -> tuple[str, str] | None:
        if not device_id:
            return None
        with suppress(*BACKEND_ERRORS), _collection() as collection:
            if collection is None:
                return None
            item = next(collection.search_items(_attributes(device_id)), None)
            if item is not None and not item.is_locked():
                with suppress(ValueError, UnicodeError):
                    login = json.loads(item.get_secret())
                    if (isinstance(login, list) and len(login) == 2
                            and all(isinstance(value, str) and value for value in login)):
                        return login[0], login[1]
        return None

    def save(self, device_id: str, username: str, password: str) -> bool:
        if not all(isinstance(value, str) and value for value in (device_id, username, password)):
            return False
        with suppress(*BACKEND_ERRORS), _collection() as collection:
            if collection is not None:
                secret = json.dumps([username, password], ensure_ascii=False).encode("utf-8")
                collection.create_item("BTS mapa H5", _attributes(device_id), secret,
                                       replace=True, content_type="application/json")
                return True
        return False

    def delete(self, device_id: str) -> bool:
        if not device_id:
            return False
        with suppress(*BACKEND_ERRORS), _collection() as collection:
            if collection is not None:
                for item in collection.search_items(_attributes(device_id)):
                    item.delete()
                return True
        return False

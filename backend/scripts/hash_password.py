"""Generate an APP_PASSWORD_HASH without putting the password in shell history."""
import getpass
import hashlib
import secrets

password = getpass.getpass("Application password: ")
if len(password) < 12:
    raise SystemExit("Use at least 12 characters")
if password != getpass.getpass("Confirm password: "):
    raise SystemExit("Passwords do not match")
salt = secrets.token_bytes(16)
rounds = 600_000
digest = hashlib.pbkdf2_hmac("sha256", password.encode(), salt, rounds)
print(f"pbkdf2_sha256${rounds}${salt.hex()}${digest.hex()}")

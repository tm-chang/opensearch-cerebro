"""OpenSearch administration API; credentials remain on the server."""
import asyncio
import hashlib
import hmac
import json
import logging
import os
import re
import secrets
import ssl
import threading
import time
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Literal
from urllib.parse import quote, urlsplit

import httpx
from fastapi import Depends, FastAPI, Header, HTTPException, Request, Response
from fastapi.responses import JSONResponse
from pydantic import BaseModel, ConfigDict, Field
from starlette.middleware.trustedhost import TrustedHostMiddleware

SESSION_SECONDS = 8 * 60 * 60
sessions = {}
login_attempts = []
profiles = {}
relocation_previews = {}
cluster_lock = threading.RLock()
quota_status = {}

class QuotaRule(BaseModel):
    model_config = ConfigDict(extra="forbid")
    cluster: str = Field(pattern=r"^[a-zA-Z0-9_-]{1,40}$")
    profile: str = Field(pattern=r"^[a-zA-Z0-9_-]{1,40}$")
    index: str = Field(pattern=r"^[a-z0-9_.*-]{1,255}$")
    uuid: str = Field(max_length=256)
    index_uuids: dict[str, str] = Field(default_factory=dict)
    username: str = Field(min_length=1, max_length=256)
    threshold_bytes: int = Field(gt=0, le=2**63-1, strict=True)

class QuotaInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    index: str = Field(pattern=r"^[a-z0-9_.*-]{1,255}$")
    threshold_bytes: int = Field(gt=0, le=2**63-1, strict=True)

def quota_path():
    return Path(os.getenv("INDEX_QUOTAS_FILE", "index-quotas.json"))

def load_quotas():
    path = quota_path()
    if not path.exists():
        return []
    data = json.loads(path.read_text())
    if not isinstance(data, list):
        raise ValueError("Quota configuration must be an array")
    if not all(isinstance(item, dict) for item in data):
        raise ValueError("Quota rules must be objects")
    rules = [QuotaRule(**item) for item in data]
    if len({(r.cluster, r.profile, r.index) for r in rules}) != len(rules):
        raise ValueError("Duplicate quota rule")
    return rules

def save_quotas(rules):
    path = quota_path()
    temp = path.with_name(path.name + "." + secrets.token_hex(8) + ".tmp")
    try:
        fd = os.open(temp, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
        with os.fdopen(fd, "w") as out:
            json.dump([r.model_dump() for r in rules], out, indent=2)
            out.write("\n")
        os.replace(temp, path)
    finally:
        temp.unlink(missing_ok=True)

class Cluster(BaseModel):
    model_config = ConfigDict(extra="forbid")
    id: str = Field(pattern=r"^[a-zA-Z0-9_-]{1,40}$")
    name: str = Field(min_length=1, max_length=80)
    profile: str = Field(pattern=r"^[a-zA-Z0-9_-]{1,40}$")

class ClusterProfile(BaseModel):
    model_config = ConfigDict(extra="forbid")
    id: str = Field(pattern=r"^[a-zA-Z0-9_-]{1,40}$")
    url: str = Field(max_length=2048)
    username_env: str = Field(default="", pattern=r"^$|^[A-Z_][A-Z0-9_]*$")
    password_env: str = Field(default="", pattern=r"^$|^[A-Z_][A-Z0-9_]*$")
    ca_bundle: str = ""
    allowed_users: list[str] | None = None


def validate_profile(cluster):
    parsed = urlsplit(cluster.url)
    if parsed.scheme not in ("http", "https") or not parsed.hostname or parsed.username or parsed.password or parsed.path not in ("", "/") or parsed.query or parsed.fragment:
        raise ValueError("Cluster URL must be an http(s) origin without credentials or path")
    try:
        port = parsed.port
    except ValueError as exc:
        raise ValueError("Cluster URL port must be between 1 and 65535") from exc
    if port == 0:
        raise ValueError("Cluster URL port must be between 1 and 65535")
    if bool(cluster.username_env) != bool(cluster.password_env):
        raise ValueError("Both credential environment variable names are required")
    if cluster.username_env and parsed.scheme != "https" and os.getenv("ALLOW_INSECURE_CLUSTER_HTTP", "false").lower() != "true":
        raise ValueError("Credentialed cluster profiles require HTTPS")
    if cluster.username_env and (not os.getenv(cluster.username_env) or not os.getenv(cluster.password_env)):
        raise ValueError("Cluster credential environment variables must be set")
    if cluster.allowed_users is not None and any(not user or len(user) > 256 or user.strip() != user for user in cluster.allowed_users):
        raise ValueError("Profile allowed_users must contain non-empty exact usernames")
    if cluster.ca_bundle and not Path(cluster.ca_bundle).is_file():
        raise ValueError("Cluster CA bundle does not exist")
    return cluster


def load_profiles():
    path = os.getenv("CLUSTER_PROFILES_FILE")
    if not path:
        return {}
    entries = [validate_profile(ClusterProfile(**entry)) for entry in json.loads(Path(path).read_text())]
    if len({entry.id for entry in entries}) != len(entries):
        raise ValueError("Duplicate cluster profile ID")
    return {entry.id: entry for entry in entries}


def config_path():
    return Path(os.getenv("CLUSTERS_FILE", "clusters.json"))


def load_clusters():
    path = config_path()
    if not path.exists():
        return []
    entries = [Cluster(**entry) for entry in json.loads(path.read_text())]
    if any(entry.profile not in profiles for entry in entries):
        raise ValueError("Cluster refers to an unknown server profile")
    if len({entry.id for entry in entries}) != len(entries):
        raise ValueError("Duplicate cluster ID")
    return entries


def save_clusters(entries):
    path = config_path()
    # Create a private temporary file, then atomically replace the configuration.
    temp = path.with_name(path.name + "." + secrets.token_hex(8) + ".tmp")
    try:
        fd = os.open(temp, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
        with os.fdopen(fd, "w") as out:
            json.dump([c.model_dump() for c in entries], out, indent=2)
            out.write("\n")
        os.replace(temp, path)
    finally:
        temp.unlink(missing_ok=True)


def verify_password(password, stored):
    try:
        algorithm, rounds, salt, digest = stored.split("$")
        if algorithm != "pbkdf2_sha256" or not 600_000 <= int(rounds) <= 2_000_000:
            return False
        candidate = hashlib.pbkdf2_hmac("sha256", password.encode(), bytes.fromhex(salt), int(rounds)).hex()
        return hmac.compare_digest(candidate, digest)
    except (ValueError, TypeError):
        return False


def ldap_authenticate(username, password):
    from ldap3 import Connection, Server, Tls
    from ldap3.core.exceptions import LDAPInvalidCredentialsResult
    from ldap3.utils.dn import escape_rdn
    url = urlsplit(os.environ["LDAP_URL"])
    if url.scheme != "ldaps" or not url.hostname or url.username or url.password or url.path not in ("", "/") or url.query or url.fragment:
        raise ValueError("LDAP_URL must be an ldaps:// origin")
    template = os.environ["LDAP_USER_DN_TEMPLATE"]
    if template.count("{username}") != 1:
        raise ValueError("LDAP_USER_DN_TEMPLATE must contain {username} exactly once")
    dn = template.replace("{username}", escape_rdn(username))
    tls = Tls(validate=ssl.CERT_REQUIRED, ca_certs_file=os.getenv("LDAP_CA_BUNDLE") or None)
    server = Server(url.hostname, port=url.port or 636, use_ssl=True, tls=tls, connect_timeout=5)
    conn = Connection(server, user=dn, password=password, receive_timeout=10, raise_exceptions=True)
    try:
        try:
            return conn.bind()
        except LDAPInvalidCredentialsResult:
            return False
    finally:
        conn.unbind()


def connection_admin(username):
    configured = os.getenv("CONNECTION_ADMINS")
    if configured is not None:
        return username in {value.strip() for value in configured.split(",") if value.strip()}
    return os.getenv("AUTH_MODE", "local") == "local" and username == os.getenv("APP_USERNAME")


def profile_access(username, profile):
    if profile.allowed_users is not None:
        return username in profile.allowed_users
    return os.getenv("AUTH_MODE", "local") == "local" and username == os.getenv("APP_USERNAME")


def authenticated(request: Request):
    token = request.cookies.get("cerebro_session")
    record = sessions.get(token)
    if not record or record[1] <= time.monotonic():
        sessions.pop(token, None)
        raise HTTPException(401, "Please sign in")
    username = record[0]
    cluster_id = request.path_params.get("cluster_id")
    if cluster_id:
        connection = find_cluster(cluster_id)
        if connection and not profile_access(username, profiles[connection.profile]):
            raise HTTPException(404, "Cluster not found")
    return username


@asynccontextmanager
async def lifespan(app):
    mode = os.getenv("AUTH_MODE", "local")
    if mode not in ("local", "ldap"):
        raise ValueError("AUTH_MODE must be local or ldap")
    if mode == "local" and (not os.getenv("APP_USERNAME") or not os.getenv("APP_PASSWORD_HASH")):
        raise ValueError("Configure APP_USERNAME and APP_PASSWORD_HASH before starting")
    if mode == "ldap" and (not os.getenv("LDAP_URL") or not os.getenv("LDAP_USER_DN_TEMPLATE") or not allowed_ldap_users()):
        raise ValueError("Configure LDAP_URL, LDAP_USER_DN_TEMPLATE and LDAP_ALLOWED_USERS before starting")
    profiles.clear()
    profiles.update(load_profiles())
    load_clusters()
    load_quotas()
    try:
        app.state.quota_poll_seconds = max(5, int(os.getenv("INDEX_QUOTA_POLL_SECONDS", "60")))
    except ValueError as exc:
        raise ValueError("INDEX_QUOTA_POLL_SECONDS must be an integer") from exc
    app.state.quota_lock = asyncio.Lock()
    task = asyncio.create_task(quota_monitor())
    try:
        yield
    finally:
        task.cancel()
        try:
            await task
        except asyncio.CancelledError:
            pass
        sessions.clear()
        login_attempts.clear()
        profiles.clear()
        relocation_previews.clear()
        quota_status.clear()

app = FastAPI(title="OpenSearch Cerebro", lifespan=lifespan)
app.add_middleware(TrustedHostMiddleware, allowed_hosts=["127.0.0.1", "localhost", "testserver"])

@app.middleware("http")
async def security_headers(request: Request, call_next):
    origin = request.headers.get("origin")
    if origin and origin not in {"http://127.0.0.1:5173", "http://localhost:5173", "http://127.0.0.1:8000", "http://localhost:8000"}:
        return JSONResponse({"detail": "Cross-origin requests are forbidden"}, status_code=403)
    if request.method not in ("GET", "HEAD", "OPTIONS") and request.headers.get("x-cerebro-request") != "1":
        return JSONResponse({"detail": "Missing request header"}, status_code=403)
    response = await call_next(request)
    response.headers["Cache-Control"] = "no-store"
    return response

class Login(BaseModel):
    username: str = Field(min_length=1, max_length=256)
    password: str = Field(min_length=1, max_length=1024)

def allowed_ldap_users():
    return {name.strip() for name in os.getenv("LDAP_ALLOWED_USERS", "").split(",") if name.strip()}

@app.post("/api/login")
async def login(payload: Login, response: Response):
    now = time.monotonic()
    # One shared limit also applies when proxy headers claim different addresses.
    login_attempts[:] = [t for t in login_attempts if t > now - 300]
    if len(login_attempts) >= 5:
        raise HTTPException(429, "Too many login attempts; retry later")
    login_attempts.append(now)
    try:
        if os.getenv("AUTH_MODE", "local") == "ldap":
            valid = payload.username in allowed_ldap_users() and await asyncio.to_thread(ldap_authenticate, payload.username, payload.password)
        else:
            valid = hmac.compare_digest(payload.username.encode(), os.environ["APP_USERNAME"].encode()) and await asyncio.to_thread(verify_password, payload.password, os.environ["APP_PASSWORD_HASH"])
    except Exception:
        # Do not leak directory details or credentials.
        raise HTTPException(503, "Authentication service unavailable")
    if not valid:
        raise HTTPException(401, "Invalid username or password")
    now = time.monotonic()
    for key, value in list(sessions.items()):
        if value[1] <= now:
            sessions.pop(key, None)
    token = secrets.token_urlsafe(32)
    sessions[token] = (payload.username, now + SESSION_SECONDS)
    response.set_cookie("cerebro_session", token, httponly=True, samesite="strict", secure=os.getenv("COOKIE_SECURE", "false").lower() == "true", max_age=SESSION_SECONDS, path="/")
    return {"username": payload.username, "connection_admin": connection_admin(payload.username)}

@app.get("/api/session")
def session(username: str = Depends(authenticated)):
    return {"username": username, "connection_admin": connection_admin(username)}

@app.post("/api/logout")
def logout(request: Request, response: Response, username: str = Depends(authenticated)):
    sessions.pop(request.cookies.get("cerebro_session"), None)
    response.delete_cookie("cerebro_session", path="/")
    return {"ok": True}

@app.get("/api/clusters")
def clusters(username: str = Depends(authenticated)):
    return [c.model_dump() for c in load_clusters() if profile_access(username, profiles[c.profile])]

@app.get("/api/profiles")
def list_profiles(username: str = Depends(authenticated)):
    return [{"id": p.id, "url": p.url} for p in profiles.values() if profile_access(username, p)]

@app.put("/api/clusters/{cluster_id}")
def put_cluster(cluster_id: str, cluster: Cluster, username: str = Depends(authenticated)):
    if not connection_admin(username):
        raise HTTPException(403, "Connection administration is not permitted")
    if cluster_id != cluster.id:
        raise HTTPException(400, "Cluster ID mismatch")
    try:
        if cluster.profile not in profiles or not profile_access(username, profiles[cluster.profile]):
            raise HTTPException(404, "Profile not found")
        with cluster_lock:
            current = load_clusters()
            existing = next((c for c in current if c.id == cluster_id), None)
            if existing and not profile_access(username, profiles[existing.profile]):
                raise HTTPException(404, "Cluster not found")
            entries = [c for c in current if c.id != cluster_id] + [cluster]
            save_clusters(entries)
    except (ValueError, OSError) as exc:
        raise HTTPException(400, str(exc))
    return cluster

@app.delete("/api/clusters/{cluster_id}")
def delete_cluster(cluster_id: str, username: str = Depends(authenticated)):
    if not connection_admin(username):
        raise HTTPException(403, "Connection administration is not permitted")
    with cluster_lock:
        entries = load_clusters()
        existing = next((c for c in entries if c.id == cluster_id), None)
        if not existing or not profile_access(username, profiles[existing.profile]):
            raise HTTPException(404, "Cluster not found")
        save_clusters([c for c in entries if c.id != cluster_id])
    return {"ok": True}


def find_cluster(cluster_id):
    return next((c for c in load_clusters() if c.id == cluster_id), None)

async def upstream(cluster_id, expected_profile, username, method, path, **kwargs):
    with cluster_lock:
        connection = find_cluster(cluster_id)
        if not connection or not profile_access(username, profiles[connection.profile]):
            raise HTTPException(404, "Cluster not found")
        if connection.profile != expected_profile:
            raise HTTPException(409, "Connection changed; reload the page before trying again")
        cluster = profiles[connection.profile]
    auth = (os.environ[cluster.username_env], os.environ[cluster.password_env]) if cluster.username_env else None
    try:
        async with httpx.AsyncClient(base_url=cluster.url, auth=auth, verify=cluster.ca_bundle or True, timeout=30, follow_redirects=False, trust_env=False) as client:
            result = await client.request(method, path, **kwargs)
    except httpx.TimeoutException:
        raise HTTPException(502, "OpenSearch connection or request timed out. Check the server and network, then refresh.")
    except (httpx.RequestError, OSError):
        raise HTTPException(502, "Cannot connect to OpenSearch or establish TLS. Check the server, network and certificate, then refresh.")
    try:
        data = result.json()
    except ValueError:
        data = result.text
    return {"status": result.status_code, "data": data}

def quota_key(rule):
    return (rule.cluster, rule.profile, rule.index)

async def quota_index_metadata(cluster, profile, username, index):
    if index in (".", "..", "_all") or index[0] in "_-+" or index.startswith(".ds-"):
        raise ValueError("Enter an exact index name")
    name = quote(index, safe="")
    result = await upstream(cluster, profile, username, "GET", f"/_resolve/index/{name}")
    data = result.get("data")
    if result["status"] != 200 or not isinstance(data, dict):
        raise ValueError("Cannot resolve the index")
    indices = data.get("indices", [])
    if not isinstance(indices, list) or len(indices) != 1 or not isinstance(indices[0], dict) or indices[0].get("name") != index or indices[0].get("data_stream") or data.get("aliases") or data.get("data_streams"):
        raise ValueError("Use an exact standalone index, not an alias or data stream backing index")
    result = await upstream(cluster, profile, username, "GET", f"/{name}/_settings")
    try:
        settings = result["data"][index]["settings"]["index"]
        uuid = settings["uuid"]
        shards = int(settings["number_of_shards"])
        if result["status"] != 200 or not uuid or shards <= 0:
            raise ValueError()
    except (KeyError, TypeError, ValueError):
        raise ValueError("Cannot verify index UUID and primary shard count")
    return uuid, shards

async def resolve_quota_pattern(rule):
    result = await upstream(rule.cluster, rule.profile, rule.username, "GET", f"/_resolve/index/{quote(rule.index, safe='')}?expand_wildcards=open")
    data = result.get("data")
    if result.get("status") != 200 or not isinstance(data, dict) or not isinstance(data.get("indices"), list):
        raise ValueError("Cannot resolve index pattern")
    names = []
    for item in data["indices"]:
        if not isinstance(item, dict) or not isinstance(item.get("name"), str):
            raise ValueError("Malformed index pattern resolution")
        name = item["name"]
        if not re.fullmatch(r"[a-z0-9_.-]{1,255}", name) or name in (".", "..", "_all") or name[0] in "_-+":
            raise ValueError("Invalid index name in pattern resolution")
        # Data stream backing indexes must not be blocked by quota rules.
        if item.get("data_stream") or name.startswith(".ds-"):
            continue
        # Do not trust a malformed or unexpected response to expand the scope.
        pattern = "^" + re.escape(rule.index).replace(r"\*", ".*") + "$"
        if not re.fullmatch(pattern, name):
            raise ValueError("Unexpected index in pattern resolution")
        names.append(name)
    if len(set(names)) != len(names):
        raise ValueError("Duplicate index in pattern resolution")
    return sorted(names)

async def check_quota(rule):
    async with app.state.quota_lock:
        try:
            if "*" not in rule.index:
                quota_status[quota_key(rule)] = await _check_quota(rule)
                return
            # Check the owner and upstream authorization before discovering or pinning indexes.
            validate_quota_owner(rule)
            names = await resolve_quota_pattern(rule)
            statuses = {}
            for name in names:
                try:
                    uuid, _ = await quota_index_metadata(rule.cluster, rule.profile, rule.username, name)
                    if name not in rule.index_uuids:
                        with cluster_lock:
                            rules = load_quotas()
                            current = next((r for r in rules if quota_key(r) == quota_key(rule)), None)
                            if current != rule:
                                raise ValueError("Quota rule changed during check")
                            rule = rule.model_copy(update={"index_uuids": {**rule.index_uuids, name: uuid}})
                            save_quotas([rule if quota_key(r) == quota_key(rule) else r for r in rules])
                    statuses[name] = await _check_quota(rule, name, rule.index_uuids[name])
                except (HTTPException, ValueError, OSError, KeyError, TypeError) as exc:
                    message = exc.detail if isinstance(exc, HTTPException) else str(exc)
                    logging.getLogger(__name__).warning("Index quota %s/%s: %s", rule.cluster, name, message)
                    statuses[name] = {"state": "error", "message": message, "checked_at": time.time()}
                except Exception:
                    logging.getLogger(__name__).exception("Unexpected quota check error for %s/%s", rule.cluster, name)
                    statuses[name] = {"state": "error", "message": "Unexpected quota check error; inspect server logs", "checked_at": time.time()}
            state = "error" if any(s["state"] == "error" for s in statuses.values()) else "monitoring"
            quota_status[quota_key(rule)] = {"state": state, "indices": statuses, "checked_at": time.time()}
        except Exception as exc:
            logging.getLogger(__name__).exception("Error checking index quota %s/%s", rule.cluster, rule.index)
            message = exc.detail if isinstance(exc, HTTPException) else str(exc)
            quota_status[quota_key(rule)] = {"state": "error", "message": message or "Unexpected quota check error; inspect server logs", "checked_at": time.time()}

def validate_quota_owner(rule):
    if os.getenv("ALLOW_WRITES", "false").lower() != "true":
        raise ValueError("Write operations are disabled")
    if not connection_admin(rule.username):
        raise ValueError("Rule owner is no longer a connection administrator")
    if os.getenv("AUTH_MODE", "local") == "ldap" and rule.username not in allowed_ldap_users():
        raise ValueError("Rule owner is no longer allowed to sign in")
    if os.getenv("AUTH_MODE", "local") == "local" and rule.username != os.getenv("APP_USERNAME"):
        raise ValueError("Rule owner is no longer allowed to sign in")

async def _check_quota(rule, index_name=None, expected_uuid=None):
    key = quota_key(rule)
    index_name = index_name or rule.index
    expected_uuid = expected_uuid or rule.uuid
    try:
        validate_quota_owner(rule)
        uuid, primary_shards = await quota_index_metadata(rule.cluster, rule.profile, rule.username, index_name)
        if uuid != expected_uuid:
            raise ValueError("Index UUID changed; recreate the rule after checking the index")
        result = await upstream(rule.cluster, rule.profile, rule.username, "GET", f"/{quote(index_name, safe='')}/_stats/store?level=shards")
        data = result["data"]
        try:
            if result["status"] != 200 or data["_shards"]["failed"] != 0:
                raise ValueError()
            index = data["indices"][index_name]
            if index["uuid"] != expected_uuid:
                raise ValueError()
            shards = index["shards"]
            primary_copies = [copy for copies in shards.values() for copy in copies if copy["routing"]["primary"]]
            if set(shards) != {str(i) for i in range(primary_shards)} or len(primary_copies) != primary_shards or any(sum(copy["routing"]["primary"] is True for copy in copies) != 1 for copies in shards.values()):
                raise ValueError()
            size = index["primaries"]["store"]["size_in_bytes"]
            if type(size) is not int or size < 0:
                raise ValueError()
        except (KeyError, TypeError, ValueError):
            raise ValueError("Incomplete or failed shard statistics")
        status = {"state": "below_threshold", "primary_bytes": size, "checked_at": time.time()}
        if size >= rule.threshold_bytes:
            with cluster_lock:
                current = next((r for r in load_quotas() if quota_key(r) == key), None)
            if current != rule or os.getenv("ALLOW_WRITES", "false").lower() != "true":
                raise ValueError("Quota rule changed during check")
            result = await upstream(rule.cluster, rule.profile, rule.username, "PUT", f"/{quote(index_name, safe='')}/_block/write")
            response = result["data"]
            entries = response.get("indices") if isinstance(response, dict) else None
            if result["status"] >= 300 or not isinstance(response, dict) or response.get("acknowledged") is not True or response.get("shards_acknowledged") is not True or not isinstance(entries, list) or len(entries) != 1 or not isinstance(entries[0], dict) or entries[0].get("name") != index_name or entries[0].get("blocked") is not True or entries[0].get("exception"):
                raise ValueError(f"Write block was not acknowledged (HTTP {result['status']})")
            status["state"] = "blocked"
        return status
    except (HTTPException, ValueError, OSError, KeyError, TypeError) as exc:
        message = exc.detail if isinstance(exc, HTTPException) else str(exc)
        logging.getLogger(__name__).warning("Index quota %s/%s: %s", rule.cluster, index_name, message)
        return {"state": "error", "message": message, "checked_at": time.time()}

async def quota_monitor():
    while True:
        try:
            for rule in load_quotas():
                await check_quota(rule)
        except (ValueError, OSError) as exc:
            logging.getLogger(__name__).error("Cannot load index quotas: %s", exc)
        await asyncio.sleep(app.state.quota_poll_seconds)

@app.get("/api/clusters/{cluster_id}/quotas")
async def get_quotas(cluster_id: str, x_cerebro_profile: str = Header(), username: str = Depends(authenticated)):
    connection = find_cluster(cluster_id)
    if not connection or not profile_access(username, profiles[connection.profile]):
        raise HTTPException(404, "Cluster not found")
    if connection.profile != x_cerebro_profile:
        raise HTTPException(409, "Connection changed; reload the page before trying again")
    return [{"index": r.index, "threshold_bytes": r.threshold_bytes, "uuid": r.uuid, "status": quota_status.get(quota_key(r), {"state": "pending"})} for r in load_quotas() if r.cluster == cluster_id and r.profile == x_cerebro_profile]

@app.put("/api/clusters/{cluster_id}/quotas")
async def put_quota(cluster_id: str, payload: QuotaInput, x_cerebro_profile: str = Header(), username: str = Depends(authenticated)):
    if not connection_admin(username):
        raise HTTPException(403, "Connection administration is not permitted")
    if os.getenv("ALLOW_WRITES", "false").lower() != "true":
        raise HTTPException(403, "Write operations are disabled")
    try:
        if payload.index in (".", "..", "_all") or payload.index[0] in "_-+" or payload.index.startswith(".ds-"):
            raise ValueError("Enter an index name or wildcard pattern")
        uuid = "" if "*" in payload.index else (await quota_index_metadata(cluster_id, x_cerebro_profile, username, payload.index))[0]
        rule = QuotaRule(cluster=cluster_id, profile=x_cerebro_profile, index=payload.index, uuid=uuid, username=username, threshold_bytes=payload.threshold_bytes)
        async with app.state.quota_lock:
            with cluster_lock:
                connection = find_cluster(cluster_id)
                if not connection or connection.profile != x_cerebro_profile or not profile_access(username, profiles[connection.profile]):
                    raise HTTPException(409, "Connection changed; reload the page before trying again")
                existing_rules = load_quotas()
                existing = next((r for r in existing_rules if quota_key(r) == quota_key(rule)), None)
                if existing and "*" in rule.index:
                    rule = rule.model_copy(update={"index_uuids": existing.index_uuids})
                rules = [r for r in existing_rules if quota_key(r) != quota_key(rule)]
                save_quotas(rules + [rule])
            quota_status.pop(quota_key(rule), None)
        return {"ok": True, "uuid": uuid}
    except (ValueError, OSError) as exc:
        raise HTTPException(400, str(exc))

@app.delete("/api/clusters/{cluster_id}/quotas/{index}")
async def delete_quota(cluster_id: str, index: str, x_cerebro_profile: str = Header(), username: str = Depends(authenticated)):
    if not connection_admin(username):
        raise HTTPException(403, "Connection administration is not permitted")
    connection = find_cluster(cluster_id)
    if not connection or not profile_access(username, profiles[connection.profile]):
        raise HTTPException(404, "Cluster not found")
    if connection.profile != x_cerebro_profile:
        raise HTTPException(409, "Connection changed; reload the page before trying again")
    async with app.state.quota_lock:
        with cluster_lock:
            rules = load_quotas()
            save_quotas([r for r in rules if quota_key(r) != (cluster_id, x_cerebro_profile, index)])
        quota_status.pop((cluster_id, x_cerebro_profile, index), None)
    return {"ok": True}

@app.get("/api/clusters/{cluster_id}/overview")
async def overview(cluster_id: str, x_cerebro_profile: str = Header(), username: str = Depends(authenticated)):
    endpoints = {"info": "/", "health": "/_cluster/health", "nodes": "/_cat/nodes?format=json&bytes=b", "indices": "/_cat/indices?format=json&bytes=b", "shards": "/_cat/shards?format=json&bytes=b", "node_stats": "/_nodes/stats/os,process,jvm,fs"}
    async def get_endpoint(key, path):
        try:
            return await upstream(cluster_id, x_cerebro_profile, username, "GET", path)
        except HTTPException as exc:
            if exc.status_code != 502:
                raise
            return {"status": 502, "data": {"error": exc.detail}}
    results = await asyncio.gather(*(get_endpoint(key, path) for key, path in endpoints.items()))
    return dict(zip(endpoints, results))

class ConsoleRequest(BaseModel):
    method: str = Field(pattern="^(GET|POST|PUT|DELETE|HEAD)$")
    path: str = Field(min_length=1, max_length=4096)
    body: str | None = Field(default=None, max_length=1_000_000)

def is_readonly_path(path):
    parsed = urlsplit(path)
    clean = parsed.path
    if "%" in clean:
        return False
    exact = {"/", "/_cluster/health", "/_cluster/settings", "/_alias", "/_index_template", "/_snapshot"}
    return clean in exact or bool(re.fullmatch(r"/_cat/(nodes|indices|shards|health|aliases|templates|repositories|snapshots)", clean)) or bool(re.fullmatch(r"/[a-zA-Z0-9_.-]+/_(settings|mapping)", clean))

@app.post("/api/clusters/{cluster_id}/console")
async def console(cluster_id: str, payload: ConsoleRequest, x_cerebro_profile: str = Header(), username: str = Depends(authenticated)):
    path = payload.path
    if not path.startswith("/") or path.startswith("//") or "\\" in path or "#" in path or any(ord(c) < 32 for c in path):
        raise HTTPException(400, "Path must be a relative OpenSearch API path")
    if os.getenv("ALLOW_WRITES", "false").lower() != "true" and (payload.method not in ("GET", "HEAD") or not is_readonly_path(path)):
        raise HTTPException(403, "Only approved read-only API paths are enabled")
    return await upstream(cluster_id, x_cerebro_profile, username, payload.method, path, content=payload.body, headers={"content-type": "application/json"})


class AllocationTarget(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    index: str = Field(min_length=1, max_length=255)
    shard: int = Field(ge=0)
    primary: bool


class DiagnosticRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    action: Literal["health", "stats", "pending_tasks", "tasks", "task_get", "allocation", "node_stats", "allocation_explain"]
    body: dict = Field(default_factory=dict)


@app.post("/api/clusters/{cluster_id}/diagnostics")
async def diagnostics(cluster_id: str, payload: DiagnosticRequest, x_cerebro_profile: str = Header(), username: str = Depends(authenticated)):
    paths = {"health": "/_cluster/health", "stats": "/_cluster/stats", "pending_tasks": "/_cluster/pending_tasks", "tasks": "/_tasks?group_by=nodes", "allocation": "/_cat/allocation?format=json&bytes=b", "node_stats": "/_nodes/stats"}
    if payload.action == "task_get":
        task_id = payload.body.get("task_id")
        if set(payload.body) != {"task_id"} or not isinstance(task_id, str) or not re.fullmatch(r"[a-zA-Z0-9_-]{1,128}:[0-9]{1,20}", task_id):
            raise HTTPException(400, "Provide a valid node-qualified task ID")
        return await upstream(cluster_id, x_cerebro_profile, username, "GET", f"/_tasks/{task_id}")
    if payload.action != "allocation_explain":
        if payload.body:
            raise HTTPException(400, "This diagnostic does not accept a request body")
        return await upstream(cluster_id, x_cerebro_profile, username, "GET", paths[payload.action])
    if not payload.body:
        return await upstream(cluster_id, x_cerebro_profile, username, "GET", "/_cluster/allocation/explain")
    try:
        target = AllocationTarget.model_validate(payload.body)
    except ValueError:
        raise HTTPException(422, "Provide index, non-negative shard number, and primary flag")
    return await upstream(cluster_id, x_cerebro_profile, username, "POST", "/_cluster/allocation/explain", json=target.model_dump())

class Operation(BaseModel):
    action: str
    name: str = Field(default="", max_length=255)
    secondary: str = Field(default="", max_length=255)
    body: dict = Field(default_factory=dict)


class ShardMove(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    index: str = Field(pattern=r"^[a-zA-Z0-9.][a-zA-Z0-9_.-]{0,254}$")
    shard: int = Field(ge=0)
    from_node: str = Field(pattern=r"^[a-zA-Z0-9_-][a-zA-Z0-9_.-]{0,254}$")
    to_node: str = Field(pattern=r"^[a-zA-Z0-9_-][a-zA-Z0-9_.-]{0,254}$")


class ShardMoveApply(BaseModel):
    model_config = ConfigDict(extra="forbid")
    preview_token: str = Field(min_length=30, max_length=128)


def reroute_approved(result):
    if result.get("status") != 200 or not isinstance(result.get("data"), dict):
        return False
    data = result["data"]
    explanations = data.get("explanations")
    if data.get("acknowledged") is not True or not isinstance(explanations, list) or len(explanations) != 1:
        return False
    entry = explanations[0]
    if not isinstance(entry, dict) or entry.get("command") != "move":
        return False
    decisions = entry.get("decisions")
    return isinstance(decisions, list) and bool(decisions) and all(isinstance(d, dict) and d.get("decision") == "YES" for d in decisions)


@app.post("/api/clusters/{cluster_id}/shard-relocation/preview")
async def preview_shard_move(cluster_id: str, payload: ShardMove, request: Request, x_cerebro_profile: str = Header(), username: str = Depends(authenticated)):
    if payload.from_node == payload.to_node or payload.from_node in ("_all", "_local") or payload.to_node in ("_all", "_local"):
        raise HTTPException(400, "Provide different specific source and destination nodes")
    command = {"commands": [{"move": payload.model_dump()}]}
    result = await upstream(cluster_id, x_cerebro_profile, username, "POST", "/_cluster/reroute?dry_run=true&explain=true", json=command)
    now = time.monotonic()
    for key, value in list(relocation_previews.items()):
        if value[0] <= now:
            relocation_previews.pop(key, None)
    token = None
    if reroute_approved(result):
        token = secrets.token_urlsafe(32)
        relocation_previews[token] = (now + 300, request.cookies.get("cerebro_session"), cluster_id, x_cerebro_profile, command)
    return {"result": result, "preview_token": token, "expires_in_seconds": 300 if token else None}


@app.post("/api/clusters/{cluster_id}/shard-relocation/apply")
async def apply_shard_move(cluster_id: str, payload: ShardMoveApply, request: Request, x_cerebro_profile: str = Header(), username: str = Depends(authenticated)):
    if not any(os.getenv(key, "false").lower() == "true" for key in ("ALLOW_SHARD_RELOCATION", "ALLOW_WRITES")):
        raise HTTPException(403, "Shard relocation is disabled")
    preview = relocation_previews.pop(payload.preview_token, None)
    if not preview or preview[0] <= time.monotonic() or preview[1:4] != (request.cookies.get("cerebro_session"), cluster_id, x_cerebro_profile):
        raise HTTPException(409, "Preview is missing, expired, or no longer valid; run a new preview")
    return await upstream(cluster_id, x_cerebro_profile, username, "POST", "/_cluster/reroute?dry_run=false&explain=true", json=preview[4])


class TemplateOperation(BaseModel):
    model_config = ConfigDict(extra="forbid")
    action: Literal["component_list", "component_get", "component_save", "component_delete", "legacy_list", "legacy_get", "legacy_save", "legacy_delete", "simulate_template", "simulate_index", "simulate_candidate"]
    name: str = Field(default="", max_length=255)
    body: dict = Field(default_factory=dict)


class PluginOperation(BaseModel):
    model_config = ConfigDict(extra="forbid")
    action: str = Field(min_length=1, max_length=40)
    name: str = Field(default="", max_length=255)
    body: dict = Field(default_factory=dict)
    seq_no: int | None = Field(default=None, ge=0, strict=True)
    primary_term: int | None = Field(default=None, ge=1, strict=True)


# method, path, requires name, mutates state, request body mode
PLUGIN_OPERATIONS = {
    "ism_list": ("GET", "/_plugins/_ism/policies", False, False, "none"),
    "ism_explain": ("GET", "/_plugins/_ism/explain/{}", True, False, "none"),
    "ism_add": ("POST", "/_plugins/_ism/add/{}", True, True, "json"),
    "ism_remove": ("POST", "/_plugins/_ism/remove/{}", True, True, "none"),
    "ism_get": ("GET", "/_plugins/_ism/policies/{}", True, False, "none"),
    "ism_save": ("PUT", "/_plugins/_ism/policies/{}", True, True, "json"),
    "ism_delete": ("DELETE", "/_plugins/_ism/policies/{}", True, True, "none"),
    "stream_list": ("GET", "/_data_stream", False, False, "none"),
    "stream_stats": ("GET", "/_data_stream/{}/_stats", True, False, "none"),
    "stream_get": ("GET", "/_data_stream/{}", True, False, "none"),
    "stream_create": ("PUT", "/_data_stream/{}", True, True, "none"),
    "stream_delete": ("DELETE", "/_data_stream/{}", True, True, "none"),
    "pipeline_list": ("GET", "/_ingest/pipeline", False, False, "none"),
    "pipeline_get": ("GET", "/_ingest/pipeline/{}", True, False, "none"),
    "pipeline_save": ("PUT", "/_ingest/pipeline/{}", True, True, "json"),
    "pipeline_delete": ("DELETE", "/_ingest/pipeline/{}", True, True, "none"),
    "alert_list": ("GET", "/_plugins/_alerting/monitors/_search", False, False, "match_all"),
    "alert_alerts": ("GET", "/_plugins/_alerting/monitors/alerts", False, False, "none"),
    "alert_get": ("GET", "/_plugins/_alerting/monitors/{}", True, False, "none"),
    "alert_create": ("POST", "/_plugins/_alerting/monitors", False, True, "json"),
    "alert_update": ("PUT", "/_plugins/_alerting/monitors/{}", True, True, "json"),
    "alert_delete": ("DELETE", "/_plugins/_alerting/monitors/{}", True, True, "none"),
    "ml_models": ("GET", "/_plugins/_ml/models/_search", False, False, "match_all"),
    "ml_tasks": ("GET", "/_plugins/_ml/tasks/_search", False, False, "match_all"),
    "ml_model_get": ("GET", "/_plugins/_ml/models/{}", True, False, "none"),
    "ml_task_get": ("GET", "/_plugins/_ml/tasks/{}", True, False, "none"),
    "ml_deploy": ("POST", "/_plugins/_ml/models/{}/_deploy", True, True, "none"),
    "ml_undeploy": ("POST", "/_plugins/_ml/models/{}/_undeploy", True, True, "none"),
    "ccr_stats": ("GET", "/_plugins/_replication/follower_stats", False, False, "none"),
    "ccr_get": ("GET", "/_plugins/_replication/{}/_status", True, False, "none"),
    "ccr_start": ("PUT", "/_plugins/_replication/{}/_start", True, True, "json"),
    "ccr_pause": ("POST", "/_plugins/_replication/{}/_pause", True, True, "empty"),
    "ccr_resume": ("POST", "/_plugins/_replication/{}/_resume", True, True, "empty"),
    "ccr_stop": ("POST", "/_plugins/_replication/{}/_stop", True, True, "empty"),
    "workload_list": ("GET", "/_wlm/workload_group", False, False, "none"),
    "workload_stats": ("GET", "/_wlm/stats", False, False, "none"),
    "workload_get": ("GET", "/_wlm/workload_group/{}", True, False, "none"),
    "workload_create": ("PUT", "/_wlm/workload_group", False, True, "json"),
    "workload_update": ("PUT", "/_wlm/workload_group/{}", True, True, "json"),
    "workload_delete": ("DELETE", "/_wlm/workload_group/{}", True, True, "none"),
}


@app.post("/api/clusters/{cluster_id}/plugin-operations")
async def plugin_operations(cluster_id: str, payload: PluginOperation, x_cerebro_profile: str = Header(), username: str = Depends(authenticated)):
    route = PLUGIN_OPERATIONS.get(payload.action)
    if not route:
        raise HTTPException(400, "Unknown operation")
    method, path, needs_name, writes, body_mode = route
    if needs_name:
        if not re.fullmatch(r"[a-zA-Z0-9_.-]{1,255}", payload.name) or payload.name in (".", "..", "_all"):
            raise HTTPException(400, "Provide one valid resource name")
        path = path.format(quote(payload.name, safe=""))
    elif payload.name:
        raise HTTPException(400, "This operation does not accept a name")
    if (payload.seq_no is None) != (payload.primary_term is None) or (payload.action not in ("ism_save", "alert_update") and payload.seq_no is not None):
        raise HTTPException(400, "Both version parameters are allowed only for ISM and alert updates")
    if payload.action == "alert_update" and payload.seq_no is None:
        raise HTTPException(400, "Monitor updates require sequence number and primary term")
    if payload.action in ("ism_save", "alert_update") and payload.seq_no is not None:
        path += f"?if_seq_no={payload.seq_no}&if_primary_term={payload.primary_term}"
    if body_mode != "json" and payload.body:
        raise HTTPException(400, "This operation does not accept a request body")
    if writes and os.getenv("ALLOW_WRITES", "false").lower() != "true":
        raise HTTPException(403, "Management writes are disabled")
    if body_mode == "match_all":
        return await upstream(cluster_id, x_cerebro_profile, username, method, path, json={"query": {"match_all": {}}})
    if body_mode in ("json", "empty"):
        return await upstream(cluster_id, x_cerebro_profile, username, method, path, json=payload.body if body_mode == "json" else {})
    return await upstream(cluster_id, x_cerebro_profile, username, method, path)


@app.post("/api/clusters/{cluster_id}/template-operations")
async def template_operations(cluster_id: str, payload: TemplateOperation, x_cerebro_profile: str = Header(), username: str = Depends(authenticated)):
    action = payload.action
    routes = {
        "component_list": ("GET", "/_component_template", False),
        "component_get": ("GET", "/_component_template/{}", True),
        "component_save": ("PUT", "/_component_template/{}", True),
        "component_delete": ("DELETE", "/_component_template/{}", True),
        "legacy_list": ("GET", "/_template", False),
        "legacy_get": ("GET", "/_template/{}", True),
        "legacy_save": ("PUT", "/_template/{}", True),
        "legacy_delete": ("DELETE", "/_template/{}", True),
        "simulate_template": ("POST", "/_index_template/_simulate/{}", True),
        "simulate_index": ("POST", "/_index_template/_simulate_index/{}", True),
        "simulate_candidate": ("POST", "/_index_template/_simulate", False),
    }
    method, path, needs_name = routes[action]
    if needs_name:
        if not re.fullmatch(r"[a-zA-Z0-9_.-]{1,255}", payload.name) or payload.name in (".", "..", "_all"):
            raise HTTPException(400, "Provide one valid resource name")
        path = path.format(quote(payload.name, safe=""))
    elif payload.name:
        raise HTTPException(400, "This operation does not accept a name")
    needs_body = action in ("component_save", "legacy_save", "simulate_candidate")
    if not needs_body and payload.body:
        raise HTTPException(400, "This operation does not accept a request body")
    if action in ("component_save", "component_delete", "legacy_save", "legacy_delete") and not any(os.getenv(key, "false").lower() == "true" for key in ("ALLOW_WRITES", "ALLOW_TEMPLATE_WRITES")):
        raise HTTPException(403, "Template writes are disabled")
    if needs_body:
        return await upstream(cluster_id, x_cerebro_profile, username, method, path, json=payload.body)
    return await upstream(cluster_id, x_cerebro_profile, username, method, path)

STATIC_OPERATIONS = {
    'aliases_list': ('GET', '/_alias'),
    'aliases_update': ('POST', '/_aliases'),
    'templates_list': ('GET', '/_index_template'),
    'repositories_list': ('GET', '/_snapshot'),
    'cluster_settings_get': ('GET', '/_cluster/settings?include_defaults=true'),
    'cluster_settings_update': ('PUT', '/_cluster/settings'),
}


NAMED_OPERATIONS = {
    'index_create': ('PUT', '/{}'),
    'index_delete': ('DELETE', '/{}'),
    'index_open': ('POST', '/{}/_open'),
    'index_close': ('POST', '/{}/_close'),
    'index_refresh': ('POST', '/{}/_refresh'),
    'index_flush': ('POST', '/{}/_flush'),
    'index_force_merge': ('POST', '/{}/_forcemerge?wait_for_completion=false'),
    'index_clear_cache': ('POST', '/{}/_cache/clear'),
    'index_settings_get': ('GET', '/{}/_settings'),
    'index_settings_update': ('PUT', '/{}/_settings'),
    'index_mapping_get': ('GET', '/{}/_mapping'),
    'analyze': ('POST', '/{}/_analyze'),
    'template_save': ('PUT', '/_index_template/{}'),
    'template_delete': ('DELETE', '/_index_template/{}'),
    'repository_save': ('PUT', '/_snapshot/{}'),
    'repository_delete': ('DELETE', '/_snapshot/{}'),
    'snapshots_list': ('GET', '/_snapshot/{}/_all'),
}


TWO_NAME_OPERATIONS = {
    'snapshot_create': ('PUT', '/_snapshot/{}/{}'),
    'snapshot_delete': ('DELETE', '/_snapshot/{}/{}'),
    'snapshot_restore': ('POST', '/_snapshot/{}/{}/_restore'),
}


@app.post("/api/clusters/{cluster_id}/operations")
async def operation(cluster_id: str, payload: Operation, x_cerebro_profile: str = Header(), username: str = Depends(authenticated)):
    # Names are single path segments, never arbitrary user-supplied URLs.
    def segment(value):
        if not value or not re.fullmatch(r"[a-zA-Z0-9_.-]+", value) or value in (".", ".."):
            raise HTTPException(400, "Provide a valid resource name")
        return quote(value, safe="")
    action = payload.action
    body = payload.body
    if action == "cluster_settings_describe":
        names = payload.body.get("names")
        if (set(payload.body) != {"names"} or not isinstance(names, list) or not 1 <= len(names) <= 40
                or any(not isinstance(name, str) or not re.fullmatch(r"[a-zA-Z0-9_.-]{1,255}", name) for name in names)):
            raise HTTPException(400, "Provide 1 to 40 exact cluster setting names")
        query = quote(",".join(names), safe=",")
        return await upstream(cluster_id, x_cerebro_profile, username, "GET", f"/_cluster/settings/_describe?settings={query}")
    if action == "task_cancel":
        if not re.fullmatch(r"[a-zA-Z0-9_-]{1,128}:[0-9]{1,20}", payload.name):
            raise HTTPException(400, "Provide a valid node-qualified task ID")
        method, path = "POST", f"/_tasks/{payload.name}/_cancel"
        body = {}
    elif action == "index_reindex":
        source, destination = segment(payload.name), segment(payload.secondary)
        if source == destination or source == "_all" or destination == "_all":
            raise HTTPException(400, "Provide two different named indexes")
        method, path = "POST", "/_reindex?wait_for_completion=false"
        body = {"source": {"index": source}, "dest": {"index": destination, "op_type": "create"}}
    elif action in STATIC_OPERATIONS:
        method, path = STATIC_OPERATIONS[action]
    elif action in NAMED_OPERATIONS:
        if action in ("index_force_merge", "index_clear_cache") and payload.name == "_all":
            raise HTTPException(400, "Provide one named index")
        method, pattern = NAMED_OPERATIONS[action]; path = pattern.format(segment(payload.name))
    elif action in TWO_NAME_OPERATIONS:
        method, pattern = TWO_NAME_OPERATIONS[action]; path = pattern.format(segment(payload.name), segment(payload.secondary))
    else:
        raise HTTPException(400, "Unknown operation")
    if method not in ("GET", "HEAD") and action != "analyze" and os.getenv("ALLOW_WRITES", "false").lower() != "true":
        raise HTTPException(403, "Write operations are disabled")
    if action in ("task_cancel", "index_force_merge", "index_clear_cache"):
        return await upstream(cluster_id, x_cerebro_profile, username, method, path)
    return await upstream(cluster_id, x_cerebro_profile, username, method, path, json=body if method in ("PUT", "POST") else None)

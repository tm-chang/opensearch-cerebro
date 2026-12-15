# OpenSearch Cerebro

OpenSearch Cerebro is a local web application for inspecting and administering OpenSearch clusters. It is a React and FastAPI rewrite of the concepts and workflows of [Cerebro](https://github.com/lmenezes/cerebro), with improvements and additional management features for OpenSearch. It does not yet provide complete Cerebro feature parity.

We gratefully acknowledge Leonardo Menezes and the Cerebro contributors for the original project and their work. The original Cerebro is distributed under the MIT License; its copyright and license notice is preserved in [LICENSE.cerebro](LICENSE.cerebro).

## Current status

The application provides the following workflows. API availability and results depend on the OpenSearch version, installed plugins and the permissions of the configured service account.

- **Cluster overview:** a node-by-index shard matrix with filtering and pagination, cluster health, node metrics, and node, index and shard tables. The Nodes page shows physical memory, JVM heap and filesystem used and total capacities, plus disk space available to OpenSearch. Data comes from separate requests rather than an atomic snapshot; refresh to update it. Missing statistics and partial errors are shown explicitly.
- **Diagnostics and tasks:** cluster health and statistics, pending cluster-manager tasks, running tasks, disk allocation, node statistics and allocation explanations. Task cancellation requires writes and does not guarantee termination.
- **Shard placement and relocation:** inspect shard copies by node, or select a started shard from the overview to prepare a move. Relocation requires an OpenSearch dry run and a session-bound, single-use confirmation token valid for five minutes; applying a move starts relocation but does not establish that it completed. Check cluster health and placement afterwards. Prefer unique node IDs. Ambiguous nodes and unassigned shards cannot be moved from the overview.
- **Index management:** create, delete, open, close, refresh and flush indexes; manage settings, mappings and aliases; run force merge, clear cache and reindex. Force merge and reindex run asynchronously. Reindex uses `op_type=create` and may leave a partial destination after failure or cancellation. Check alias targets before maintenance.
- **Templates and analysis:** manage composable, component and legacy templates; simulate templates or analyze text. The legacy template API is deprecated by OpenSearch.
- **Snapshots and cluster settings:** manage snapshot repositories and snapshots, restore snapshots, and inspect or change individually listed dynamic scalar cluster settings using the form. Dynamic classification requires OpenSearch 3.10 or newer and permission to use the Describe Cluster Settings API; static and unverified settings are omitted. Choose persistent or transient scope; reset removes only the selected override. Dynamic setting updates require `ALLOW_WRITES=true` and OpenSearch permissions. List or object values require the REST console.
- **Plugin workflows:** selected operations for Index State Management, data streams, ingest pipelines, Alerting, Machine Learning, cross-cluster replication and Workload Management. These pages expose a subset of each API, show raw responses and use the default first page for list/search operations. Plugin and version compatibility must be checked against the target cluster. Some operations are destructive, including data stream deletion and ISM policy actions; stopping replication converts the follower to a regular index.
- **REST console and connections:** issue OpenSearch requests and switch between named connections backed by administrator-approved profiles. URLs, TLS settings, credentials and profile access are controlled on the server.
- **Authentication:** one local account or LDAP simple bind over LDAPS, with explicit LDAP user and per-profile access lists. Sessions are process-local and expire after eight hours.

Writes are disabled by default. `ALLOW_WRITES=true` enables application management writes and unrestricted REST console write methods. `ALLOW_TEMPLATE_WRITES=true` separately enables component and legacy template writes, and `ALLOW_SHARD_RELOCATION=true` separately enables the dedicated relocation flow. The latter does not constrain the REST console if broad writes are also enabled. With writes disabled, the console permits only approved GET/HEAD paths; analysis, template simulation, diagnostics and relocation preview remain available. OpenSearch still enforces its own permissions.

### Index quota

An administrator can add a quota under **Index maintenance** for an exact standalone index or a wildcard pattern such as `abc*`, which includes `abcd`. Each matching index is checked against the threshold separately; storage is not aggregated across indexes. New matching open indexes are discovered on each scan. Wildcard matching uses OpenSearch open-index expansion, excludes hidden indexes, data streams and their backing indexes, and never sends a wildcard in a block request. For a 50 GiB target, enter `45` GiB as the block threshold. The backend periodically reads primary shard store statistics and calls `PUT /<index>/_block/write` when the threshold is reached. It verifies the index UUID, all expected primary shards, and the block acknowledgement. Aliases are not targets. Data streams and their backing indexes are excluded. Each discovered name is pinned to its UUID in the rule file; a same-name replacement reports an error until the rule is removed and recreated. Overlapping rules are evaluated independently, so any matching rule can block the index. The service account requires permission to resolve the index, read its settings and statistics, and add a write block.

This is an early stop, not a hard storage quota. Polling delay, request latency, writes in flight, and segment merges can cause the size to exceed the threshold. Primary store excludes replicas and translogs. Choose the reserve based on observed ingestion and disk use. A failed check cannot stop writes. Index UUID checks and the block request are separate, so an external delete and recreation between them can target the replacement index. Review status and server logs and use independent monitoring. The monitor works only while the backend is running with `ALLOW_WRITES=true` and the rule owner's login allowance, administrator and profile access intact. Enabling `ALLOW_WRITES` also enables the other management and console writes described above.

Rules are saved without credentials in `INDEX_QUOTAS_FILE` (default `index-quotas.json` in the backend working directory; `/data/index-quotas.json` in the container). Keep the parent directory writable and persistent. Run one backend worker and one instance for each rule file. Multiple workers or instances are not coordinated. `INDEX_QUOTA_POLL_SECONDS` sets the delay between complete scans, default 60 seconds and minimum 5; scans themselves take additional time. Index checks run sequentially and each needs multiple requests; a large or slow wildcard match delays other rules and quota rule edits. Status is in memory and resets at restart. Removing a rule never removes an existing write block. To resume writes, first resolve the capacity issue and remove or adjust the rule, then explicitly set `index.blocks.write` to `false` through index settings. An unchanged rule will block the index again if it remains above threshold.

This is a local administrative tool under development, not a hardened network or multi-tenant service. Full Cerebro workflows and history, LDAP group authorization, per-user operation roles, AWS SigV4, distributed sessions, audit logs and real-cluster compatibility testing remain outstanding. Use a non-production cluster and a least-privilege service account when evaluating it.

## Getting started

Requires Python 3.14 and Node.js 20.19+ or 22.12+. In this directory:

```sh
python3.14 -m venv .venv
.venv/bin/pip install -r backend/requirements.txt
.venv/bin/python backend/scripts/hash_password.py
```

Enter and confirm a password of at least 12 characters. Copy the output hash into the environment of the backend process (single-quote it because it contains `$`):

```sh
export AUTH_MODE=local
export APP_USERNAME=operator
export APP_PASSWORD_HASH='paste-the-generated-hash-here'
# Optional: define credentials for one or more OpenSearch connections.
export OS_PROD_USER='your-service-account'
export OS_PROD_PASSWORD='your-service-account-password'
export CLUSTER_PROFILES_FILE="$PWD/backend/cluster-profiles.json"
# Optional: enables ALL management writes and REST console writes.
# export ALLOW_WRITES=true
# Alternative: enable only component and legacy template writes.
# export ALLOW_TEMPLATE_WRITES=true
# Alternative: enable shard moves through the preview/confirmation flow.
# export ALLOW_SHARD_RELOCATION=true
cd backend
../.venv/bin/uvicorn app.main:app --host 127.0.0.1 --port 8000
```

In a second terminal:

```sh
cd frontend
npm install
npm run dev
```

Before running the backend command above, create `backend/cluster-profiles.json` with administrator-controlled profiles. Keep the file outside the reach of application users and source control. Do not put credential values in it:

```json
[
  {
    "id": "production",
    "url": "https://opensearch.example:9200",
    "username_env": "OS_PROD_USER",
    "password_env": "OS_PROD_PASSWORD",
    "ca_bundle": "/absolute/path/to/ca.pem",
    "allowed_users": ["operator", "alice"]
  }
]
```

Each profile has a separate exact-username `allowed_users` list. In local authentication mode, an omitted list permits only `APP_USERNAME` for compatibility. In LDAP mode, an omitted or empty list grants nobody access. List the connection administrator in each profile they need to manage as well as use; connection administration does not grant access to a profile. Login and profile access are separate: LDAP users must also be present in `LDAP_ALLOWED_USERS`.

Only accounts in the comma-separated `CONNECTION_ADMINS` environment variable can add, change or remove connections. When unset, local mode defaults to `APP_USERNAME` and LDAP mode defaults to no connection administrators. The browser only sends a connection ID, display name and approved profile ID; cluster URLs, credential references, CA settings and access lists are managed on the server. The connection file is written atomically with mode 0600 and contains no passwords. Use a separate least-privilege OpenSearch service account and separate credential environment variables for each cluster.

For a local unsecured cluster, omit the three optional authentication and CA fields and use `http://127.0.0.1:9200`. Anonymous HTTP traffic, including cluster data and operations, is unencrypted. Profiles using credentials require HTTPS by default. `ALLOW_INSECURE_CLUSTER_HTTP=true` permits credentials over HTTP only for temporary isolated testing; anyone on the path can capture them. Certificate verification remains enabled for HTTPS in the standard application. The backend reads profiles at startup. Restart it after changing the file, permissions or credentials; restart also invalidates existing sessions. Requests already in progress may complete. Visit http://127.0.0.1:5173, sign in, and open **Connections** to add a display name and select an authorized profile. The parent directory's `.env` is not loaded automatically.

Existing `clusters.json` files from the earlier version contain URLs and credential references directly and cannot be loaded by this version. Stop the backend and keep a backup of that file. Create approved profiles as above, then replace the old file with entries in the format `[{"id":"existing-id","name":"Display name","profile":"production"}]`. Verify every profile ID and start the backend. The application deliberately refuses to start if the old format or an unknown profile remains.

If another browser session changes the selected connection's profile, operations from the stale session return HTTP 409. Reload the page and check the selected cluster before retrying.

## Container image

Build the image from this directory with a Docker-compatible builder:

```sh
docker build -t opensearch-cerebro:local .
```

The image serves the built frontend and API on port 8000 in one process. It runs as a non-root user and preserves the application's localhost Host and Origin restrictions. Prepare `APP_USERNAME` and `APP_PASSWORD_HASH` as described above, then start a local test container:

```sh
export AUTH_MODE=local
export APP_USERNAME=operator
export APP_PASSWORD_HASH='paste-the-generated-hash-here'
docker run --rm --name opensearch-cerebro \
  -p 127.0.0.1:8000:8000 \
  --env AUTH_MODE --env APP_USERNAME --env APP_PASSWORD_HASH \
  --mount type=volume,source=opensearch-cerebro-data,target=/data \
  opensearch-cerebro:local
```

Open `http://127.0.0.1:8000`. The image starts with no OpenSearch profiles. To use a cluster, mount an administrator-controlled profiles JSON file and any CA bundle read-only, set `CLUSTER_PROFILES_FILE` to its container path, and provide its referenced credential environment variables to the container. For example, with a profile using `OS_PROD_USER` and `OS_PROD_PASSWORD` and referring to `/config/ca.pem`:

```sh
# Set OS_PROD_USER and OS_PROD_PASSWORD in your environment first.
docker run --rm --name opensearch-cerebro \
  -p 127.0.0.1:8000:8000 \
  --env AUTH_MODE --env APP_USERNAME --env APP_PASSWORD_HASH \
  --env OS_PROD_USER --env OS_PROD_PASSWORD \
  --env CLUSTER_PROFILES_FILE=/config/cluster-profiles.json \
  --mount type=bind,source="$PWD/backend/cluster-profiles.json",target=/config/cluster-profiles.json,readonly \
  --mount type=bind,source="$PWD/ca.pem",target=/config/ca.pem,readonly \
  --mount type=volume,source=opensearch-cerebro-data,target=/data \
  opensearch-cerebro:local
```

The container runs as UID and GID 10001. The runtime user must be able to read mounted configuration and write `/data`, where connections are stored. A named volume retains connections across container replacement; protect it and back it up as appropriate. Profiles, credentials, private keys, `.env`, development dependencies and local data are excluded from the image build context. The image does not disable TLS certificate verification. Writes remain disabled unless explicitly enabled.

For a future Kubernetes test, use one replica and one worker, mount the profiles and CA through appropriate Kubernetes resources, supply credentials through Secrets, and provide writable persistent storage for `/data`. The existing local-only Host and Origin checks require access through `kubectl port-forward deployment/<name> 8000:8000` on local port 8000. HTTP probes must set `Host: localhost`; a TCP probe checks only that the port is listening. A persistent volume must permit UID or GID 10001 to write to the `/data` directory; mount the directory rather than a single connection file. The container listens on its network interface; restrict pod access with appropriate network controls. Do not expose it through an Ingress or public Service without additional authentication, HTTPS, host/origin configuration and security work. Sessions and login throttling are process-local, so replicas cannot safely share sessions; a restart invalidates sessions. This image is a packaging step, not a production Kubernetes deployment. Before distributing an image, review the licenses of the resolved dependencies and meet the applicable notice and corresponding-source requirements. The image includes the project, original Cerebro, React, React DOM and Scheduler license texts; other dependencies retain their own license terms.

## LDAP / Active Directory

Configure the backend process instead of the local account:

```sh
export AUTH_MODE=ldap
export LDAP_URL='ldaps://ldap.example.com:636'
export LDAP_USER_DN_TEMPLATE='uid={username},ou=users,dc=example,dc=com'
# Required exact, comma-separated login names.
export LDAP_ALLOWED_USERS='admin1,admin2'
export CONNECTION_ADMINS='admin1'
# If the server certificate is signed by a private CA:
export LDAP_CA_BUNDLE='/absolute/path/to/ldap-ca.pem'
```

`{username}` occurs exactly once and is escaped as an LDAP DN value. Only exact usernames listed in `LDAP_ALLOWED_USERS` may attempt a bind; the backend refuses to start if the list is empty or missing. The application directly binds as that user; the directory must accept the resulting DN. For a directory that accepts a UPN as its simple-bind identity, a template such as `{username}@example.com` may be appropriate, subject to testing against that directory. LDAPS certificate verification is mandatory. Plain LDAP, StartTLS, service-account search, LDAP groups, and nested groups are not implemented. Empty passwords are rejected. Validate the bind format and CA against a test directory before rollout.

## Security and operational limits

This is a local administrative tool, not a hardened network service. In the local development setup, both servers must stay bound to loopback on a trusted machine. The container listens on its network interface and requires loopback-only port publishing plus network restrictions as described above. Host and origin checks are configured for localhost only. Profile access is granted per username, but all users authorized for one profile share its OpenSearch service account and its privileges. When writes are enabled those users can issue writes with that account. LDAP group authorization, per-user operation roles and audit logs are not implemented. Restrict LDAP_ALLOWED_USERS and OpenSearch privileges accordingly. Only a trusted server administrator should modify the profiles file, environment or application code. Do not use this implementation as an Internet-facing or hardened multi-tenant service.

The login limit allows five attempts across the whole process per five-minute window, including successful attempts. Additional attempts return HTTP 429 until an attempt expires. A user can therefore temporarily prevent others from logging in. The limit is process-local and is reset by restarting the backend; it is not a substitute for directory lockout policies or network protection. Run one worker and do not trust proxy-provided client addresses as a security boundary.

Sessions are process-local: use one backend worker. LDAP account removal does not immediately invalidate an existing session, which can last up to eight hours; restart to revoke sessions. Environment variables keep secrets out of the browser and connection file but are not an encrypted vault; a compromised backend process or privileged host administrator can read them. Protect the host and use your deployment's secret manager to supply them. TLS certificates are verified for OpenSearch and LDAPS. The interface transmits login credentials over localhost HTTP in the development setup; network deployment would require a properly secured HTTPS architecture and further security work. Do not place secrets in URLs, REST history, JSON examples or configuration files. Writes can delete data; start with a non-production cluster and least-privilege account.

## Verification

```sh
.venv/bin/pip install pytest
cd backend && ../.venv/bin/python -m pytest -q
cd ../frontend && npm run build && npm test
```

Tests mock the OpenSearch transport and LDAP bind. They do not establish a real LDAPS connection or verify OpenSearch versions, permissions, snapshot storage or production deployment.

## License

OpenSearch Cerebro is licensed under the **GNU General Public License, version 3.0 only (GPL-3.0-only)**. See [LICENSE](LICENSE) for the full license text. The original Cerebro project remains available under its MIT License; see [LICENSE.cerebro](LICENSE.cerebro). Third-party dependencies retain their respective licenses.

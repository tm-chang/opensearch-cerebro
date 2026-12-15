import importlib

from fastapi.testclient import TestClient


def test_static_frontend_and_api_are_available(tmp_path, monkeypatch):
    (tmp_path / "index.html").write_text("<h1>Frontend</h1>")
    monkeypatch.setenv("STATIC_DIR", str(tmp_path))
    monkeypatch.setenv("AUTH_MODE", "local")
    monkeypatch.setenv("APP_USERNAME", "operator")
    monkeypatch.setenv("APP_PASSWORD_HASH", "not-used")
    monkeypatch.setenv("CLUSTERS_FILE", str(tmp_path / "clusters.json"))
    monkeypatch.delenv("CLUSTER_PROFILES_FILE", raising=False)
    wrapper = importlib.import_module("app.container_app")
    with TestClient(wrapper.app) as client:
        frontend = client.get("/")
        assert frontend.status_code == 200
        assert "Frontend" in frontend.text
        assert client.get("/api/session").status_code == 401
        assert client.get("/api/does-not-exist").status_code == 404
        assert client.post("/api/login", headers={"origin": "https://untrusted.example", "x-cerebro-request": "1"}, json={"username": "operator", "password": "x"}).status_code == 403
        assert client.get("/api/session", headers={"host": "untrusted.example"}).status_code == 400

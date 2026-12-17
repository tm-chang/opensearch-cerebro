import hashlib
import json
import ssl
import httpx
import pytest
from fastapi.testclient import TestClient
from app import main

HEADERS = {"X-Cerebro-Request": "1", "X-Cerebro-Profile": "one"}

@pytest.fixture
def client(tmp_path, monkeypatch):
    salt = b"0123456789abcdef"
    digest = hashlib.pbkdf2_hmac("sha256", b"test password", salt, 600000).hex()
    monkeypatch.setenv("APP_USERNAME", "operator")
    monkeypatch.setenv("APP_PASSWORD_HASH", f"pbkdf2_sha256$600000${salt.hex()}${digest}")
    monkeypatch.setenv("AUTH_MODE", "local")
    monkeypatch.setenv("CLUSTERS_FILE", str(tmp_path / "clusters.json"))
    monkeypatch.setenv('OS_USER', 'service')
    monkeypatch.setenv('OS_PASSWORD', 'secret')
    profiles_path = tmp_path / 'profiles.json'
    profiles_path.write_text(json.dumps([
        {'id': 'one', 'url': 'http://example:9200'},
        {'id': 'two', 'url': 'http://example2:9200'},
        {'id': 'a', 'url': 'https://cluster-a:9200', 'username_env':'OS_USER', 'password_env':'OS_PASSWORD'},
        {'id': 'b', 'url': 'http://cluster-b:9200'},
    ]))
    monkeypatch.setenv('CLUSTER_PROFILES_FILE', str(profiles_path))
    monkeypatch.delenv("ALLOW_WRITES", raising=False)
    monkeypatch.delenv("ALLOW_TEMPLATE_WRITES", raising=False)
    monkeypatch.delenv("ALLOW_SHARD_RELOCATION", raising=False)
    with TestClient(main.app, headers=HEADERS) as client:
        yield client


def login(client):
    return client.post('/api/login', json={'username':'operator','password':'test password'})


def add_cluster(client, id='one'):
    return client.put('/api/clusters/'+id, json={'id':id, 'name':id, 'profile':id})


def test_profile_and_connection_authorization(client, monkeypatch):
    assert login(client).json()['connection_admin'] is True
    assert add_cluster(client, 'one').status_code == 200
    assert add_cluster(client, 'two').status_code == 200
    main.profiles['one'].allowed_users = ['alice', 'admin']
    main.profiles['two'].allowed_users = ['bob']
    monkeypatch.setenv('AUTH_MODE', 'ldap')
    monkeypatch.setenv('LDAP_ALLOWED_USERS', 'alice,bob,admin')
    monkeypatch.setenv('CONNECTION_ADMINS', 'admin')
    monkeypatch.setattr(main, 'ldap_authenticate', lambda u,p: True)
    assert client.post('/api/login', json={'username':'alice','password':'x'}).json()['connection_admin'] is False
    assert client.get('/api/session').json()['connection_admin'] is False
    assert [p['id'] for p in client.get('/api/profiles').json()] == ['one']
    assert [p['id'] for p in client.get('/api/clusters').json()] == ['one']
    assert client.get('/api/clusters/two/overview').status_code == 404
    assert client.post('/api/clusters/two/operations', json={'action':'templates_list'}).status_code == 404
    for route, body in [('console', {'method':'GET','path':'/'}), ('diagnostics', {'action':'health'}), ('plugin-operations', {'action':'ism_list'}), ('template-operations', {'action':'component_list'}), ('shard-relocation/preview', {'index':'logs','shard':0,'primary':True,'from_node':'one','to_node':'two'}), ('shard-relocation/apply', {'preview_token':'x'*32})]:
        assert client.post('/api/clusters/two/'+route, json=body).status_code == 404
    assert client.put('/api/clusters/one', json={'id':'one','name':'x','profile':'one'}).status_code == 403
    assert client.delete('/api/clusters/one').status_code == 403
    assert client.post('/api/login', json={'username':'admin','password':'x'}).json()['connection_admin'] is True
    assert client.put('/api/clusters/two', json={'id':'two','name':'x','profile':'one'}).status_code == 404
    assert client.delete('/api/clusters/two').status_code == 404
    assert client.put('/api/clusters/new', json={'id':'new','name':'x','profile':'two'}).status_code == 404
    assert client.put('/api/clusters/new', json={'id':'new','name':'x','profile':'one'}).status_code == 200
    assert 'a' not in [p['id'] for p in client.get('/api/profiles').json()]  # no LDAP ACL means deny


def test_credentialed_http_requires_explicit_opt_in(monkeypatch):
    monkeypatch.setenv('OS_USER', 'user')
    monkeypatch.setenv('OS_PASSWORD', 'password')
    monkeypatch.delenv('ALLOW_INSECURE_CLUSTER_HTTP', raising=False)
    profile = main.ClusterProfile(id='x', url='http://example:9200', username_env='OS_USER', password_env='OS_PASSWORD')
    with pytest.raises(ValueError, match='require HTTPS'):
        main.validate_profile(profile)
    monkeypatch.setenv('ALLOW_INSECURE_CLUSTER_HTTP', 'true')
    assert main.validate_profile(profile) == profile


def test_upstream_rechecks_access_after_connection_change(client, monkeypatch):
    import asyncio
    from fastapi import HTTPException
    login(client)
    add_cluster(client, 'one')
    main.profiles['one'].allowed_users = ['alice']
    monkeypatch.setenv('AUTH_MODE', 'ldap')
    with pytest.raises(HTTPException) as error:
        asyncio.run(main.upstream('one', 'one', 'bob', 'GET', '/'))
    assert error.value.status_code == 404


def test_login_sessions_and_csrf(client):
    assert client.get('/api/clusters').status_code == 401
    assert client.post('/api/login', json={'username':'operator','password':'wrong'}).status_code == 401
    assert login(client).status_code == 200
    assert 'HttpOnly' in client.cookies.jar._cookies['testserver.local']['/']['cerebro_session']._rest
    assert client.get('/api/session').json()['username'] == 'operator'
    assert client.post('/api/logout', headers={'Origin':'https://evil.example'}).status_code == 403
    assert client.post('/api/logout', headers={'X-Cerebro-Request':''}).status_code == 403
    assert client.post('/api/logout').status_code == 200
    assert client.get('/api/session').status_code == 401


def test_cluster_management_and_validation(client, tmp_path):
    login(client)
    assert add_cluster(client).status_code == 200
    assert add_cluster(client, 'two').status_code == 200
    assert [c['id'] for c in client.get('/api/clusters').json()] == ['one','two']
    assert client.put('/api/clusters/bad', json={'id':'bad','name':'Bad','profile':'unknown'}).status_code == 404
    assert client.put('/api/clusters/bad', json={'id':'bad','name':'Bad','profile':'one','url':'http://attacker'}).status_code == 422
    assert (tmp_path / 'clusters.json').stat().st_mode & 0o777 == 0o600
    assert client.delete('/api/clusters/one').status_code == 200
    assert client.delete('/api/clusters/one').status_code == 404


def test_operations_and_overview(client, monkeypatch):
    login(client); add_cluster(client)
    calls=[]
    async def fake(cluster, profile, username, method, path, **kwargs):
        calls.append((cluster,method,path,kwargs))
        return {'status':200,'data':{'path':path}}
    monkeypatch.setattr(main, 'upstream', fake)
    overview = client.get('/api/clusters/one/overview').json()
    assert overview['health']['data']['path'] == '/_cluster/health'
    assert overview['node_stats']['data']['path'] == '/_nodes/stats/os,process,jvm,fs'
    def op(action, **args):
        return client.post('/api/clusters/one/operations', json={'action':action, **args})
    assert op('templates_list').json()['data']['path'] == '/_index_template'
    assert op('analyze', name='logs', body={'text':'hello'}).status_code == 200
    assert op('index_delete', name='logs').status_code == 403
    assert op('snapshot_restore', name='../x', secondary='s').status_code == 400
    assert op('unknown').status_code == 400
    monkeypatch.setenv('ALLOW_WRITES','true')
    assert op('snapshot_restore', name='repo', secondary='snap', body={'include_global_state':False}).status_code == 200
    assert calls[-1][1:3] == ('POST','/_snapshot/repo/snap/_restore')
    assert client.post('/api/clusters/one/console', json={'method':'GET','path':'//evil/'}).status_code == 400
    assert client.post('/api/clusters/one/console', json={'method':'DELETE','path':'/index'}).status_code == 200


@pytest.mark.parametrize('failed_path, failed_key', [('/_nodes/stats', 'node_stats'), ('/_cat/nodes', 'nodes'), ('/_cat/indices', 'indices'), ('/_cat/shards', 'shards'), ('/_cluster/health', 'health')])
def test_overview_retains_other_data_when_one_endpoint_fails(client, monkeypatch, failed_path, failed_key):
    login(client); add_cluster(client)
    async def fake(cluster, profile, username, method, path, **kwargs):
        from fastapi import HTTPException
        if path.startswith(failed_path):
            raise HTTPException(502, 'Unavailable')
        return {'status':200,'data':{'path':path}}
    monkeypatch.setattr(main, 'upstream', fake)
    response = client.get('/api/clusters/one/overview')
    assert response.status_code == 200
    assert response.json()[failed_key]['status'] == 502
    assert response.json()['info']['data']['path'] == '/'


def test_ldap_bind_escapes_dn_and_verifies_tls(monkeypatch):
    import ldap3
    calls = {}
    class FakeConnection:
        def __init__(self, server, **kwargs): calls['connection'] = kwargs
        def bind(self): return True
        def unbind(self): calls['unbound'] = True
    def server(host, **kwargs): calls['server'] = (host, kwargs); return object()
    def tls(**kwargs): calls['tls'] = kwargs; return object()
    monkeypatch.setattr(ldap3, 'Connection', FakeConnection)
    monkeypatch.setattr(ldap3, 'Server', server)
    monkeypatch.setattr(ldap3, 'Tls', tls)
    monkeypatch.setenv('LDAP_URL','ldaps://ldap.example:636')
    monkeypatch.setenv('LDAP_USER_DN_TEMPLATE','uid={username},ou=users,dc=example,dc=com')
    assert main.ldap_authenticate('a,b','secret')
    assert calls['connection']['user'].startswith(r'uid=a\,b,')
    assert calls['tls']['validate'] == ssl.CERT_REQUIRED
    assert calls['unbound']
    monkeypatch.setenv('LDAP_URL','ldap://ldap.example')
    with pytest.raises(ValueError): main.ldap_authenticate('a','secret')


def test_ldap_login_modes(client, monkeypatch):
    monkeypatch.setenv('AUTH_MODE','ldap')
    monkeypatch.setenv('LDAP_ALLOWED_USERS','ldapuser')
    monkeypatch.setattr(main, 'ldap_authenticate', lambda u,p: u == 'ldapuser' and p == 'correct')
    assert client.post('/api/login', json={'username':'ldapuser','password':'wrong'}).status_code == 401
    assert client.post('/api/login', json={'username':'ldapuser','password':'correct'}).status_code == 200


def test_upstream_uses_selected_connection_and_preserves_errors(client, monkeypatch):
    login(client)
    monkeypatch.setenv('OS_USER', 'service')
    monkeypatch.setenv('OS_PASSWORD', 'secret')
    add_cluster(client, 'a')
    add_cluster(client, 'b')
    calls = []
    def handler(request):
        calls.append(request)
        return httpx.Response(403, json={'error':'forbidden'})
    real_client = httpx.AsyncClient
    def mock_client(**kwargs):
        return real_client(transport=httpx.MockTransport(handler), **kwargs)
    monkeypatch.setattr(main.httpx, 'AsyncClient', mock_client)
    response = client.post('/api/clusters/a/console', headers={'X-Cerebro-Profile':'a'}, json={'method':'GET','path':'/_cluster/health'})
    assert response.json() == {'status':403,'data':{'error':'forbidden'}}
    assert calls[-1].url.host == 'cluster-a'
    assert calls[-1].headers['authorization'].startswith('Basic ')
    client.post('/api/clusters/b/console', headers={'X-Cerebro-Profile':'b'}, json={'method':'GET','path':'/'})
    assert calls[-1].url.host == 'cluster-b'
    assert 'authorization' not in calls[-1].headers
    assert client.post('/api/clusters/a/console', json={'method':'DELETE','path':'/index'}).status_code == 403


def test_readonly_console_blocks_state_changing_get(client, monkeypatch):
    login(client); add_cluster(client)
    called = []
    async def fake(cluster, profile, username, method, path, **kwargs):
        called.append(path)
        return {'status': 200, 'data': {}}
    monkeypatch.setattr(main, 'upstream', fake)
    url = '/api/clusters/one/console'
    assert client.post(url, json={'method':'GET','path':'/_refresh'}).status_code == 403
    assert client.post(url, json={'method':'GET','path':'/_cluster/health'}).status_code == 200
    assert called == ['/_cluster/health']


def test_login_rate_limited(client):
    from uvicorn.middleware.proxy_headers import ProxyHeadersMiddleware
    proxy_app = ProxyHeadersMiddleware(main.app, trusted_hosts='*')
    with TestClient(proxy_app, headers=HEADERS) as proxy_client:
        for i in range(5):
            assert proxy_client.post('/api/login', headers={'X-Forwarded-For': f'192.0.2.{i+1}'}, json={'username':'operator','password':'wrong'}).status_code == 401
        assert proxy_client.post('/api/login', headers={'X-Forwarded-For': '192.0.2.99'}, json={'username':'operator','password':'test password'}).status_code == 429


def test_ldap_requires_explicit_user_allowlist(client, monkeypatch):
    monkeypatch.setenv('AUTH_MODE', 'ldap')
    monkeypatch.setenv('LDAP_ALLOWED_USERS', 'allowed')
    monkeypatch.setattr(main, 'ldap_authenticate', lambda u,p: True)
    assert client.post('/api/login', json={'username':'unlisted','password':'test'}).status_code == 401
    assert client.post('/api/login', json={'username':'allowed','password':'test'}).status_code == 200


def test_unapproved_connection_cannot_reference_credentials(client, monkeypatch):
    login(client)
    monkeypatch.setenv('APP_PRIVATE_SECRET', 'sensitive')
    result = client.put('/api/clusters/bad', json={'id':'bad','name':'Bad','url':'http://attacker:9000','username_env':'APP_USERNAME','password_env':'APP_PRIVATE_SECRET'})
    assert result.status_code in (400, 422)


def test_stale_profile_cannot_send_to_reconfigured_cluster(client, monkeypatch):
    login(client)
    add_cluster(client)
    assert client.put('/api/clusters/one', json={'id':'one','name':'one','profile':'two'}).status_code == 200
    def fail_if_contacted(**kwargs):
        raise AssertionError('stale connection must never contact a cluster')
    monkeypatch.setattr(main.httpx, 'AsyncClient', fail_if_contacted)
    url = '/api/clusters/one'
    assert client.get(url + '/overview').status_code == 409
    assert client.post(url + '/console', json={'method':'GET','path':'/_cluster/health'}).status_code == 409
    assert client.post(url + '/operations', json={'action':'aliases_list'}).status_code == 409


def test_diagnostics_are_read_only_and_preserve_upstream_errors(client, monkeypatch):
    login(client)
    add_cluster(client)
    requests = []
    def handler(request):
        requests.append(request)
        if request.url.path == '/_cluster/pending_tasks':
            return httpx.Response(403, json={'error':'permission denied'})
        return httpx.Response(200, json={'ok':True})
    real_client = httpx.AsyncClient
    monkeypatch.setattr(main.httpx, 'AsyncClient', lambda **kwargs: real_client(transport=httpx.MockTransport(handler), **kwargs))
    endpoint = '/api/clusters/one/diagnostics'
    expected = {'health':'/_cluster/health', 'stats':'/_cluster/stats', 'pending_tasks':'/_cluster/pending_tasks', 'tasks':'/_tasks', 'allocation':'/_cat/allocation', 'node_stats':'/_nodes/stats'}
    for action, path in expected.items():
        response = client.post(endpoint, json={'action':action})
        assert response.status_code == 200
        assert requests[-1].method == 'GET' and requests[-1].url.path == path
        if action == 'pending_tasks':
            assert response.json() == {'status':403, 'data':{'error':'permission denied'}}
    assert client.post(endpoint, json={'action':'allocation_explain'}).status_code == 200
    assert requests[-1].method == 'GET' and requests[-1].url.path == '/_cluster/allocation/explain'
    response = client.post(endpoint, json={'action':'allocation_explain','body':{'index':'logs','shard':0,'primary':False}})
    assert response.status_code == 200
    assert requests[-1].method == 'POST' and json.loads(requests[-1].content) == {'index':'logs','shard':0,'primary':False}
    assert client.post(endpoint, json={'action':'task_get','body':{'task_id':'nodeA:123'}}).status_code == 200
    assert requests[-1].method == 'GET' and requests[-1].url.path == '/_tasks/nodeA:123'
    count = len(requests)
    assert client.post(endpoint, json={'action':'task_get','body':{'task_id':'_cancel'}}).status_code == 400
    assert client.post(endpoint, json={'action':'allocation_explain','body':{'index':'logs','shard':0}}).status_code == 422
    assert client.post(endpoint, json={'action':'allocation_explain','body':{'index':'logs','shard':-1,'primary':True}}).status_code == 422
    assert client.post(endpoint, json={'action':'allocation_explain','body':{'index':'logs','shard':0,'primary':False,'extra':'x'}}).status_code == 422
    assert client.post(endpoint, json={'action':'health','body':{'unexpected':True}}).status_code == 400
    assert client.post(endpoint, json={'action':'reroute'}).status_code == 422
    assert client.post(endpoint, headers={'X-Cerebro-Profile':'two'}, json={'action':'health'}).status_code == 409
    assert len(requests) == count
    client.post('/api/logout')
    assert client.post(endpoint, json={'action':'health'}).status_code == 401


def test_maintenance_and_task_cancel_guards(client, monkeypatch):
    login(client)
    add_cluster(client)
    requests = []
    def handler(request):
        requests.append(request)
        return httpx.Response(200, json={'task':'nodeA:123'})
    real_client = httpx.AsyncClient
    monkeypatch.setattr(main.httpx, 'AsyncClient', lambda **kwargs: real_client(transport=httpx.MockTransport(handler), **kwargs))
    endpoint = '/api/clusters/one/operations'
    payloads = [
        {'action':'index_force_merge','name':'logs'},
        {'action':'index_clear_cache','name':'logs'},
        {'action':'index_reindex','name':'logs','secondary':'logs-copy'},
        {'action':'task_cancel','name':'nodeA:123'},
    ]
    for payload in payloads:
        assert client.post(endpoint, json=payload).status_code == 403
    assert requests == []
    monkeypatch.setenv('ALLOW_WRITES','true')
    for payload in payloads:
        response = client.post(endpoint, json=payload)
        assert response.status_code == 200 and response.json()['status'] == 200
    assert [(r.method,r.url.path) for r in requests] == [
        ('POST','/logs/_forcemerge'),('POST','/logs/_cache/clear'),('POST','/_reindex'),('POST','/_tasks/nodeA:123/_cancel')]
    assert requests[0].url.params['wait_for_completion']=='false'
    assert all(requests[i].content == b'' for i in (0, 1, 3))
    assert requests[2].url.params['wait_for_completion']=='false'
    assert json.loads(requests[2].content) == {'source':{'index':'logs'},'dest':{'index':'logs-copy','op_type':'create'}}
    for payload in [
        {'action':'index_force_merge','name':'_all'}, {'action':'index_clear_cache','name':'*'},
        {'action':'index_reindex','name':'logs','secondary':'logs'}, {'action':'index_reindex','name':'_all','secondary':'copy'},
        {'action':'task_cancel','name':'_cancel'}, {'action':'task_cancel','name':'nodeA:1/_cancel'},
    ]:
        assert client.post(endpoint, json=payload).status_code == 400
    assert client.post(endpoint, headers={'X-Cerebro-Profile':'two'}, json=payloads[0]).status_code == 409
    assert len(requests)==4


def test_template_management_and_simulation_scope(client, monkeypatch):
    login(client)
    add_cluster(client)
    requests = []
    def handler(request):
        requests.append(request)
        return httpx.Response(200, json={'acknowledged':True})
    real_client = httpx.AsyncClient
    monkeypatch.setattr(main.httpx, 'AsyncClient', lambda **kwargs: real_client(transport=httpx.MockTransport(handler), **kwargs))
    endpoint = '/api/clusters/one/template-operations'
    def call(action, name='', body=None, headers=None):
        return client.post(endpoint, json={'action':action,'name':name,'body':body or {}}, headers=headers or {})
    for action in ('component_save','component_delete','legacy_save','legacy_delete'):
        assert call(action, 'logs').status_code == 403
    assert len(requests)==0
    cases = [('component_list','', 'GET','/_component_template'),('component_get','logs','GET','/_component_template/logs'),('legacy_list','','GET','/_template'),('legacy_get','logs','GET','/_template/logs'),('simulate_template','logs','POST','/_index_template/_simulate/logs'),('simulate_index','logs-1','POST','/_index_template/_simulate_index/logs-1')]
    for action,name,method,path in cases:
        assert call(action,name).json()['status']==200
        assert requests[-1].method==method and requests[-1].url.path==path and requests[-1].content==b''
    candidate={'index_patterns':['logs-*'],'template':{'settings':{'number_of_shards':1}}}
    assert call('simulate_candidate',body=candidate).status_code==200
    assert json.loads(requests[-1].content)==candidate and requests[-1].url.path=='/_index_template/_simulate'
    assert call('component_delete','*').status_code==400
    assert call('legacy_delete','_all').status_code==400
    assert call('simulate_index','../other').status_code==400
    assert call('simulate_template','logs',{'unexpected':True}).status_code==400
    assert call('component_get','logs',headers={'X-Cerebro-Profile':'two'}).status_code==409
    monkeypatch.setenv('ALLOW_TEMPLATE_WRITES','true')
    for action,method,path in [('component_save','PUT','/_component_template/logs'),('component_delete','DELETE','/_component_template/logs'),('legacy_save','PUT','/_template/logs'),('legacy_delete','DELETE','/_template/logs')]:
        assert call(action,'logs',{'template':{}} if action.endswith('save') else {}).status_code==200
        assert requests[-1].method==method and requests[-1].url.path==path
    assert client.post('/api/clusters/one/operations',json={'action':'index_delete','name':'logs'}).status_code==403
    assert client.post('/api/clusters/one/console',json={'method':'PUT','path':'/_component_template/logs'}).status_code==403
    client.post('/api/logout')
    assert call('component_list').status_code==401


def test_shard_relocation_preview_and_apply(client, monkeypatch):
    login(client); add_cluster(client)
    calls = []
    decision = {'value':'YES'}
    def handler(request):
        calls.append(request)
        return httpx.Response(200, json={'acknowledged':True,'explanations':[{'command':'move','decisions':[{'decision':decision['value']}]}]})
    real_client = httpx.AsyncClient
    monkeypatch.setattr(main.httpx, 'AsyncClient', lambda **kwargs: real_client(transport=httpx.MockTransport(handler), **kwargs))
    base='/api/clusters/one/shard-relocation'
    move={'index':'logs','shard':0,'from_node':'nodeA','to_node':'nodeB'}
    r=client.post(base+'/preview',json=move)
    assert r.status_code==200 and r.json()['preview_token']
    token=r.json()['preview_token']
    assert calls[-1].url.params['dry_run']=='true' and calls[-1].url.params['explain']=='true'
    assert json.loads(calls[-1].content)=={'commands':[{'move':move}]}
    assert client.post(base+'/apply',json={'preview_token':token}).status_code==403
    monkeypatch.setenv('ALLOW_SHARD_RELOCATION','true')
    assert client.post(base+'/apply',json={'preview_token':token}).status_code==200
    assert calls[-1].url.params['dry_run']=='false'
    assert json.loads(calls[-1].content)=={'commands':[{'move':move}]}
    assert client.post(base+'/apply',json={'preview_token':token}).status_code==409
    for value in ('NO','THROTTLE'):
        decision['value']=value
        r=client.post(base+'/preview',json=move)
        assert r.status_code==200 and r.json()['preview_token'] is None
    decision['value']='YES'
    token=client.post(base+'/preview',json=move).json()['preview_token']
    assert client.post(base+'/apply',headers={'X-Cerebro-Profile':'two'},json={'preview_token':token}).status_code==409
    assert client.post(base+'/preview',json={**move,'to_node':'nodeA'}).status_code==400
    assert client.post(base+'/preview',json={**move,'shard':-1}).status_code==422
    assert client.post(base+'/preview',json={**move,'extra':'data'}).status_code==422
    assert client.post(base+'/preview',headers={'X-Cerebro-Profile':'two'},json=move).status_code==409
    client.post('/api/logout')
    assert client.post(base+'/preview',json=move).status_code==401


def test_shard_relocation_rejects_missing_decisions():
    assert not main.reroute_approved({'status':200,'data':{'acknowledged':True}})
    assert not main.reroute_approved({'status':200,'data':{'acknowledged':True,'explanations':[{'command':'move','decisions':[]}]}})
    assert not main.reroute_approved({'status':200,'data':{'acknowledged':True,'explanations':[{'command':'move','decisions':[{'decision':'NO'}]}]}})


def test_relocation_token_expires_and_is_bound_to_login(client, monkeypatch):
    import time
    from types import SimpleNamespace
    now = [time.monotonic()]
    monkeypatch.setattr(main, 'time', SimpleNamespace(monotonic=lambda: now[0]))
    login(client); add_cluster(client)
    async def preview_upstream(cluster_id, profile, username, method, path, **kwargs):
        return {'status':200,'data':{'acknowledged':True,'explanations':[{'command':'move','decisions':[{'decision':'YES'}]}]}}
    monkeypatch.setattr(main, 'upstream', preview_upstream)
    monkeypatch.setenv('ALLOW_SHARD_RELOCATION','true')
    base='/api/clusters/one/shard-relocation'
    move={'index':'logs','shard':0,'from_node':'nodeA','to_node':'nodeB'}
    token=client.post(base+'/preview',json=move).json()['preview_token']
    now[0]+=301
    assert client.post(base+'/apply',json={'preview_token':token}).status_code==409
    token=client.post(base+'/preview',json=move).json()['preview_token']
    client.post('/api/logout')
    assert login(client).status_code==200
    assert client.post(base+'/apply',json={'preview_token':token}).status_code==409


def test_relocation_token_can_only_be_used_once_concurrently(client, monkeypatch):
    from concurrent.futures import ThreadPoolExecutor
    login(client); add_cluster(client)
    calls=[]
    async def upstream(cluster_id, profile, username, method, path, **kwargs):
        calls.append(path)
        return {'status':200,'data':{'acknowledged':True,'explanations':[{'command':'move','decisions':[{'decision':'YES'}]}]}}
    monkeypatch.setattr(main, 'upstream', upstream)
    monkeypatch.setenv('ALLOW_SHARD_RELOCATION','true')
    base='/api/clusters/one/shard-relocation'
    move={'index':'logs','shard':0,'from_node':'nodeA','to_node':'nodeB'}
    token=client.post(base+'/preview',json=move).json()['preview_token']
    def apply(): return client.post(base+'/apply',json={'preview_token':token}).status_code
    with ThreadPoolExecutor(max_workers=2) as pool:
        statuses=list(pool.map(lambda _: apply(), range(2)))
    assert sorted(statuses)==[200,409]
    assert sum('dry_run=false' in path for path in calls)==1


def test_overview_explains_upstream_timeout_without_exposing_secrets(client, monkeypatch):
    login(client); add_cluster(client)
    real_client = httpx.AsyncClient
    def fail(request):
        raise httpx.ConnectTimeout('private transport details', request=request)
    monkeypatch.setattr(main.httpx, 'AsyncClient', lambda **kwargs: real_client(transport=httpx.MockTransport(fail), **kwargs))
    result = client.get('/api/clusters/one/overview')
    assert result.status_code == 200
    for section in ('health','nodes','node_stats','indices','shards'):
        assert result.json()[section]['status'] == 502
        assert 'timed out' in result.json()[section]['data']['error']
        assert 'private transport details' not in result.json()[section]['data']['error']


@pytest.mark.parametrize(('action', 'path'), [
    ('alert_list', '/_plugins/_alerting/monitors/_search'),
    ('ml_models', '/_plugins/_ml/models/_search'),
    ('ml_tasks', '/_plugins/_ml/tasks/_search'),
])
def test_plugin_search_lists_send_default_query(client, monkeypatch, action, path):
    login(client)
    add_cluster(client)
    requests = []

    def handler(request):
        requests.append(request)
        if not request.content:
            return httpx.Response(400, json={'error': 'request body required'})
        return httpx.Response(200, json={'hits': {'hits': []}})

    real_client = httpx.AsyncClient
    monkeypatch.setattr(main.httpx, 'AsyncClient', lambda **kwargs: real_client(transport=httpx.MockTransport(handler), **kwargs))
    endpoint = '/api/clusters/one/plugin-operations'
    response = client.post(endpoint, json={'action': action})
    assert response.status_code == 200
    assert response.json()['status'] == 200
    assert (requests[-1].method, requests[-1].url.path) == ('GET', path)
    assert json.loads(requests[-1].content) == {'query': {'match_all': {}}}
    count = len(requests)
    response = client.post(endpoint, json={'action': action, 'body': {'query': {'match_none': {}}}})
    assert response.status_code == 400
    assert len(requests) == count


def test_plugin_management_allowlist_and_write_guards(client, monkeypatch):
    login(client); add_cluster(client)
    seen=[]
    def handler(request):
        seen.append(request)
        return httpx.Response(404 if request.url.path == '/_wlm/workload_group' and request.method == 'GET' else 200, json={'result':'test'})
    real_client=httpx.AsyncClient
    monkeypatch.setattr(main.httpx,'AsyncClient',lambda **kwargs: real_client(transport=httpx.MockTransport(handler),**kwargs))
    endpoint='/api/clusters/one/plugin-operations'
    def call(action,name='',body=None,**kwargs):
        return client.post(endpoint,json={'action':action,'name':name,'body':body or {},**kwargs})
    reads=[('ism_list','','/_plugins/_ism/policies'),('stream_list','','/_data_stream'),('pipeline_list','','/_ingest/pipeline'),('alert_list','','/_plugins/_alerting/monitors/_search'),('ml_models','','/_plugins/_ml/models/_search'),('ml_tasks','','/_plugins/_ml/tasks/_search'),('ccr_stats','','/_plugins/_replication/follower_stats'),('workload_list','','/_wlm/workload_group')]
    for action,name,path in reads:
        r=call(action,name)
        assert r.status_code==200 and seen[-1].method=='GET' and seen[-1].url.path==path
    assert r.json()['status']==404
    for action,name,path in [('ism_explain','logs','/_plugins/_ism/explain/logs'),('stream_stats','logs','/_data_stream/logs/_stats'),('alert_alerts','','/_plugins/_alerting/monitors/alerts'),('workload_stats','','/_wlm/stats')]:
        assert call(action,name).status_code==200
        assert (seen[-1].method,seen[-1].url.path)==('GET',path)
    writes=[('ism_save','policy'),('ism_delete','policy'),('stream_create','logs'),('stream_delete','logs'),('pipeline_save','pipe'),('pipeline_delete','pipe'),('alert_create',''),('alert_delete','monitor'),('ml_deploy','model'),('ml_undeploy','model'),('ccr_start','follower'),('ccr_pause','follower'),('ccr_resume','follower'),('ccr_stop','follower'),('workload_create',''),('workload_update','group'),('workload_delete','group')]
    writes.extend([('ism_add','logs'),('ism_remove','logs')])
    count=len(seen)
    for action,name in writes: assert call(action,name).status_code==403
    assert len(seen)==count
    monkeypatch.setenv('ALLOW_TEMPLATE_WRITES','true')
    assert call('stream_delete','logs').status_code==403
    monkeypatch.setenv('ALLOW_WRITES','true')
    assert call('ism_add','logs',{'policy_id':'policy'}).status_code==200
    assert (seen[-1].method,seen[-1].url.path)==('POST','/_plugins/_ism/add/logs')
    assert call('ism_remove','logs').status_code==200
    assert (seen[-1].method,seen[-1].url.path)==('POST','/_plugins/_ism/remove/logs')
    expected=[('stream_create','logs','PUT','/_data_stream/logs'),('stream_delete','logs','DELETE','/_data_stream/logs'),('pipeline_save','pipe','PUT','/_ingest/pipeline/pipe'),('alert_create','','POST','/_plugins/_alerting/monitors'),('ml_deploy','model','POST','/_plugins/_ml/models/model/_deploy'),('ml_undeploy','model','POST','/_plugins/_ml/models/model/_undeploy'),('ccr_start','follower','PUT','/_plugins/_replication/follower/_start'),('ccr_pause','follower','POST','/_plugins/_replication/follower/_pause'),('ccr_resume','follower','POST','/_plugins/_replication/follower/_resume'),('ccr_stop','follower','POST','/_plugins/_replication/follower/_stop'),('workload_create','','PUT','/_wlm/workload_group'),('workload_update','group','PUT','/_wlm/workload_group/group')]
    for action,name,method,path in expected:
        body={'example':True} if action in ('pipeline_save','alert_create','ccr_start','workload_create','workload_update') else {}
        assert call(action,name,body).status_code==200
        assert (seen[-1].method,seen[-1].url.path)==(method,path)
    assert call('ism_save','policy',{'policy':{}},seq_no=7,primary_term=1).status_code==200
    assert seen[-1].url.params['if_seq_no']=='7' and seen[-1].url.params['if_primary_term']=='1'
    assert call('alert_update','monitor',{'name':'example'}).status_code==400
    assert call('alert_update','monitor',{'name':'example'},seq_no=7,primary_term=1).status_code==200
    assert seen[-1].url.params['if_seq_no']=='7'
    before=len(seen)
    for action,name in [('stream_delete','*'),('stream_delete','_all'),('pipeline_get','../test'),('ccr_stop','a/b'),('ccr_force_resume','name')]: assert call(action,name).status_code==400
    assert call('ism_save','policy',{'policy':{}},seq_no=2).status_code==400
    assert call('ccr_resume','follower',{'force_resume':True}).status_code==400
    assert client.post(endpoint,headers={'X-Cerebro-Profile':'two'},json={'action':'ism_list'}).status_code==409
    assert len(seen)==before
    client.post('/api/logout')
    assert call('stream_list').status_code==401


def test_cluster_settings_describe_only_accepts_safe_exact_names(client, monkeypatch):
    login(client)
    add_cluster(client)
    calls = []
    async def upstream(cluster_id, profile, username, method, path, **kwargs):
        calls.append((method, path))
        return {'status': 200, 'data': {'settings': {}}}
    monkeypatch.setattr(main, 'upstream', upstream)
    endpoint = '/api/clusters/one/operations'
    response = client.post(endpoint, json={'action': 'cluster_settings_describe', 'body': {'names': ['cluster.name', 'cluster.blocks.read_only']}})
    assert response.status_code == 200
    assert calls == [('GET', '/_cluster/settings/_describe?settings=cluster.name,cluster.blocks.read_only')]
    for names in [[], ['cluster.*'], ['cluster.name&other=x'], ['x'] * 41]:
        assert client.post(endpoint, json={'action': 'cluster_settings_describe', 'body': {'names': names}}).status_code == 400
    assert len(calls) == 1


@pytest.mark.parametrize('url', ['https://example:bad', 'https://example:65536', 'https://example:0'])
def test_profile_rejects_invalid_cluster_ports(url):
    with pytest.raises(ValueError, match='port must be between 1 and 65535'):
        main.validate_profile(main.ClusterProfile(id='example', url=url))


def test_index_quota_enforcement_and_failures(client, monkeypatch, tmp_path):
    import asyncio
    monkeypatch.setenv('INDEX_QUOTAS_FILE', str(tmp_path / 'quotas.json'))
    monkeypatch.setenv('ALLOW_WRITES', 'true')
    login(client); add_cluster(client)
    calls = []
    state = {'bytes': 44, 'failed': 0, 'total': 2, 'uuid': 'uuid-1', 'stats_uuid': 'uuid-1', 'alias': False, 'missing': False, 'ack': True}
    async def fake(cluster, profile, username, method, path, **kwargs):
        calls.append((method, path))
        if path.startswith('/_resolve/index/'):
            if path.endswith('/bad'):
                return {'status': 200, 'data': {'indices': [None]}}
            return {'status': 200, 'data': {'indices': [] if state['alias'] else [{'name':'logs'}], 'aliases': [{'name':'logs'}] if state['alias'] else [], 'data_streams': []}}
        if path.endswith('/_settings'):
            return {'status': 200, 'data': {'logs': {'settings': {'index': {'uuid': state['uuid'], 'number_of_shards': '2'}}}}}
        if '_stats/store' in path:
            shards = {'0': [{'routing': {'primary': True}}], '1': [{'routing': {'primary': True}}]}
            if state['missing']: del shards['1']
            return {'status': 200, 'data': {'_shards': {'failed': state['failed'], 'total': state['total'], 'successful': 2}, 'indices': {'logs': {'uuid': state['stats_uuid'], 'shards': shards, 'primaries': {'store': {'size_in_bytes': state['bytes']}}}}}}
        if path.endswith('/_block/write'):
            return {'status': 200, 'data': {'acknowledged': state['ack'], 'shards_acknowledged': state['ack'], 'indices': [{'name':'logs', 'blocked': state['ack']}]}}
        raise AssertionError(path)
    monkeypatch.setattr(main, 'upstream', fake)
    endpoint = '/api/clusters/one/quotas'
    assert client.put(endpoint, json={'index':'logs', 'threshold_bytes':45}).status_code == 200
    assert (tmp_path / 'quotas.json').stat().st_mode & 0o777 == 0o600
    rule = main.load_quotas()[0]
    asyncio.run(main.check_quota(rule))
    assert main.quota_status[main.quota_key(rule)]['state'] == 'below_threshold'
    assert ('PUT', '/logs/_block/write') not in calls
    state['bytes'] = 45
    asyncio.run(main.check_quota(rule))
    assert main.quota_status[main.quota_key(rule)]['state'] == 'blocked'
    assert ('PUT', '/logs/_block/write') in calls
    state['total'] = 4  # Two unassigned replicas do not make the two primaries incomplete.
    calls.clear()
    asyncio.run(main.check_quota(rule))
    assert main.quota_status[main.quota_key(rule)]['state'] == 'blocked'
    assert ('PUT', '/logs/_block/write') in calls
    for change in ({'failed':1}, {'missing':True}, {'uuid':'replacement'}, {'stats_uuid':'replacement'}, {'alias':True}, {'ack':False}):
        state.update({'failed':0, 'missing':False, 'uuid':'uuid-1', 'stats_uuid':'uuid-1', 'alias':False, 'ack':True})
        state.update(change)
        calls.clear()
        asyncio.run(main.check_quota(rule))
        assert main.quota_status[main.quota_key(rule)]['state'] == 'error'
        if 'ack' not in change: assert ('PUT', '/logs/_block/write') not in calls
    state.update({'failed':0, 'missing':False, 'uuid':'uuid-1', 'stats_uuid':'uuid-1', 'alias':False, 'ack':True})
    bad_rule = rule.model_copy(update={'index': 'bad'})
    async def check_both():
        await main.check_quota(bad_rule)
        await main.check_quota(rule)
    asyncio.run(check_both())
    assert main.quota_status[main.quota_key(bad_rule)]['state'] == 'error'
    assert main.quota_status[main.quota_key(rule)]['state'] == 'blocked'
    real_metadata = main.quota_index_metadata
    async def unexpected_metadata(cluster, profile, username, index):
        if index == 'bad':
            raise AttributeError('malformed upstream data')
        return await real_metadata(cluster, profile, username, index)
    monkeypatch.setattr(main, 'quota_index_metadata', unexpected_metadata)
    asyncio.run(check_both())
    assert main.quota_status[main.quota_key(bad_rule)]['state'] == 'error'
    assert main.quota_status[main.quota_key(rule)]['state'] == 'blocked'
    monkeypatch.setenv('AUTH_MODE', 'ldap')
    monkeypatch.setenv('CONNECTION_ADMINS', 'operator')
    monkeypatch.setenv('LDAP_ALLOWED_USERS', 'someone-else')
    calls.clear()
    asyncio.run(main.check_quota(rule))
    assert main.quota_status[main.quota_key(rule)]['state'] == 'error'
    assert not calls
    monkeypatch.setenv('AUTH_MODE', 'local')
    monkeypatch.setenv('ALLOW_WRITES', 'false')
    calls.clear()
    asyncio.run(main.check_quota(rule))
    assert not calls
    assert client.put(endpoint, json={'index':'other', 'threshold_bytes':45}).status_code == 403
    assert client.delete(endpoint + '/logs').status_code == 200
    assert main.load_quotas() == []


def test_quota_monitor_recovers_from_corrupt_configuration(client, monkeypatch, tmp_path):
    import asyncio
    path = tmp_path / 'quotas.json'
    monkeypatch.setenv('INDEX_QUOTAS_FILE', str(path))
    path.write_text('null')
    rule = main.QuotaRule(cluster='one', profile='one', index='logs', uuid='uuid', username='operator', threshold_bytes=45)
    checks = []
    sleeps = 0
    async def fake_check(item):
        checks.append(item)
    async def fake_sleep(_seconds):
        nonlocal sleeps
        sleeps += 1
        if sleeps == 1:
            path.write_text(json.dumps([rule.model_dump()]))
        else:
            raise asyncio.CancelledError()
    monkeypatch.setattr(main, 'check_quota', fake_check)
    monkeypatch.setattr(main.asyncio, 'sleep', fake_sleep)
    with pytest.raises(asyncio.CancelledError):
        asyncio.run(main.quota_monitor())
    assert checks == [rule]
    path.write_text('[null]')
    with pytest.raises(ValueError, match='objects'):
        main.load_quotas()


def test_wildcard_quota_discovers_individual_indexes_and_pins_uuid(client, monkeypatch, tmp_path):
    import asyncio
    from urllib.parse import unquote
    monkeypatch.setenv('INDEX_QUOTAS_FILE', str(tmp_path / 'quotas.json'))
    monkeypatch.setenv('ALLOW_WRITES', 'true')
    login(client); add_cluster(client)
    indexes = {'abcd': ['id-a', 44], 'abc-two': ['id-b', 45]}
    calls = []
    resolution = {'failure': False}
    async def fake(cluster, profile, username, method, path, **kwargs):
        path = unquote(path)
        calls.append((method, path))
        if path.startswith('/_resolve/index/abc*'):
            if resolution['failure']:
                return {'status': 503, 'data': {}}
            return {'status': 200, 'data': {'indices': [{'name': name} for name in indexes] + [{'name': 'abc-stream', 'data_stream': 'stream'}], 'aliases': [{'name': 'abc-alias'}], 'data_streams': []}}
        if path.startswith('/_resolve/index/'):
            name = path.rsplit('/', 1)[-1]
            return {'status': 200, 'data': {'indices': [{'name': name}], 'aliases': [], 'data_streams': []}}
        name = path.split('/')[1]
        uuid, size = indexes[name]
        if path.endswith('/_settings'):
            return {'status': 200, 'data': {name: {'settings': {'index': {'uuid': uuid, 'number_of_shards': '1'}}}}}
        if '_stats/store' in path:
            return {'status': 200, 'data': {'_shards': {'failed': 0}, 'indices': {name: {'uuid': uuid, 'shards': {'0': [{'routing': {'primary': True}}]}, 'primaries': {'store': {'size_in_bytes': size}}}}}}
        if path.endswith('/_block/write'):
            return {'status': 200, 'data': {'acknowledged': True, 'shards_acknowledged': True, 'indices': [{'name': name, 'blocked': True}]}}
        raise AssertionError(path)
    monkeypatch.setattr(main, 'upstream', fake)
    endpoint = '/api/clusters/one/quotas'
    assert client.put(endpoint, json={'index': 'abc*', 'threshold_bytes': 45}).status_code == 200
    asyncio.run(main.check_quota(main.load_quotas()[0]))
    rule = main.load_quotas()[0]
    assert rule.index_uuids == {'abcd': 'id-a', 'abc-two': 'id-b'}
    status = main.quota_status[main.quota_key(rule)]
    assert status['indices']['abcd']['state'] == 'below_threshold'
    assert status['indices']['abc-two']['state'] == 'blocked'
    assert ('PUT', '/abc-two/_block/write') in calls
    assert not any(method == 'PUT' and '*' in path for method, path in calls)
    assert 'abc-stream' not in status['indices']
    resolution['failure'] = True
    calls.clear()
    asyncio.run(main.check_quota(rule))
    assert main.quota_status[main.quota_key(rule)]['state'] == 'error'
    assert not any(method == 'PUT' for method, _ in calls)
    resolution['failure'] = False
    indexes['abc-new'] = ['id-c', 46]
    indexes['abcd'] = ['replacement', 50]
    calls.clear()
    asyncio.run(main.check_quota(rule))
    rule = main.load_quotas()[0]
    status = main.quota_status[main.quota_key(rule)]
    assert status['state'] == 'error'
    assert status['indices']['abcd']['state'] == 'error'
    assert status['indices']['abc-new']['state'] == 'blocked'
    assert rule.index_uuids['abcd'] == 'id-a'
    assert rule.index_uuids['abc-new'] == 'id-c'
    assert ('PUT', '/abcd/_block/write') not in calls
    assert client.put(endpoint, json={'index': 'abc*', 'threshold_bytes': 40}).status_code == 200
    assert main.load_quotas()[0].index_uuids['abcd'] == 'id-a'
    assert client.delete(endpoint + '/abc%2A').status_code == 200
    assert main.load_quotas() == []

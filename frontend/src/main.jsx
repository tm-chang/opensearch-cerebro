import React, { useEffect, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import './style.css'
import { ShardPlacement, TaskManager } from './ClusterTools'
import IndexMaintenance from './IndexMaintenance'
import TemplateManager from './TemplateManager'
import ShardRelocation from './ShardRelocation'
import CerebroDashboard from './CerebroDashboard'
import NavigationTree from './NavigationTree'
import PluginManager from './PluginManager'

async function api(path, options = {}) {
  const res = await fetch(path, {...options, headers: {'Content-Type':'application/json', 'X-Cerebro-Request':'1', ...options.headers}})
  const data = await res.json()
  if (!res.ok) throw new Error(typeof data.detail === 'string' ? data.detail : `HTTP ${res.status}`)
  return data
}
const request = (method, body) => ({method, body: JSON.stringify(body)})
const emptyCluster = {id:'', name:'', profile:''}
const groups = {
  'Index management': [
    ['index_create','Create index',true,false,'{}'], ['index_delete','Delete index',true], ['index_open','Open index',true], ['index_close','Close index',true], ['index_refresh','Refresh index',true], ['index_flush','Flush index',true], ['index_settings_get','Get index settings',true], ['index_settings_update','Update index settings',true,false,'{"index":{"number_of_replicas":1}}'], ['index_mapping_get','Get index mapping',true]],
  'Aliases': [['aliases_list','List aliases'],['aliases_update','Update aliases',false,false,'{"actions":[{"add":{"index":"my-index","alias":"my-alias"}}]}']],
  'Templates': [['templates_list','List templates'],['template_save','Create / update template',true,false,'{"index_patterns":["logs-*"],"template":{"settings":{"number_of_shards":1}}}'],['template_delete','Delete template',true]],
  'Cluster settings': [['cluster_settings_get','Get cluster settings'],['cluster_settings_update','Update cluster settings',false,false,'{"persistent":{}}']],
  'Snapshots': [['repositories_list','List repositories'],['repository_save','Create / update repository',true,false,'{"type":"fs","settings":{"location":"/backup"}}'],['repository_delete','Delete repository',true],['snapshots_list','List snapshots',true],['snapshot_create','Create snapshot',true,true,'{"indices":"*","include_global_state":false}'],['snapshot_restore','Restore snapshot',true,true,'{"include_global_state":false}'],['snapshot_delete','Delete snapshot',true,true]],
  'Analysis': [['analyze','Analyze text',true,false,'{"analyzer":"standard","text":"Example text"}']]
}
const readonly = ['aliases_list','templates_list','repositories_list','cluster_settings_get','index_settings_get','index_mapping_get','snapshots_list','analyze']
function Table({result, columns}) {
  if (!result) return null
  if (result.status >= 400) return <pre>{JSON.stringify(result, null, 2)}</pre>
  const rows = Array.isArray(result.data) ? result.data : []
  return <div className="scroll"><table><thead><tr>{columns.map(c => <th key={c}>{c}</th>)}</tr></thead><tbody>{rows.map((row, i) => <tr key={i}>{columns.map(c => <td key={c}>{row[c] ?? '—'}</td>)}</tr>)}</tbody></table>{!rows.length && <p>No results</p>}</div>
}
function Login({onLogin}) {
  const [username,setUsername]=useState(''), [password,setPassword]=useState(''), [error,setError]=useState(''), [busy,setBusy]=useState(false)
  async function submit(e) { e.preventDefault(); setBusy(true); setError(''); try { const user=await api('/api/login',request('POST',{username,password})); setPassword(''); onLogin(user) } catch(e) { setError(e.message) } finally {setBusy(false)} }
  return <main className="login"><h1>OpenSearch Cerebro</h1><p>Sign in to manage your clusters.</p>{error && <div className="error" role="alert">{error}</div>}<form onSubmit={submit}><label>Username<input autoComplete="username" required value={username} onChange={e=>setUsername(e.target.value)}/></label><label>Password<input type="password" autoComplete="current-password" required value={password} onChange={e=>setPassword(e.target.value)}/></label><button disabled={busy}>Sign in</button></form></main>
}
function ClusterManager({clusters, profiles, reload, canManage}) {
  const [form,setForm]=useState(emptyCluster), [error,setError]=useState(''), [notice,setNotice]=useState('')
  const field=(key,label,placeholder='')=><label>{label}<input value={form[key]} placeholder={placeholder} onChange={e=>setForm({...form,[key]:e.target.value})}/></label>
  async function save(e) { e.preventDefault(); setError(''); try {await api(`/api/clusters/${encodeURIComponent(form.id)}`,request('PUT',form)); await reload(); setNotice('Connection saved.'); setForm(emptyCluster)} catch(e){setError(e.message)} }
  async function remove(id) {if(!window.confirm(`Remove connection ${id}?`))return; try {await api(`/api/clusters/${encodeURIComponent(id)}`,request('DELETE')); await reload()} catch(e){setError(e.message)} }
  return <><p>Connections use server-approved profiles. The server administrator controls destinations, TLS, credentials and access. OpenSearch passwords are never entered here.</p>{!canManage&&<p>Your account can use its authorized connections. Contact a connection administrator to make changes.</p>}{error&&<div className="error">{error}</div>}{notice&&<p>{notice}</p>}<div className="scroll"><table><thead><tr><th>Name</th><th>ID</th><th>Profile</th>{canManage&&<th>Actions</th>}</tr></thead><tbody>{clusters.map(c=><tr key={c.id}><td>{c.name}</td><td>{c.id}</td><td>{c.profile}</td>{canManage&&<td><button onClick={()=>{setForm(c);setNotice('')}}>Edit</button> <button onClick={()=>remove(c.id)}>Remove</button></td>}</tr>)}</tbody></table></div>{canManage&&<><h2>Add / edit connection</h2><form onSubmit={save} className="form-grid">{field('id','ID (letters, numbers, _ or -)')}{field('name','Display name')}<label>Approved profile<select required value={form.profile} onChange={e=>setForm({...form,profile:e.target.value})}><option value="">Select a profile</option>{profiles.map(p=><option key={p.id} value={p.id}>{p.id} · {p.url}</option>)}</select></label><div><button disabled={!profiles.length}>Save connection</button> <button type="button" onClick={()=>setForm(emptyCluster)}>Clear</button></div></form>{!profiles.length&&<p>No authorized profiles available. Ask the server administrator to configure access.</p>}</>}</>
}
function Operations({cluster,profile,group}) {
  const entries=groups[group], [selected,setSelected]=useState(entries[0][0]), [name,setName]=useState(''), [secondary,setSecondary]=useState(''), [body,setBody]=useState(entries[0][4] || ''), [result,setResult]=useState(null), [error,setError]=useState(''), [busy,setBusy]=useState(false)
  const spec=entries.find(x=>x[0]===selected) || entries[0]
  function select(e){const item=entries.find(x=>x[0]===e.target.value);setSelected(item[0]);setBody(item[4]||'');setResult(null);setError('')}
  async function submit(e){e.preventDefault(); setError(''); let data={}; try {if(body) data=JSON.parse(body); if(!data || Array.isArray(data) || typeof data!=='object') throw Error('Body must be a JSON object')}catch(e){setError(e.message);return} if(!readonly.includes(spec[0])&&!window.confirm(`Run ${spec[1]} on ${cluster}? This may change cluster data.`))return; setBusy(true);try{setResult(await api(`/api/clusters/${encodeURIComponent(cluster)}/operations`,{...request('POST',{action:spec[0],name,secondary,body:data}),headers:{'X-Cerebro-Profile':profile}}))}catch(e){setError(e.message)}finally{setBusy(false)}}
  return <><p>Choose an operation and review its JSON input and response. Write operations require server-side opt-in.</p>{error&&<div className="error">{error}</div>}<form onSubmit={submit} className="operation"><label>Operation<select value={spec[0]} onChange={select}>{entries.map(x=><option value={x[0]} key={x[0]}>{x[1]}</option>)}</select></label>{spec[2]&&<label>{group==='Snapshots'?'Repository name':group==='Templates'?'Template name':'Index name'}<input value={name} required onChange={e=>setName(e.target.value)}/></label>}{spec[3]&&<label>Snapshot name<input value={secondary} required onChange={e=>setSecondary(e.target.value)}/></label>}{spec[4]!==undefined&&<label>JSON body<textarea value={body} onChange={e=>setBody(e.target.value)} spellCheck="false"/></label>}<button disabled={busy||!cluster}>{busy?'Running…':'Run operation'}</button></form><h2>Response {result&&`· HTTP ${result.status}`}</h2><pre>{result?JSON.stringify(result.data,null,2):'No operation run yet.'}</pre></>
}
const diagnosticActions = [
  ['health', 'Cluster health'],
  ['stats', 'Cluster statistics'],
  ['pending_tasks', 'Pending cluster tasks'],
  ['tasks', 'Running tasks'],
  ['allocation', 'Node disk and shard allocation'],
  ['node_stats', 'Node statistics'],
  ['allocation_explain', 'Explain shard allocation']
]
function Diagnostics({cluster, profile}) {
  const [action,setAction] = useState('health')
  const [index,setIndex] = useState(''), [shard,setShard] = useState(''), [primary,setPrimary] = useState('')
  const [result,setResult] = useState(null), [error,setError] = useState(''), [busy,setBusy] = useState(false)
  const currentRequest = useRef(0)
  useEffect(() => () => { currentRequest.current++ }, [])
  function selectAction(event) {
    currentRequest.current++
    setAction(event.target.value); setResult(null); setError(''); setBusy(false)
  }
  function changeTarget(setter, value) {
    currentRequest.current++
    setter(value); setResult(null); setError(''); setBusy(false)
  }
  async function submit(event) {
    event.preventDefault()
    let body = {}
    if (action === 'allocation_explain') {
      const hasAny = Boolean(index.trim() || shard !== '' || primary !== '')
      if (hasAny) {
        const shardNumber = Number(shard)
        if (!index.trim() || shard === '' || !Number.isSafeInteger(shardNumber) || shardNumber < 0 || !['true','false'].includes(primary)) {
          setError('Enter an index, a non-negative shard number, and a primary or replica selection, or leave all three empty.')
          return
        }
        body = {index: index.trim(), shard: shardNumber, primary: primary === 'true'}
      }
    }
    const requestId = ++currentRequest.current
    setResult(null); setError(''); setBusy(true)
    try {
      const data = await api(`/api/clusters/${encodeURIComponent(cluster)}/diagnostics`, {
        ...request('POST', {action, body}), headers: {'X-Cerebro-Profile': profile}
      })
      if (requestId === currentRequest.current) setResult(data)
    } catch (err) {
      if (requestId === currentRequest.current) setError(err.message)
    } finally {
      if (requestId === currentRequest.current) setBusy(false)
    }
  }
  return <><p>Inspect cluster health, activity and shard allocation. These operations do not change cluster configuration.</p>
    {error && <div className="error" role="alert">{error}</div>}
    <form onSubmit={submit} className="operation">
      <label>Diagnostic<select value={action} onChange={selectAction}>{diagnosticActions.map(([value,label]) => <option key={value} value={value}>{label}</option>)}</select></label>
      {action === 'allocation_explain' && <><p>Leave all fields empty to explain the first unassigned shard, or specify all three fields.</p>
        <label>Index<input value={index} onChange={e=>changeTarget(setIndex,e.target.value)} /></label>
        <label>Shard number<input type="number" min="0" step="1" value={shard} onChange={e=>changeTarget(setShard,e.target.value)} /></label>
        <label>Shard type<select value={primary} onChange={e=>changeTarget(setPrimary,e.target.value)}><option value="">Select type</option><option value="true">Primary</option><option value="false">Replica</option></select></label>
      </>}
      <button disabled={busy}>{busy ? 'Running…' : 'Run diagnostic'}</button>
    </form>
    <h2>Response {result && `· HTTP ${result.status}`}</h2>
    {result?.status >= 400 && <div className="error" role="alert">OpenSearch returned HTTP {result.status}.</div>}
    <pre>{result ? JSON.stringify(result.data,null,2) : 'No diagnostic run yet.'}</pre>
  </>
}
function Dashboard({user,onLogout}) {
  const [tab,setTab]=useState('Overview'), [clusters,setClusters]=useState([]), [profiles,setProfiles]=useState([]), [cluster,setCluster]=useState(''), [overviewState,setOverview]=useState(null), [error,setError]=useState(''), [overviewError,setOverviewError]=useState(null)
  const overviewRequest = useRef(0), consoleRequest = useRef(0)
  const [revision,setRevision]=useState(0), [consoleError,setConsoleError]=useState(null)
  const [method,setMethod]=useState('GET'), [path,setPath]=useState('/_cluster/health?pretty'), [body,setBody]=useState(''), [resultState,setResult]=useState(null)
  const [moveSelection,setMoveSelection]=useState(null)
  const selected = clusters.find(c=>c.id===cluster)
  const identity = selected ? JSON.stringify([selected.id,selected.profile]) : ''
  function invalidate(){overviewRequest.current++;consoleRequest.current++;setOverview(null);setOverviewError(null);setResult(null);setConsoleError(null)}
  async function reload(){const [list,approved]=await Promise.all([api('/api/clusters'),api('/api/profiles')]); invalidate();setProfiles(approved); setClusters(list); setCluster(old=>list.some(c=>c.id===old)?old:(list[0]?.id||''));setRevision(old=>old+1)}
  useEffect(()=>{reload().catch(e=>setError(e.message))},[])
  useEffect(()=>{if(identity) refresh(cluster,identity); return ()=>{overviewRequest.current++;consoleRequest.current++}},[identity,revision])
  async function refresh(id=cluster,key=identity){const requestId=++overviewRequest.current;setOverview(null);setOverviewError(null);try{const data=await api(`/api/clusters/${encodeURIComponent(id)}/overview`,{headers:{'X-Cerebro-Profile':JSON.parse(key)[1]}});if(requestId===overviewRequest.current)setOverview({key,data})}catch(e){if(requestId===overviewRequest.current)setOverviewError({key,message:e.message})}}
  async function send(e){e.preventDefault();if(!['GET','HEAD'].includes(method)&&!window.confirm(`Send ${method} ${path} to ${cluster}?`))return;const requestId=++consoleRequest.current,key=identity;setConsoleError(null);try{const data=await api(`/api/clusters/${encodeURIComponent(cluster)}/console`,{...request('POST',{method,path,body:body||null}),headers:{'X-Cerebro-Profile':selected.profile}});if(requestId===consoleRequest.current)setResult({key,data})}catch(e){if(requestId===consoleRequest.current)setConsoleError({key,message:e.message})}}
  const overview=overviewState?.key===identity?overviewState.data:null
  const result=resultState?.key===identity?resultState.data:null
  return <><header><div className="headerline"><div><strong>◉ OpenSearch Cerebro</strong><span>Cluster administration</span></div><div><span>{user.username}</span> <button onClick={onLogout}>Sign out</button></div></div><div className="cluster-select"><label>Cluster <select value={cluster} onChange={e=>{invalidate();setMoveSelection(null);setCluster(e.target.value)}}><option value="" disabled>Select a connection</option>{clusters.map(c=><option key={c.id} value={c.id}>{c.name}</option>)}</select></label></div></header><div className="workspace-layout"><NavigationTree tab={tab} onSelect={t=>{if(t==='Shard relocation')setMoveSelection(null);setTab(t);setError('')}}/><main className="workspace-main"><div className="title"><div><small>OPENSEARCH / {tab.toUpperCase()}</small><h1>{tab}</h1></div>{['Overview','Nodes','Indices','Shards','Shard placement'].includes(tab)&&<button disabled={!cluster} onClick={()=>refresh()}>↻ Refresh</button>}</div>{error&&<div className="error" role="alert">{error}</div>}{overviewError?.key===identity&&<div className="error" role="alert">{overviewError.message}</div>}{consoleError?.key===identity&&<div className="error" role="alert">{consoleError.message}</div>}{!cluster&&tab!=='Connections'&&<p>Add a connection under Connections to get started.</p>}
  {tab==='Connections'&&<ClusterManager clusters={clusters} profiles={profiles} reload={reload} canManage={user.connection_admin}/>}
  {cluster&&tab==='Overview'&&(overviewError?.key===identity&&!overview?<p>Dashboard unavailable. Retry with Refresh.</p>:<CerebroDashboard overview={overview} onMoveShard={move=>{setMoveSelection({identity,move});setTab('Shard relocation')}}/>)}
  {cluster&&tab==='Nodes'&&<Table result={overview?.nodes} columns={['name','ip','node.role','cluster_manager','cpu','heap.percent','ram.percent','disk.used_percent']}/>}{cluster&&tab==='Indices'&&<Table result={overview?.indices} columns={['health','status','index','pri','rep','docs.count','store.size']}/>}{cluster&&tab==='Shards'&&<Table result={overview?.shards} columns={['index','shard','prirep','state','docs','store','node','unassigned.reason']}/>}
  {selected&&tab==='Shard placement'&&<ShardPlacement overview={overview}/>}
  {selected&&tab==='Shard relocation'&&<ShardRelocation key={identity} cluster={cluster} profile={selected.profile} api={api} request={request} initialMove={moveSelection?.identity===identity?moveSelection.move:null}/>}
  {selected&&tab==='Tasks'&&<TaskManager key={identity} cluster={cluster} profile={selected.profile} api={api} request={request}/>}
  {selected&&tab==='Index maintenance'&&<IndexMaintenance key={identity} cluster={cluster} profile={selected.profile} api={api} request={request}/>}
  {selected&&tab==='Template management'&&<TemplateManager key={identity} cluster={cluster} profile={selected.profile} api={api} request={request}/>}
  {selected&&tab==='Cluster diagnostics'&&<Diagnostics key={identity} cluster={cluster} profile={selected.profile}/>}
  {selected&&['Index state management','Data streams','Ingest pipelines','Alerting','Machine learning','Cross-cluster replication','Workload management'].includes(tab)&&<PluginManager key={identity+tab} cluster={cluster} profile={selected.profile} tab={tab} api={api} request={request}/>}
  {cluster&&groups[tab]&&<Operations key={tab+identity} cluster={cluster} profile={selected.profile} group={tab}/>}
  {cluster&&tab==='REST console'&&<><p>Write methods require server-side opt-in.</p><form onSubmit={send}><div className="request"><select value={method} onChange={e=>setMethod(e.target.value)}>{['GET','POST','PUT','DELETE','HEAD'].map(m=><option key={m}>{m}</option>)}</select><input aria-label="API path" value={path} onChange={e=>setPath(e.target.value)}/><button>Send request</button></div><label>Request body<textarea value={body} onChange={e=>setBody(e.target.value)} spellCheck="false"/></label></form><h2>Response {result&&`· HTTP ${result.status}`}</h2><pre>{result?JSON.stringify(result.data,null,2):'No request sent yet.'}</pre></>}
  </main></div></>
}
function App(){const [user,setUser]=useState(null),[loading,setLoading]=useState(true);useEffect(()=>{api('/api/session').then(setUser).catch(()=>{}).finally(()=>setLoading(false))},[]);async function logout(){try{await api('/api/logout',request('POST'))}finally{setUser(null)}}return loading?<main>Loading…</main>:user?<Dashboard user={user} onLogout={logout}/>:<Login onLogin={setUser}/>}
createRoot(document.getElementById('root')).render(<App/>)

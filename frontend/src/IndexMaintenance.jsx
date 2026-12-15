import React, { useEffect, useRef, useState } from 'react'

const actions = {
  index_force_merge: 'Force merge',
  index_clear_cache: 'Clear cache',
  index_reindex: 'Reindex'
}

function validName(name) {
  return /^[a-zA-Z0-9_.-]+$/.test(name) && !['.', '..', '_all'].includes(name)
}

function IndexQuotas({cluster, profile, api, request, canManage}) {
  const [rules, setRules] = useState([]), [index, setIndex] = useState(''), [gib, setGib] = useState('45'), [error, setError] = useState('')
  const headers = {'X-Cerebro-Profile': profile}
  const base = `/api/clusters/${encodeURIComponent(cluster)}/quotas`
  async function refresh() { try { setRules(await api(base, {headers})); setError('') } catch (e) { setError(e.message) } }
  useEffect(() => { refresh() }, [cluster, profile])
  async function save(e) {
    e.preventDefault()
    const bytes = Math.round(Number(gib) * 1024 ** 3)
    if (!Number.isSafeInteger(bytes) || bytes <= 0) { setError('Enter a positive threshold in GiB within the supported range.'); return }
    if (!window.confirm(`Automatically block writes to each index matching ${index} on ${cluster} when its primary storage reaches ${gib} GiB?`)) return
    try { await api(base, {...request('PUT', {index, threshold_bytes: bytes}), headers}); setIndex(''); await refresh() } catch (e) { setError(e.message) }
  }
  async function remove(name) {
    if (!window.confirm(`Remove the quota rule for ${name}? An existing write block will remain.`)) return
    try { await api(`${base}/${encodeURIComponent(name)}`, {...request('DELETE'), headers}); await refresh() } catch (e) { setError(e.message) }
  }
  return <section><h2>Index quota</h2>
    <p>Automatically block writes when primary shard store reaches the threshold. Polling and in-flight writes can exceed it. This is not a hard storage limit. Replicas and translogs are excluded. Rules do not unblock indexes.</p>
    <p>The backend must remain running with writes enabled. Enter an exact index name or a * wildcard pattern such as abc*. Each matching standalone index has its own threshold. Wildcard patterns exclude hidden indexes, data streams and their backing indexes. Check errors and monitoring status regularly.</p>
    {error && <div className="error" role="alert">{error}</div>}
    <button type="button" onClick={refresh}>Refresh quotas</button>
    <div className="scroll"><table><thead><tr><th>Index</th><th>Threshold</th><th>Status</th><th>Primary bytes</th><th>Last check</th>{canManage && <th>Action</th>}</tr></thead><tbody>{rules.map(rule => <tr key={rule.index}><td>{rule.index}</td><td>{(rule.threshold_bytes / 1024 ** 3).toFixed(2)} GiB</td><td>{rule.status.state}{rule.status.message ? `: ${rule.status.message}` : ''}{rule.status.indices && <ul>{Object.entries(rule.status.indices).map(([name, status]) => <li key={name}>{name}: {status.state}{status.message ? `: ${status.message}` : ''}{status.primary_bytes != null ? ` (${status.primary_bytes} bytes)` : ''}</li>)}</ul>}</td><td>{rule.status.primary_bytes ?? '—'}</td><td>{rule.status.checked_at ? new Date(rule.status.checked_at * 1000).toLocaleString() : '—'}</td>{canManage && <td><button onClick={() => remove(rule.index)}>Remove rule</button></td>}</tr>)}</tbody></table></div>
    {canManage && <form className="operation" onSubmit={save}><label>Index name or pattern<input required value={index} onChange={e => setIndex(e.target.value)} /></label><label>Block threshold (GiB)<input required type="number" min="0.000001" step="any" value={gib} onChange={e => setGib(e.target.value)} /></label><button>Save quota rule</button></form>}
  </section>
}

export default function IndexMaintenance({cluster, profile, api, request, canManage}) {
  const [action, setAction] = useState('index_force_merge')
  const [name, setName] = useState('')
  const [destination, setDestination] = useState('')
  const [result, setResult] = useState(null)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const sequence = useRef(0)
  const pending = useRef(false)

  useEffect(() => () => { sequence.current++ }, [])

  function edit(setter, value) {
    sequence.current++
    setter(value)
    setResult(null)
    setError('')
    setBusy(false)
  }

  async function submit(event) {
    event.preventDefault()
    if (pending.current) return
    const source = name.trim()
    const target = destination.trim()
    if (!validName(source) || (action === 'index_reindex' && (!validName(target) || source === target))) {
      setError('Enter a named index using letters, numbers, dots, underscores or hyphens. Reindex requires different source and destination names.')
      return
    }
    const targetDescription = action === 'index_reindex' ? `source ${source} to destination ${target}` : `target ${source}`
    if (!window.confirm(`${actions[action]} on cluster ${cluster}, ${targetDescription}? Names may be aliases or data streams covering multiple indexes. This changes cluster data or resources.`)) return

    const id = ++sequence.current
    pending.current = true
    setBusy(true)
    setError('')
    setResult(null)
    try {
      const data = await api(`/api/clusters/${encodeURIComponent(cluster)}/operations`, {
        ...request('POST', {action, name: source, secondary: action === 'index_reindex' ? target : ''}),
        headers: {'X-Cerebro-Profile': profile}
      })
      if (id === sequence.current) setResult(data)
    } catch (err) {
      if (id === sequence.current) setError(`${err.message} The operation outcome may be unknown. Check cluster state and tasks before retrying.`)
    } finally {
      if (id === sequence.current) {pending.current = false; setBusy(false)}
    }
  }

  return <>
    <IndexQuotas cluster={cluster} profile={profile} api={api} request={request} canManage={canManage}/>
    <h2>Maintenance operations</h2>
    <p>These operations require server-side writes and appropriate OpenSearch permissions. A name can be an alias or data stream covering multiple indexes; check its targets first. Submitted work can continue after leaving this page.</p>
    <form className="operation" onSubmit={submit}>
      <label>Operation<select disabled={busy} value={action} onChange={e => edit(setAction, e.target.value)}>
        {Object.entries(actions).map(([value, label]) => <option value={value} key={value}>{label}</option>)}
      </select></label>
      {action === 'index_force_merge' && <p>Force merge can consume substantial disk and I/O. Run it only after writes to the index have finished. It runs asynchronously.</p>}
      {action === 'index_clear_cache' && <p>Clear all caches for the selected index. Queries may be slower until caches warm up again.</p>}
      {action === 'index_reindex' && <p>Prepare the destination mappings and settings before reindexing. The source must have _source enabled. Existing document IDs are not overwritten: a conflict stops the job. Earlier documents may already have been copied and are not rolled back. It runs asynchronously.</p>}
      <label>{action === 'index_reindex' ? 'Source index or alias' : 'Index, alias or data stream'}<input disabled={busy} required value={name} onChange={e => edit(setName, e.target.value)} /></label>
      {action === 'index_reindex' && <label>Destination index or alias<input disabled={busy} required value={destination} onChange={e => edit(setDestination, e.target.value)} /></label>}
      <button disabled={busy || !cluster}>{busy ? 'Sending…' : 'Run operation'}</button>
    </form>
    {error && <div className="error" role="alert">{error}</div>}
    <h2>Response {result && `· HTTP ${result.status}`}</h2>
    {result?.status >= 400 && <div className="error" role="alert">OpenSearch returned HTTP {result.status}.</div>}
    {result?.data?.task && <p>Task ID: <code>{result.data.task}</code>. Check its status under Tasks.</p>}
    <pre>{result ? JSON.stringify(result.data, null, 2) : 'No operation run yet.'}</pre>
  </>
}

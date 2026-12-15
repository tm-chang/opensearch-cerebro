import React, { useEffect, useRef, useState } from 'react'

const actions = {
  index_force_merge: 'Force merge',
  index_clear_cache: 'Clear cache',
  index_reindex: 'Reindex'
}

function validName(name) {
  return /^[a-zA-Z0-9_.-]+$/.test(name) && !['.', '..', '_all'].includes(name)
}

export default function IndexMaintenance({cluster, profile, api, request}) {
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

import React, {useEffect, useRef, useState} from 'react'

export default function Operations({cluster, profile, group, entries, readonly, api, request}) {
  const [selected, setSelected] = useState(entries[0][0])
  const [name, setName] = useState('')
  const [secondary, setSecondary] = useState('')
  const [body, setBody] = useState(entries[0][4] || '')
  const [result, setResult] = useState(null)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const pending = useRef(false)
  const generation = useRef(0)
  const spec = entries.find(item => item[0] === selected) || entries[0]

  useEffect(() => () => {generation.current++}, [])

  function edit(setter, value) {
    if (pending.current) return
    generation.current++
    setter(value)
    setResult(null)
    setError('')
  }

  function select(event) {
    if (pending.current) return
    const item = entries.find(entry => entry[0] === event.target.value)
    generation.current++
    setSelected(item[0])
    setName('')
    setSecondary('')
    setBody(item[4] || '')
    setResult(null)
    setError('')
  }

  async function submit(event) {
    event.preventDefault()
    if (pending.current) return
    let data = {}
    try {
      if (body) data = JSON.parse(body)
      if (!data || Array.isArray(data) || typeof data !== 'object') throw Error('Body must be a JSON object')
    } catch (err) {
      setError(err.message)
      return
    }
    const isWrite = !readonly.includes(spec[0])
    const target = [spec[2] ? name.trim() : '', spec[3] ? secondary.trim() : ''].filter(Boolean).join(' / ')
    if (isWrite && !window.confirm(`Run ${spec[1]} on cluster ${cluster}${target ? `, target ${target}` : ''}? This may change cluster data.`)) return
    const current = ++generation.current
    pending.current = true
    setBusy(true)
    setError('')
    setResult(null)
    try {
      const response = await api(`/api/clusters/${encodeURIComponent(cluster)}/operations`, {
        ...request('POST', {action:spec[0], name, secondary, body:data}),
        headers:{'X-Cerebro-Profile':profile}
      })
      if (current === generation.current) setResult(response)
    } catch (err) {
      if (current === generation.current) setError(isWrite ? `${err.message} The operation outcome may be unknown. Check cluster state before retrying.` : err.message)
    } finally {
      if (current === generation.current) {
        pending.current = false
        setBusy(false)
      }
    }
  }

  return <>
    <p>Choose an operation and review its JSON input and response. Write operations require server-side opt-in.</p>
    {error && <div className="error" role="alert">{error}</div>}
    <form onSubmit={submit} className="operation">
      <label>Operation<select disabled={busy} value={spec[0]} onChange={select}>{entries.map(item => <option value={item[0]} key={item[0]}>{item[1]}</option>)}</select></label>
      {spec[2] && <label>{group === 'Snapshots' ? 'Repository name' : group === 'Templates' ? 'Template name' : 'Index name'}<input disabled={busy} value={name} required onChange={event => edit(setName, event.target.value)} /></label>}
      {spec[3] && <label>Snapshot name<input disabled={busy} value={secondary} required onChange={event => edit(setSecondary, event.target.value)} /></label>}
      {spec[4] !== undefined && <label>JSON body<textarea disabled={busy} value={body} onChange={event => edit(setBody, event.target.value)} spellCheck="false" /></label>}
      <button disabled={busy || !cluster}>{busy ? 'Running…' : 'Run operation'}</button>
    </form>
    <h2>Response {result && `· HTTP ${result.status}`}</h2>
    {result?.status >= 400 && <div className="error" role="alert">OpenSearch returned HTTP {result.status}.</div>}
    <pre>{result ? JSON.stringify(result.data, null, 2) : 'No operation run yet.'}</pre>
  </>
}

import React, { useEffect, useRef, useState } from 'react'

const actions = {
  component_list: {label: 'List component templates'},
  component_get: {label: 'Get component template', name: true},
  component_save: {label: 'Create or update component template', name: true, write: true, example: '{\n  "template": {\n    "settings": {"number_of_shards": 1}\n  }\n}'},
  component_delete: {label: 'Delete component template', name: true, write: true},
  legacy_list: {label: 'List legacy templates'},
  legacy_get: {label: 'Get legacy template', name: true},
  legacy_save: {label: 'Create or update legacy template', name: true, write: true, example: '{\n  "index_patterns": ["logs-legacy-*"],\n  "settings": {"number_of_shards": 1}\n}'},
  legacy_delete: {label: 'Delete legacy template', name: true, write: true},
  simulate_template: {label: 'Simulate existing composable template', name: true},
  simulate_index: {label: 'Simulate templates for an index', name: true},
  simulate_candidate: {label: 'Simulate a candidate template', example: '{\n  "index_patterns": ["logs-preview-*"],\n  "template": {"settings": {"number_of_shards": 1}}\n}'},
}

export default function TemplateManager({cluster, profile, api, request}) {
  const [action, setAction] = useState('component_list')
  const [name, setName] = useState('')
  const [body, setBody] = useState('')
  const [error, setError] = useState('')
  const [result, setResult] = useState(null)
  const [busy, setBusy] = useState(false)
  const generation = useRef(0)
  const pending = useRef(false)
  const spec = actions[action]

  useEffect(() => () => { generation.current++ }, [])

  function reset() {
    generation.current++
    setError('')
    setResult(null)
  }

  function chooseAction(value) {
    reset()
    setAction(value)
    setName('')
    setBody(actions[value].example || '')
  }

  async function submit(event) {
    event.preventDefault()
    if (pending.current) return
    const resource = name.trim()
    if (spec.name && (!/^[a-zA-Z0-9_.-]+$/.test(resource) || ['.', '..', '_all'].includes(resource))) {
      setError('Enter one name containing letters, numbers, dots, underscores or hyphens.')
      return
    }
    let payload = {}
    if (spec.example) {
      try {
        payload = JSON.parse(body)
        if (!payload || Array.isArray(payload) || typeof payload !== 'object') throw Error('Body must be a JSON object.')
      } catch (err) {
        setError(`Invalid JSON: ${err.message}`)
        return
      }
    }
    const warning = action.endsWith('_delete') ? 'Deletion cannot be undone.' : 'This replaces an existing template with the same name.'
    if (spec.write && !window.confirm(`${spec.label} "${resource}" on cluster "${cluster}"? ${warning}`)) return
    const current = ++generation.current
    setError('')
    setResult(null)
    pending.current = true
    setBusy(true)
    try {
      const data = await api(`/api/clusters/${encodeURIComponent(cluster)}/template-operations`, {
        ...request('POST', {action, name: resource, body: payload}),
        headers: {'X-Cerebro-Profile': profile},
      })
      if (current === generation.current) setResult(data)
    } catch (err) {
      if (current === generation.current) setError(spec.write ? `${err.message} The operation outcome may be unknown. Check cluster state before retrying.` : err.message)
    } finally {
      if (current === generation.current) {pending.current = false; setBusy(false)}
    }
  }

  return <>
    <p>Manage component and legacy templates, or simulate how an existing composable template or index name resolves. Save replaces a template with the same name; deletion cannot be undone. Simulation is read-only.</p>
    {action === 'simulate_candidate' && <p>Preview the candidate definition without creating a template.</p>}
    <form onSubmit={submit} className="operation">
      <label>Operation<select disabled={busy} value={action} onChange={e => chooseAction(e.target.value)}>
        {Object.entries(actions).map(([key, item]) => <option key={key} value={key}>{item.label}</option>)}
      </select></label>
      {spec.name && <label>{action === 'simulate_index' ? 'Index name' : 'Template name'}<input disabled={busy} required value={name} onChange={e => {reset(); setName(e.target.value)}} /></label>}
      {spec.example && <label>JSON body<textarea disabled={busy} spellCheck="false" value={body} onChange={e => {reset(); setBody(e.target.value)}} /></label>}
      <button disabled={busy || !cluster}>{busy ? 'Sending…' : 'Run operation'}</button>
    </form>
    {error && <div className="error" role="alert">{error}</div>}
    <h2>Response {result && `· HTTP ${result.status}`}</h2>
    {result?.status >= 400 && <div className="error" role="alert">OpenSearch returned HTTP {result.status}.</div>}
    <pre>{result ? JSON.stringify(result.data, null, 2) : 'No request sent yet.'}</pre>
  </>
}

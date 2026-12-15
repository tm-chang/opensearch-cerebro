import React, {useEffect, useRef, useState} from 'react'

function flatten(value, prefix = '', output = {}) {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    for (const [key, item] of Object.entries(value)) flatten(item, prefix ? `${prefix}.${key}` : key, output)
  } else if (prefix) output[prefix] = value
  return output
}
const display = value => value === undefined ? '—' : typeof value === 'object' ? JSON.stringify(value) : String(value)

export default function ClusterSettings({cluster, profile, api, request}) {
  const [settings, setSettings] = useState(null), [filter, setFilter] = useState('')
  const [key, setKey] = useState(''), [value, setValue] = useState(''), [scope, setScope] = useState('persistent')
  const [error, setError] = useState(''), [notice, setNotice] = useState(''), [busy, setBusy] = useState(false)
  const sequence = useRef(0)
  async function load() {
    const id = ++sequence.current
    setBusy(true); setError('')
    try {
      const result = await api(`/api/clusters/${encodeURIComponent(cluster)}/operations`, {...request('POST', {action:'cluster_settings_get'}), headers:{'X-Cerebro-Profile':profile}})
      if (id !== sequence.current) return
      if (result.status >= 400) throw Error(`OpenSearch returned HTTP ${result.status}: ${JSON.stringify(result.data)}`)
      if (!result.data || typeof result.data !== 'object' || Array.isArray(result.data)) throw Error('Unexpected settings response')
      const persistent = flatten(result.data.persistent), transient = flatten(result.data.transient)
      const candidates = [...new Set([...Object.keys(flatten(result.data.defaults)), ...Object.keys(persistent), ...Object.keys(transient)])]
        .filter(name => /^[a-zA-Z0-9_.-]{1,255}$/.test(name))
      const definitions = {}
      for (let i = 0; i < candidates.length; i += 40) {
        const described = await api(`/api/clusters/${encodeURIComponent(cluster)}/operations`, {...request('POST', {action:'cluster_settings_describe', body:{names:candidates.slice(i,i+40)}}), headers:{'X-Cerebro-Profile':profile}})
        if (id !== sequence.current) return
        if (described.status >= 400) throw Error(`Cannot determine dynamic settings (HTTP ${described.status}). The Describe Cluster Settings API requires OpenSearch 3.10+ and cluster:monitor/settings/describe permission.`)
        if (!described.data?.settings || typeof described.data.settings !== 'object' || Array.isArray(described.data.settings)) throw Error('Unexpected Describe Cluster Settings response; dynamic settings cannot be verified.')
        Object.assign(definitions, described.data.settings)
      }
      if (id !== sequence.current) return
      setSettings({persistent, transient, definitions})
      setKey(''); setValue('')
    } catch (e) {if (id === sequence.current) {setSettings(null);setError(e.message)}}
    finally {if (id === sequence.current) setBusy(false)}
  }
  useEffect(() => {load(); return () => {sequence.current++}}, [cluster, profile])
  const names = settings ? Object.keys(settings.definitions).filter(name => settings.definitions[name]?.dynamic === true).sort() : []
  function choose(name) {
    const v = settings.transient[name] ?? settings.persistent[name] ?? settings.definitions[name]?.default
    setKey(name); setValue(v == null ? '' : typeof v === 'object' ? '' : String(v)); setNotice(''); setError('')
  }
  async function apply(reset = false) {
    const name = key.trim()
    if (!name || !names.includes(name)) {setError('Select a verified dynamic setting from the list.');return}
    if (!reset && !value.trim()) {setError('Enter a value. Use Reset to remove an override.');return}
    if (!window.confirm(`${reset ? 'Reset' : 'Update'} ${scope} setting ${name}${reset ? '' : ` to ${value}`} on ${cluster}?`)) return
    setBusy(true);setError('');setNotice('')
    try {
      const result = await api(`/api/clusters/${encodeURIComponent(cluster)}/operations`, {...request('POST', {action:'cluster_settings_update', body:{[scope]:{[name]:reset ? null : value}}}), headers:{'X-Cerebro-Profile':profile}})
      if (result.status >= 400) throw Error(`OpenSearch returned HTTP ${result.status}: ${JSON.stringify(result.data)}`)
      if (result.data?.acknowledged !== true) throw Error('OpenSearch did not acknowledge the update. Refresh and inspect the current setting before retrying.')
      setNotice('OpenSearch acknowledged the change.'); await load()
    } catch(e) {setError(`${e.message} The operation outcome may be unknown. Check cluster settings before retrying.`)} finally {setBusy(false)}
  }
  return <><p>Only cluster settings confirmed dynamic by OpenSearch are shown. Edit one value at a time; OpenSearch validates each value. Transient overrides take precedence over persistent values. Writes require ALLOW_WRITES=true.</p>
    {error && <div className="error" role="alert">{error}</div>}{notice && <p role="status">{notice}</p>}
    <div className="operation"><label>Selected setting<input value={key} readOnly placeholder="Select a dynamic setting below" /></label>
      <label>Value<input value={value} onChange={e=>setValue(e.target.value)} placeholder="For example: 30s, 85%, true" /></label>
      <label>Scope<select value={scope} onChange={e=>setScope(e.target.value)}><option value="persistent">Persistent</option><option value="transient">Transient</option></select></label>
      <div><button disabled={busy} onClick={()=>apply(false)}>Update setting</button>{' '}<button disabled={busy} onClick={()=>apply(true)}>Reset override</button>{' '}<button disabled={busy} onClick={load}>Refresh settings</button></div>
    </div><p>Reset removes only the selected scope; other sources may still apply. This list covers settings discoverable from the cluster settings response; filtered or unknown settings are omitted. List or object values require the REST console.</p>
    <label>Filter settings<input value={filter} onChange={e=>setFilter(e.target.value)} placeholder="Filter by name" /></label>
    <div className="scroll"><table><thead><tr><th>Setting</th><th>Transient</th><th>Persistent</th><th>Declared default</th><th>Action</th></tr></thead><tbody>{names.filter(n=>n.toLowerCase().includes(filter.toLowerCase())).map(name=><tr key={name}><td>{name}</td><td>{display(settings.transient[name])}</td><td>{display(settings.persistent[name])}</td><td>{display(settings.definitions[name]?.default)}</td><td><button onClick={()=>choose(name)}>Select</button></td></tr>)}</tbody></table></div>
  </>
}

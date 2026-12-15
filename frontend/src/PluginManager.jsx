import React, { useEffect, useRef, useState } from 'react'

const json = value => JSON.stringify(value, null, 2)

const sections = {
  'Index state management': {
    description: 'Inspect ISM policies and create or update a policy. Existing policies require the sequence number and primary term from the current policy response. Lists show the first page; pagination controls are not available.',
    actions: [
      {id:'ism_list', label:'List policies'},
      {id:'ism_get', label:'Get policy', name:'Policy ID'},
      {id:'ism_save', label:'Create or update policy', name:'Policy ID', write:true, concurrency:'optional', example:{policy:{description:'Example policy', default_state:'active', states:[{name:'active', actions:[], transitions:[]}]}}},
      {id:'ism_delete', label:'Delete policy', name:'Policy ID', write:true},
      {id:'ism_explain', label:'Explain managed index', name:'Index name or alias'},
      {id:'ism_add', label:'Attach policy to index', name:'Index name or alias', write:true, example:{policy_id:'example-policy'}, warning:'An alias may target multiple indexes. ISM policies can delete data; review the policy and targets before proceeding.'},
      {id:'ism_remove', label:'Remove policy from index', name:'Index name or alias', write:true, warning:'An alias may target multiple indexes. Removing a policy changes retention and other automated management.'},
    ],
  },
  'Data streams': {
    description: 'Inspect data streams or create and delete a stream. Deleting a data stream also deletes its backing indexes and their documents.',
    actions: [
      {id:'stream_list', label:'List data streams'},
      {id:'stream_get', label:'Get data stream', name:'Data stream name'},
      {id:'stream_stats', label:'Get data stream statistics', name:'Data stream name'},
      {id:'stream_create', label:'Create data stream', name:'Data stream name', write:true},
      {id:'stream_delete', label:'Delete data stream', name:'Data stream name', write:true, warning:'This deletes its backing indexes and documents and cannot be undone.'},
    ],
  },
  'Ingest pipelines': {
    description: 'Inspect ingest pipelines or create, update and delete a pipeline. Changes can affect documents processed by that pipeline.',
    actions: [
      {id:'pipeline_list', label:'List pipelines'},
      {id:'pipeline_get', label:'Get pipeline', name:'Pipeline ID'},
      {id:'pipeline_save', label:'Create or update pipeline', name:'Pipeline ID', write:true, example:{description:'Example pipeline', processors:[{set:{field:'source_system', value:'example'}}]}},
      {id:'pipeline_delete', label:'Delete pipeline', name:'Pipeline ID', write:true},
    ],
  },
  'Alerting': {
    description: 'Inspect, create, update and delete alerting monitors. The create example is disabled; review queries, triggers and notifications before enabling a monitor. Lists show the first page; pagination controls are not available.',
    actions: [
      {id:'alert_list', label:'List monitors'},
      {id:'alert_get', label:'Get monitor', name:'Monitor ID'},
      {id:'alert_alerts', label:'List alerts'},
      {id:'alert_create', label:'Create monitor', write:true, example:{type:'monitor', name:'example-monitor', monitor_type:'query_level_monitor', enabled:false, schedule:{period:{interval:1,unit:'MINUTES'}}, inputs:[{search:{indices:['example-index'],query:{size:0,query:{match_all:{}}}}}], triggers:[]}},
      {id:'alert_update', label:'Update monitor', name:'Monitor ID', write:true, concurrency:'required', example:{type:'monitor', name:'example-monitor', monitor_type:'query_level_monitor', enabled:false, schedule:{period:{interval:1,unit:'MINUTES'}}, inputs:[{search:{indices:['example-index'],query:{size:0,query:{match_all:{}}}}}], triggers:[]}},
      {id:'alert_delete', label:'Delete monitor', name:'Monitor ID', write:true},
    ],
  },
  'Machine learning': {
    description: 'Inspect ML Commons models and tasks, or deploy and undeploy a model. Deployment can consume node resources and may return an asynchronous task ID; check ML task status. Model registration and deletion are not included. Lists show the first page; pagination controls are not available.',
    actions: [
      {id:'ml_models', label:'List models'},
      {id:'ml_model_get', label:'Get model', name:'Model ID'},
      {id:'ml_tasks', label:'List ML tasks'},
      {id:'ml_task_get', label:'Get ML task', name:'Task ID'},
      {id:'ml_deploy', label:'Deploy model', name:'Model ID', write:true, warning:'Deployment consumes cluster resources and may return an asynchronous task ID.'},
      {id:'ml_undeploy', label:'Undeploy model', name:'Model ID', write:true, warning:'Undeployment can interrupt inference requests using this model.'},
    ],
  },
  'Cross-cluster replication': {
    description: 'Run these operations on the follower cluster. Starting replication creates a follower; a remote cluster connection and appropriate security roles are required.',
    actions: [
      {id:'ccr_stats', label:'Get replication statistics'},
      {id:'ccr_get', label:'Get follower status', name:'Follower index'},
      {id:'ccr_start', label:'Start replication', name:'Follower index', write:true, example:{leader_alias:'remote-cluster',leader_index:'leader-index',use_roles:{leader_cluster_role:'cross_cluster_replication_leader_full_access',follower_cluster_role:'cross_cluster_replication_follower_full_access'}}},
      {id:'ccr_pause', label:'Pause replication', name:'Follower index', write:true, warning:'The follower stops receiving leader changes while paused.'},
      {id:'ccr_resume', label:'Resume replication', name:'Follower index', write:true, warning:'Resume requires the replication state and leader history to remain valid.'},
      {id:'ccr_stop', label:'Stop replication', name:'Follower index', write:true, warning:'Stopping converts the follower into a standard index, which may become writable; replication cannot simply resume.'},
    ],
  },
  'Workload management': {
    description: 'Inspect and manage workload groups. Limits and resiliency mode affect workloads assigned to the group.',
    actions: [
      {id:'workload_list', label:'List workload groups'},
      {id:'workload_get', label:'Get workload group', name:'Workload group name'},
      {id:'workload_stats', label:'Get workload statistics'},
      {id:'workload_create', label:'Create workload group', write:true, example:{name:'example-analytics',resiliency_mode:'monitor',resource_limits:{cpu:0.4,memory:0.2}}},
      {id:'workload_update', label:'Update workload group', name:'Workload group name', write:true, example:{resiliency_mode:'monitor',resource_limits:{cpu:0.4,memory:0.2}}},
      {id:'workload_delete', label:'Delete workload group', name:'Workload group name', write:true},
    ],
  },
}

export default function PluginManager({cluster, profile, tab, api, request}) {
  const section = sections[tab]
  const [action, setAction] = useState(() => section?.actions[0]?.id || '')
  const [name, setName] = useState('')
  const [body, setBody] = useState('')
  const [sequence, setSequence] = useState('')
  const [primaryTerm, setPrimaryTerm] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [result, setResult] = useState(null)
  const generation = useRef(0)
  const pending = useRef(false)
  const spec = section?.actions.find(item => item.id === action) || section?.actions[0]

  useEffect(() => {
    generation.current++
    pending.current = false
    setAction(sections[tab]?.actions[0]?.id || '')
    setName(''); setBody(''); setSequence(''); setPrimaryTerm('')
    setBusy(false); setError(''); setResult(null)
    return () => { generation.current++ }
  }, [tab, cluster, profile])

  function reset() {
    generation.current++
    setError(''); setResult(null)
  }

  function chooseAction(value) {
    reset()
    const next = section.actions.find(item => item.id === value)
    setAction(value); setName(''); setSequence(''); setPrimaryTerm('')
    setBody(next?.example ? json(next.example) : '')
  }

  async function submit(event) {
    event.preventDefault()
    if (!spec || pending.current) return
    const resource = name.trim()
    if (spec.name && (!/^[a-zA-Z0-9_.-]{1,255}$/.test(resource) || ['.', '..', '_all'].includes(resource))) {
      setError('Enter one resource name or ID containing letters, numbers, dots, underscores or hyphens.')
      return
    }
    let payload = {}
    if (spec.example) {
      try {
        payload = JSON.parse(body)
        if (!payload || Array.isArray(payload) || typeof payload !== 'object') throw new Error('Body must be a JSON object.')
      } catch (err) {
        setError(`Invalid JSON: ${err.message}`)
        return
      }
    }
    const params = {action:spec.id, name:spec.name ? resource : '', body:payload}
    if (spec.concurrency) {
      if (spec.concurrency === 'required' && (sequence === '' || primaryTerm === '')) {
        setError('Provide the current sequence number and primary term before updating the monitor.')
        return
      }
      if ((sequence === '') !== (primaryTerm === '')) {
        setError('Provide both the sequence number and primary term, or leave both empty for a new policy.')
        return
      }
      if (sequence !== '') {
        const seq = Number(sequence), term = Number(primaryTerm)
        if (!Number.isSafeInteger(seq) || seq < 0 || !Number.isSafeInteger(term) || term < 1) {
          setError('Sequence number must be non-negative and primary term must be at least 1.')
          return
        }
        params.seq_no = seq
        params.primary_term = term
      }
    }
    if (spec.write) {
      let target = spec.name ? ` ${resource}` : ''
      if (spec.id === 'workload_create' || spec.id === 'alert_create') target = ` ${typeof payload.name === 'string' ? payload.name : '(unnamed)'}`
      const warning = spec.warning || (spec.id.endsWith('_delete') ? 'Deletion cannot be undone.' : 'This changes cluster configuration or data.')
      if (!window.confirm(`${spec.label}${target} on cluster ${cluster}? ${warning}`)) return
    }
    const current = ++generation.current
    pending.current = true
    setBusy(true); setError(''); setResult(null)
    try {
      const data = await api(`/api/clusters/${encodeURIComponent(cluster)}/plugin-operations`, {
        ...request('POST', params), headers:{'X-Cerebro-Profile':profile},
      })
      if (current === generation.current) setResult(data)
    } catch (err) {
      if (current === generation.current) setError(spec.write ? `${err.message} The operation outcome may be unknown. Check cluster state before retrying.` : err.message)
    } finally {
      if (current === generation.current) { pending.current = false; setBusy(false) }
    }
  }

  if (!section || !spec) return <div className="error" role="alert">Unknown management page.</div>
  return <>
    <p>{section.description}</p>
    <p>Operations require the relevant OpenSearch plugin and account permissions. Writes require server-side opt-in. Submitted operations can continue after leaving this page.</p>
    <form className="operation" onSubmit={submit} autoComplete="off">
      <label>Operation<select disabled={busy} value={spec.id} onChange={event => chooseAction(event.target.value)}>{section.actions.map(item => <option key={item.id} value={item.id}>{item.label}</option>)}</select></label>
      {spec.name && <label>{spec.name}<input disabled={busy} required value={name} onChange={event => {reset();setName(event.target.value)}} /></label>}
      {spec.concurrency && <><p>{spec.concurrency === 'optional' ? 'Leave both fields empty to create. For updates, enter the current policy sequence number and primary term.' : 'Enter the current monitor sequence number and primary term to prevent overwriting concurrent changes.'}</p><label>Sequence number<input type="number" min="0" step="1" disabled={busy} required={spec.concurrency === 'required'} value={sequence} onChange={event => {reset();setSequence(event.target.value)}} /></label><label>Primary term<input type="number" min="1" step="1" disabled={busy} required={spec.concurrency === 'required'} value={primaryTerm} onChange={event => {reset();setPrimaryTerm(event.target.value)}} /></label></>}
      {spec.example && <label>JSON body<textarea disabled={busy} spellCheck="false" value={body} onChange={event => {reset();setBody(event.target.value)}} /></label>}
      {spec.warning && <div className="error" role="note">{spec.warning}</div>}
      <button disabled={busy || !cluster}>{busy ? 'Sending…' : 'Run operation'}</button>
    </form>
    {error && <div className="error" role="alert">{error}</div>}
    <h2>Response {result && `· HTTP ${result.status}`}</h2>
    {result?.status >= 400 && <div className="error" role="alert">OpenSearch returned HTTP {result.status}. Check plugin availability, permissions and the response.</div>}
    {result?.data?.failures === true && <div className="error" role="alert">OpenSearch reported one or more failures. Review failed_indices in the response.</div>}
    <pre>{result ? JSON.stringify(result.data, null, 2) : 'No request sent yet.'}</pre>
  </>
}

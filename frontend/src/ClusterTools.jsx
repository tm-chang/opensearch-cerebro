import React, { useEffect, useRef, useState } from 'react'
import './ClusterTools.css'

export function ShardPlacement({overview}) {
  const shardsResult = overview?.shards
  const nodesResult = overview?.nodes
  if (!shardsResult) return <p>Loading shard placement…</p>
  if (shardsResult.status >= 400) return <><div className="error" role="alert">OpenSearch could not load shards (HTTP {shardsResult.status}).</div><pre>{JSON.stringify(shardsResult.data, null, 2)}</pre></>
  if (!Array.isArray(shardsResult.data)) return <div className="error" role="alert">Unexpected shard response; placement is unavailable.</div>
  const nodes = Array.isArray(nodesResult?.data) && nodesResult.status < 400 ? nodesResult.data : []
  const groups = new Map()
  const keyFor = (name, ip) => JSON.stringify([name || '', ip || ''])
  for (const node of nodes) {
    if (!node.name) continue
    const key = keyFor(node.name, node.ip)
    if (!groups.has(key)) groups.set(key, {name:node.name, ip:node.ip || '', shards:[], nodes:0})
    groups.get(key).nodes++
  }
  for (const shard of shardsResult.data) {
    const assigned = shard.state === 'UNASSIGNED' || shard.node === '-' ? '' : shard.node && String(shard.node).trim()
    const ip = assigned && shard.ip && shard.ip !== '-' ? String(shard.ip).trim() : ''
    const key = keyFor(assigned, ip)
    if (!groups.has(key)) groups.set(key, {name:assigned || '', ip:ip || '', shards:[], nodes:0})
    groups.get(key).shards.push(shard)
  }
  if (!shardsResult.data.length && !groups.size) return <p>No shards or nodes returned.</p>
  return <>
    <p>Shard placement by node name and IP. P is primary; R is replica. CAT responses do not uniquely identify nodes with the same name and IP.</p>
    {(!nodesResult || nodesResult.status >= 400 || !Array.isArray(nodesResult.data)) && <div className="error" role="alert">Node information is unavailable. Shards are grouped by the node names returned with each shard.</div>}
    {Array.from(groups.entries()).sort(([,a],[,b]) => !a.name ? 1 : !b.name ? -1 : a.name.localeCompare(b.name) || a.ip.localeCompare(b.ip)).map(([key, group]) => {
      const {name:node, ip, shards} = group
      const indexes = new Map()
      for (const shard of shards) {
        const index = shard.index || '(index not reported)'
        if (!indexes.has(index)) indexes.set(index, [])
        indexes.get(index).push(shard)
      }
      return <section className="placement-node" key={key}>
        <h2>{node ? `${node} · ${ip || 'IP not reported'}` : 'Unassigned / node not reported'}</h2>
        {group.nodes > 1 && <div className="error" role="alert">Multiple nodes share this name and IP; placement cannot distinguish them.</div>}
        {!shards.length && <p>No shards reported on this node.</p>}
        {Array.from(indexes.entries()).sort(([a],[b]) => a.localeCompare(b)).map(([index, entries]) => <div className="placement-index" key={index}>
          <strong>{index}</strong>
          <div className="placement-shards">{entries.map((shard, i) => <div className="placement-shard" key={`${shard.shard}-${shard.prirep}-${i}`}>
            <span>Shard {shard.shard ?? 'unknown'} · {shard.prirep === 'p' ? 'Primary (P)' : shard.prirep === 'r' ? 'Replica (R)' : `Type ${shard.prirep || 'unknown'}`}</span>
            <span>State: {shard.state || 'unknown'}</span>
            {shard['unassigned.reason'] && <span>Reason: {shard['unassigned.reason']}</span>}
          </div>)}</div>
        </div>)}
      </section>
    })}
  </>
}

export function TaskManager({cluster, profile, api, request}) {
  const [result, setResult] = useState(null)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState(null)
  const [loading, setLoading] = useState(false)
  const [canceling, setCanceling] = useState(null)
  const [taskId, setTaskId] = useState('')
  const [detail, setDetail] = useState(null)
  const [detailError, setDetailError] = useState('')
  const [detailLoading, setDetailLoading] = useState(false)
  const generation = useRef(0)
  const detailGeneration = useRef(0)
  useEffect(() => () => { generation.current++; detailGeneration.current++ }, [])

  async function refresh() {
    const current = ++generation.current
    setLoading(true); setResult(null); setError(''); setNotice(null)
    try {
      const data = await api(`/api/clusters/${encodeURIComponent(cluster)}/diagnostics`, {
        ...request('POST', {action:'tasks', body:{}}), headers:{'X-Cerebro-Profile':profile}
      })
      if (generation.current === current) setResult(data)
    } catch (err) {
      if (generation.current === current) { setResult(null); setError(err.message) }
    } finally {
      if (generation.current === current) setLoading(false)
    }
  }
  async function cancel(taskId) {
    if (!window.confirm(`Request cancellation of task ${taskId} on ${cluster}? The operation may already have changed data.`)) return
    const current = ++generation.current
    setCanceling(taskId); setError(''); setNotice(null)
    try {
      const data = await api(`/api/clusters/${encodeURIComponent(cluster)}/operations`, {
        ...request('POST', {action:'task_cancel', name:taskId}), headers:{'X-Cerebro-Profile':profile}
      })
      if (generation.current === current) setNotice(data)
    } catch (err) {
      if (generation.current === current) setError(err.message)
    } finally {
      if (generation.current === current) setCanceling(null)
    }
  }
  async function getTask(event) {
    event.preventDefault()
    if (!/^[a-zA-Z0-9_-]+:[0-9]+$/.test(taskId)) {
      setDetailError('Enter a node-qualified task ID, for example nodeId:123.')
      return
    }
    const current = ++detailGeneration.current
    setDetail(null); setDetailError(''); setDetailLoading(true)
    try {
      const data = await api(`/api/clusters/${encodeURIComponent(cluster)}/diagnostics`, {
        ...request('POST', {action:'task_get', body:{task_id:taskId}}), headers:{'X-Cerebro-Profile':profile}
      })
      if (detailGeneration.current === current) setDetail(data)
    } catch (err) {
      if (detailGeneration.current === current) setDetailError(err.message)
    } finally {
      if (detailGeneration.current === current) setDetailLoading(false)
    }
  }
  useEffect(() => {
    setCanceling(null); setTaskId(''); setDetail(null); setDetailError(''); setDetailLoading(false); refresh()
    return () => { generation.current++; detailGeneration.current++ }
  }, [cluster, profile])

  const nodeEntries = result?.data?.nodes
  const validNodes = nodeEntries && typeof nodeEntries === 'object' && !Array.isArray(nodeEntries)
  const tasks = validNodes ? Object.entries(nodeEntries).flatMap(([nodeId,node]) => {
    const entries = node?.tasks && typeof node.tasks === 'object' ? Object.entries(node.tasks) : []
    return entries.map(([id,task]) => ({id, nodeId, nodeName:node?.name || nodeId, task}))
  }) : []
  return <>
    <p>View currently reported tasks. Cancellation is a request and does not guarantee immediate termination. Writes must be enabled.</p>
    <button onClick={refresh} disabled={loading || canceling !== null}>{loading ? 'Loading…' : 'Refresh tasks'}</button>
    {error && <div className="error" role="alert">{error}</div>}
    {notice && <><h2>Cancellation response · HTTP {notice.status}</h2>{notice.status >= 400 && <div className="error" role="alert">OpenSearch did not accept the cancellation.</div>}<pre>{JSON.stringify(notice.data,null,2)}</pre></>}
    {result?.status >= 400 && <><div className="error" role="alert">OpenSearch could not list tasks (HTTP {result.status}).</div><pre>{JSON.stringify(result.data,null,2)}</pre></>}
    {result && result.status < 400 && !validNodes && <div className="error" role="alert">Unexpected tasks response; the task list is unavailable.</div>}
    {result && result.status < 400 && validNodes && <div className="scroll"><table><thead><tr><th>Task</th><th>Node</th><th>Action</th><th>Description</th><th>Running time</th><th>Cancellable</th><th>Action</th></tr></thead><tbody>{tasks.map(({id,nodeId,nodeName,task}) => <tr key={`${nodeId}:${id}`}>
      <td>{id}</td><td>{nodeName}</td><td>{task?.action || '—'}</td><td className="task-description">{task?.description || '—'}</td><td>{task?.running_time || (task?.running_time_in_nanos != null ? `${task.running_time_in_nanos} ns` : '—')}</td><td>{task?.cancellable === true ? 'Yes' : 'No / not reported'}</td><td>{task?.cancellable === true && <button onClick={() => cancel(id)} disabled={loading || canceling !== null}>{canceling === id ? 'Sending…' : 'Cancel task'}</button>}</td>
    </tr>)}</tbody></table>{!tasks.length && <p>No tasks returned.</p>}</div>}
    {(result?.data?._nodes?.failed > 0 || result?.data?.node_failures?.length > 0 || result?.data?.task_failures?.length > 0) && <><div className="error" role="alert">Some nodes or tasks failed. Results may be incomplete.</div><pre>{JSON.stringify({node_failures:result.data.node_failures,task_failures:result.data.task_failures},null,2)}</pre></>}
    <h2>Get task status</h2>
    <p>Use the node-qualified task ID returned by an asynchronous request to inspect its completion status and result.</p>
    <form onSubmit={getTask} className="operation"><label>Task ID<input value={taskId} placeholder="nodeId:123" onChange={event => { detailGeneration.current++; setTaskId(event.target.value); setDetail(null); setDetailError(''); setDetailLoading(false) }} required /></label><button disabled={detailLoading}>{detailLoading ? 'Loading…' : 'Get task status'}</button></form>
    {detailError && <div className="error" role="alert">{detailError}</div>}
    {detail && <><h2>Task status · HTTP {detail.status}</h2>{detail.status >= 400 && <div className="error" role="alert">OpenSearch could not retrieve this task.</div>}<pre>{JSON.stringify(detail.data,null,2)}</pre></>}
  </>
}

import React, { useEffect, useRef, useState } from 'react'

export default function ShardRelocation({cluster, profile, api, request, initialMove}) {
  const [index, setIndex] = useState(initialMove?.index ?? '')
  const [shard, setShard] = useState(initialMove?.shard == null ? '' : String(initialMove.shard))
  const [fromNode, setFromNode] = useState(initialMove?.from_node ?? '')
  const [toNode, setToNode] = useState(initialMove?.to_node ?? '')
  const [preview, setPreview] = useState(null)
  const [token, setToken] = useState(null)
  const [expiresIn, setExpiresIn] = useState(null)
  const [applyResult, setApplyResult] = useState(null)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState('')
  const [unknownOutcome, setUnknownOutcome] = useState(false)
  const generation = useRef(0)
  const pending = useRef(false)
  const expiresAt = useRef(0)

  useEffect(() => () => { generation.current++ }, [])
  useEffect(() => {
    if (!token || !expiresIn) return undefined
    const timeout = setTimeout(() => {
      setToken(null)
      expiresAt.current = 0
    }, expiresIn * 1000)
    return () => clearTimeout(timeout)
  }, [token, expiresIn])

  function edit(setter, value) {
    if (pending.current) return
    generation.current++
    setter(value)
    setPreview(null)
    setToken(null)
    setExpiresIn(null)
    setApplyResult(null)
    setError('')
    setUnknownOutcome(false)
    expiresAt.current = 0
  }

  async function runPreview(event) {
    event.preventDefault()
    if (pending.current) return
    const indexName = index.trim()
    const source = fromNode.trim()
    const destination = toNode.trim()
    const shardNumber = Number(shard)
    if (!indexName || shard === '' || !Number.isSafeInteger(shardNumber) || shardNumber < 0 || !source || !destination || source === destination) {
      setError('Enter an index, a non-negative shard number, and different source and destination nodes.')
      return
    }
    const current = ++generation.current
    pending.current = true
    setBusy('preview')
    setPreview(null)
    setToken(null)
    setExpiresIn(null)
    setApplyResult(null)
    setError('')
    setUnknownOutcome(false)
    expiresAt.current = 0
    try {
      const data = await api(`/api/clusters/${encodeURIComponent(cluster)}/shard-relocation/preview`, {
        ...request('POST', {index:indexName, shard:shardNumber, from_node:source, to_node:destination}),
        headers: {'X-Cerebro-Profile':profile}
      })
      if (current !== generation.current) return
      setPreview(data.result)
      if (data.preview_token && Number.isFinite(data.expires_in_seconds) && data.expires_in_seconds > 0) {
        setToken(data.preview_token)
        setExpiresIn(data.expires_in_seconds)
        expiresAt.current = Date.now() + data.expires_in_seconds * 1000
      }
    } catch (err) {
      if (current === generation.current) setError(err.message)
    } finally {
      if (current === generation.current) { pending.current = false; setBusy('') }
    }
  }

  async function apply() {
    if (pending.current || !token) return
    if (!expiresAt.current || Date.now() >= expiresAt.current) {
      setToken(null)
      setError('The preview expired. Run a new preview before applying.')
      return
    }
    if (!window.confirm(`Move shard ${shard} of index "${index.trim()}" on cluster "${cluster}" from "${fromNode.trim()}" to "${toNode.trim()}"? Cluster state may have changed since the preview.`)) return
    const current = ++generation.current
    const submittedToken = token
    pending.current = true
    setBusy('apply')
    setToken(null)
    setExpiresIn(null)
    expiresAt.current = 0
    setApplyResult(null)
    setError('')
    setUnknownOutcome(false)
    try {
      const data = await api(`/api/clusters/${encodeURIComponent(cluster)}/shard-relocation/apply`, {
        ...request('POST', {preview_token:submittedToken}),
        headers: {'X-Cerebro-Profile':profile}
      })
      if (current === generation.current) setApplyResult(data)
    } catch (err) {
      if (current === generation.current) {
        setError(err.message)
        setUnknownOutcome(true)
      }
    } finally {
      if (current === generation.current) { pending.current = false; setBusy('') }
    }
  }

  return <>
    <p>Only STARTED shards can move. Prefer unique node IDs to names. The cluster may change after preview. A move uses network and disk resources, and automatic rebalancing may move shards again. Inspect the result and cluster health before proceeding.</p>
    <p>Applying a move requires the server administrator to enable <code>ALLOW_SHARD_RELOCATION</code>. A preview does not move a shard.</p>
    <form onSubmit={runPreview} className="operation">
      <label>Index<input required disabled={!!busy} value={index} onChange={e=>edit(setIndex,e.target.value)} /></label>
      <label>Shard number<input required disabled={!!busy} type="number" min="0" step="1" value={shard} onChange={e=>edit(setShard,e.target.value)} /></label>
      <label>Source node name or ID<input required disabled={!!busy} value={fromNode} onChange={e=>edit(setFromNode,e.target.value)} /></label>
      <label>Destination node name or ID<input required disabled={!!busy} value={toNode} onChange={e=>edit(setToNode,e.target.value)} /></label>
      <button disabled={!!busy || !cluster}>{busy === 'preview' ? 'Previewing…' : 'Preview move'}</button>
    </form>
    {error && <div className="error" role="alert">{error}</div>}
    {unknownOutcome && <div className="error" role="alert">The request outcome may be unknown. Check cluster state before retrying. A new preview is required.</div>}
    {preview && <><h2>Preview · OpenSearch HTTP {preview.status}</h2>
      {preview.status >= 400 && <div className="error" role="alert">OpenSearch did not accept the preview.</div>}
      {!token && <p>No valid approval token is available. Review the explanation or run a new preview.</p>}
      {token && <p>Preview is valid for up to {expiresIn} seconds. Review the explanation before applying.</p>}
      <pre>{JSON.stringify(preview.data,null,2)}</pre>
      <button type="button" disabled={!token || !!busy} onClick={apply}>{busy === 'apply' ? 'Applying…' : 'Apply shard move'}</button>
    </>}
    {applyResult && <><h2>Apply response · OpenSearch HTTP {applyResult.status}</h2>
      {applyResult.status >= 400 && <div className="error" role="alert">OpenSearch did not accept the move. Inspect the response and cluster state.</div>}
      <pre>{JSON.stringify(applyResult.data,null,2)}</pre>
      <p>Check shard placement and cluster health to monitor the move.</p>
    </>}
  </>
}

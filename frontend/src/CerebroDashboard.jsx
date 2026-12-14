import React, { useEffect, useRef, useState } from 'react'
import './CerebroDashboard.css'

const NA = '—'

function ipAddress(value) {
  if (typeof value !== 'string') return ''
  let ip = value.trim()
  if (!ip || ip === '-') return ''
  if (ip.includes('/')) ip = ip.slice(ip.lastIndexOf('/') + 1)
  const bracket = ip.match(/^\[([^\]]+)\](?::\d+)?$/)
  if (bracket) return bracket[1].toLowerCase()
  if (/^\d{1,3}(?:\.\d{1,3}){3}:\d+$/.test(ip)) return ip.replace(/:\d+$/, '')
  return ip.toLowerCase()
}

function numeric(value) {
  if (value == null || value === '' || value === '-') return null
  const n = Number(value)
  return Number.isFinite(n) && n >= 0 ? n : null
}

function percent(value, maximum = 100) {
  const n = numeric(value)
  return n === null || n > maximum ? NA : `${n}%`
}

function bytes(value) {
  const n = numeric(value)
  if (n === null) return NA
  if (n < 1024) return `${n} B`
  const units = ['KiB', 'MiB', 'GiB', 'TiB', 'PiB']
  let size = n / 1024, unit = 0
  while (size >= 1024 && unit < units.length - 1) { size /= 1024; unit++ }
  return `${size.toFixed(size < 10 ? 1 : 0)} ${units[unit]}`
}

function diskInfo(node) {
  const total = numeric(node?.fs?.total?.total_in_bytes)
  const free = numeric(node?.fs?.total?.free_in_bytes)
  if (total === null || free === null || total === 0 || free > total) return NA
  const used = total - free
  return `${Math.round(used / total * 100)}% · ${bytes(used)} / ${bytes(total)}`
}

function valueOrDash(value) {
  return value === null || value === undefined || value === '' || value === '-' ? NA : String(value)
}

function resultError(label, result) {
  if (!result) return `${label} is unavailable.`
  if (result.status >= 400) {
    const detail = result.status === 502 && typeof result.data?.error === 'string' ? ` ${result.data.error}` : ''
    return `${label} returned HTTP ${result.status}.${detail}`
  }
  return null
}

function shardsByIndex(shards) {
  const groups = new Map()
  for (const shard of shards) {
    const index = shard?.index || '(index not reported)'
    if (!groups.has(index)) groups.set(index, [])
    groups.get(index).push(shard)
  }
  return groups
}

/** Build rows without assigning a shard to an ambiguous node. */
export function buildDashboard(overview) {
  const stats = overview?.node_stats?.status < 400 && overview?.node_stats?.data?.nodes && typeof overview.node_stats.data.nodes === 'object' && !Array.isArray(overview.node_stats.data.nodes)
    ? overview.node_stats.data.nodes : {}
  const catNodes = overview?.nodes?.status < 400 && Array.isArray(overview.nodes.data) ? overview.nodes.data : []
  const catIndices = overview?.indices?.status < 400 && Array.isArray(overview.indices.data) ? overview.indices.data : []
  const shards = overview?.shards?.status < 400 && Array.isArray(overview.shards.data) ? overview.shards.data : []
  const rows = Object.entries(stats).map(([id, data]) => ({key:`stats:${id}`, id, name:data?.name || '', ip:ipAddress(data?.ip), rawIp:data?.ip, data, shards:[]}))
  // CAT adds nodes absent from node statistics, but never collapses duplicate identities.
  const statsByIdentity = new Map()
  for (const row of rows) {
    if (!row.name || !row.ip) continue
    const key = JSON.stringify([row.name, row.ip])
    if (!statsByIdentity.has(key)) statsByIdentity.set(key, [])
    statsByIdentity.get(key).push(row)
  }
  const catByIdentity = new Map()
  for (const node of catNodes) {
    const name = typeof node?.name === 'string' ? node.name : ''
    const ip = ipAddress(node?.ip)
    const key = JSON.stringify([name,ip])
    if (!catByIdentity.has(key)) catByIdentity.set(key, [])
    catByIdentity.get(key).push(node)
  }
  let catCounter = 0
  for (const [identity, catGroup] of catByIdentity) {
    const matches = statsByIdentity.get(identity) || []
    if (matches.length === 1 && catGroup.length === 1) {
      matches[0].cat = catGroup[0]
    } else {
      // If one side contains duplicate identifiers, keep the duplicates visible and
      // leave their shard ownership unresolved rather than assigning by guess.
      for (const match of matches) match.ambiguous = true
      for (const cat of catGroup.slice(matches.length)) {
        rows.push({key:`cat:${catCounter++}`, name:cat?.name || '', ip:ipAddress(cat?.ip), rawIp:cat?.ip, cat, shards:[], ambiguous: matches.length > 0 || catGroup.length > 1})
      }
    }
  }
  const identityRows = new Map()
  for (const row of rows) {
    if (!row.name || !row.ip) continue
    const key = JSON.stringify([row.name,row.ip])
    if (!identityRows.has(key)) identityRows.set(key, [])
    identityRows.get(key).push(row)
  }
  const unassigned = [], unmatched = []
  for (const shard of shards) {
    const node = typeof shard?.node === 'string' ? shard.node.trim() : ''
    if (shard?.state === 'UNASSIGNED') {
      unassigned.push(shard)
      continue
    }
    if (!node || node === '-') {
      unmatched.push(shard)
      continue
    }
    const ip = ipAddress(shard?.ip)
    const possible = ip ? identityRows.get(JSON.stringify([node,ip])) || [] : []
    if (possible.length === 1 && !possible[0].ambiguous) possible[0].shards.push(shard)
    else unmatched.push(shard)
  }
  const indexMap = new Map()
  for (const item of catIndices) if (typeof item?.index === 'string' && item.index) indexMap.set(item.index,item)
  for (const shard of shards) {
    const name = typeof shard?.index === 'string' && shard.index ? shard.index : '(index not reported)'
    if (!indexMap.has(name)) indexMap.set(name,{index:name})
  }
  for (const row of rows) row.byIndex = shardsByIndex(row.shards)
  return {rows, indexes:[...indexMap.values()].sort((a,b)=>a.index.localeCompare(b.index)), unassigned, unmatched, unassignedByIndex:shardsByIndex(unassigned), unmatchedByIndex:shardsByIndex(unmatched)}
}

function Metric({label, value, title}) {
  return <div className="cerebro-metric" title={title}><span>{label}</span><strong>{value}</strong></div>
}

function NodeCell({node}) {
  const stats = node.data || {}
  const load = stats.os?.cpu?.load_average || {}
  const loadValues = ['1m','5m','15m'].map(key => {
    const n = numeric(load[key])
    return n === null ? NA : n.toFixed(2)
  })
  const role = Array.isArray(stats.roles) ? stats.roles.join(', ') : node.cat?.['node.roles'] || node.cat?.['node.role']
  return <div className="cerebro-node">
    <strong className="cerebro-node-name">{node.name || 'Node name not reported'}</strong>
    <div className="cerebro-node-meta">{node.ip || NA}{node.id ? ` · ${node.id}` : ''}</div>
    <div className="cerebro-node-meta">Roles: {valueOrDash(role)}</div>
    {node.ambiguous && <div className="cerebro-inline-warning">Node identity is ambiguous</div>}
    <div className="cerebro-metrics">
      <Metric label="Process CPU" value={percent(stats.process?.cpu?.percent, Infinity)} title="OpenSearch process CPU usage"/>
      <Metric label="System CPU" value={percent(stats.os?.cpu?.percent)} title="System CPU usage"/>
      <Metric label="Load 1 / 5 / 15m" value={loadValues.join(' / ')} title="System load average; not a percentage"/>
      <Metric label="Memory" value={percent(stats.os?.mem?.used_percent)} title="Physical memory used"/>
      <Metric label="Heap" value={percent(stats.jvm?.mem?.heap_used_percent)} title="JVM heap used"/>
      <Metric label="Disk" value={diskInfo(stats)} title="Filesystem used = total minus free"/>
    </div>
  </div>
}

export function shardMoveTargets(overview, dashboard, source, shard) {
  const validId = value => typeof value === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(value) && !['_all', '_local'].includes(value)
  const validIndex = typeof shard?.index === 'string' && /^[a-zA-Z0-9.][a-zA-Z0-9_.-]{0,254}$/.test(shard.index) && !['.', '..'].includes(shard.index)
  const validShard = /^(0|[1-9][0-9]*)$/.test(String(shard?.shard ?? '')) && Number.isSafeInteger(Number(shard.shard))
  const ready = overview?.node_stats?.status === 200 && overview.node_stats.data?._nodes?.failed === 0 && overview?.nodes?.status === 200 && Array.isArray(overview.nodes.data) && overview?.shards?.status === 200 && Array.isArray(overview.shards.data)
  if (!ready || !validIndex || !validShard || !['p','r'].includes(shard?.prirep) || shard?.state !== 'STARTED' || !validId(source?.id) || !source.cat || source.ambiguous || !source.shards?.includes(shard)) return []
  if (dashboard.unmatched.some(item => item?.index === shard.index && String(item?.shard) === String(shard.shard))) return []
  const identities = new Map()
  for (const row of dashboard.rows) {
    const key = JSON.stringify([row.name, row.ip])
    identities.set(key, (identities.get(key) || 0) + 1)
  }
  return dashboard.rows.filter(row => validId(row.id) && row.id !== source.id && row.cat && !row.ambiguous && row.name && row.ip && identities.get(JSON.stringify([row.name,row.ip])) === 1 && !row.shards.some(item => item?.index === shard.index && String(item?.shard) === String(shard.shard)))
}

function ShardCell({shards = [], showLocation = false, sourceNode, onOpenMove}) {
  if (!shards.length) return <span className="cerebro-empty">{NA}</span>
  return <div className="cerebro-shards">{shards.map((shard,position) => {
    const state = String(shard.state || 'unknown')
    const type = shard.prirep === 'p' ? 'Primary' : shard.prirep === 'r' ? 'Replica' : 'Unknown type'
    const style = state === 'STARTED' ? 'started' : state === 'UNASSIGNED' ? 'unassigned' : state === 'RELOCATING' || state === 'INITIALIZING' ? 'moving' : 'unknown'
    const movable = onOpenMove && sourceNode?.id && !sourceNode.ambiguous && shard.state === 'STARTED' && ['p','r'].includes(shard.prirep)
    const contents = <><b>{shard.prirep === 'p' ? 'P' : shard.prirep === 'r' ? 'R' : '?'}</b> {valueOrDash(shard.shard)} <small>{state}{showLocation ? ` · ${valueOrDash(shard.node)} / ${valueOrDash(shard.ip)}` : ''}</small></>
    if (movable) return <button type="button" className={`cerebro-shard cerebro-shard--${style} cerebro-shard--action`} key={position} aria-label={`Shard ${valueOrDash(shard.shard)}, ${type}, ${state}. Open move menu.`} aria-haspopup="menu" onClick={event => onOpenMove(event,shard,sourceNode)} onContextMenu={event => {event.preventDefault();onOpenMove(event,shard,sourceNode)}} title={`Shard ${valueOrDash(shard.shard)} · ${type} · ${state}. Right-click or activate to select a destination.`}>{contents}</button>
    return <span className={`cerebro-shard cerebro-shard--${style}`} key={position} title={`Shard ${valueOrDash(shard.shard)} · ${type} · ${state}`}>
      {contents}
    </span>
  })}</div>
}

export default function CerebroDashboard({overview, onMoveShard}) {
  const [filter, setFilter] = useState('')
  const [page, setPage] = useState(0)
  const [menu, setMenu] = useState(null)
  const menuRef = useRef(null)
  const triggerRef = useRef(null)
  useEffect(() => { setMenu(null) }, [overview])
  useEffect(() => {
    if (!menu) return undefined
    const dismiss = event => { if (!menuRef.current?.contains(event.target)) setMenu(null) }
    const escape = event => { if (event.key === 'Escape') { setMenu(null); triggerRef.current?.focus() } }
    const scroll = () => setMenu(null)
    document.addEventListener('pointerdown',dismiss)
    document.addEventListener('keydown',escape)
    window.addEventListener('scroll',scroll,true)
    menuRef.current?.querySelector('button')?.focus()
    return () => { document.removeEventListener('pointerdown',dismiss);document.removeEventListener('keydown',escape);window.removeEventListener('scroll',scroll,true) }
  }, [menu])
  if (!overview) return <p>Loading cluster dashboard…</p>
  const dashboard = buildDashboard(overview)
  const {rows,indexes,unmatched,unassignedByIndex,unmatchedByIndex} = dashboard
  function openMove(event, shard, source) {
    if (typeof onMoveShard !== 'function') return
    const targets = shardMoveTargets(overview, dashboard, source, shard)
    const rect = event.currentTarget.getBoundingClientRect()
    const x = event.type === 'contextmenu' ? event.clientX : rect.left
    const y = event.type === 'contextmenu' ? event.clientY : rect.bottom
    triggerRef.current = event.currentTarget
    const maxHeight = Math.min(450,window.innerHeight * 0.7)
    setMenu({overview, shard, source, targets, x:Math.max(8,Math.min(x,window.innerWidth-310)), y:Math.max(8,Math.min(y,window.innerHeight-maxHeight-8))})
  }
  const matching = indexes.filter(index => index.index.toLowerCase().includes(filter.toLowerCase()))
  const pageSize = 20
  const pages = Math.max(1, Math.ceil(matching.length / pageSize))
  const currentPage = Math.min(page, pages - 1)
  const visibleIndexes = matching.slice(currentPage * pageSize, (currentPage + 1) * pageSize)
  const failures = [resultError('Cluster health',overview.health), resultError('Node statistics',overview.node_stats), resultError('Nodes',overview.nodes), resultError('Indexes',overview.indices), resultError('Shards',overview.shards)].filter(Boolean)
  const stats = overview.node_stats?.data
  const failedNodes = numeric(stats?._nodes?.failed)
  if (failedNodes > 0) failures.push(`Node statistics are incomplete: ${failedNodes} node(s) failed.`)
  if (overview.node_stats?.status < 400 && (!stats?.nodes || typeof stats.nodes !== 'object' || Array.isArray(stats.nodes))) failures.push('Node statistics have an unexpected format.')
  if (overview.shards?.status < 400 && !Array.isArray(overview.shards.data)) failures.push('Shard data have an unexpected format.')
  if (overview.indices?.status < 400 && !Array.isArray(overview.indices.data)) failures.push('Index data have an unexpected format.')
  const health = overview.health?.status < 400 ? overview.health.data : null
  return <section className="cerebro-dashboard">
    <div className="cerebro-summary">
      {[['Cluster',health?.cluster_name],['Health',health?.status],['Nodes',health?.number_of_nodes],['Active shards',health?.active_shards],['Unassigned',health?.unassigned_shards]].map(([label,value]) => <div className="cerebro-summary-item" key={label}><span>{label}</span><strong>{valueOrDash(value)}</strong></div>)}
    </div>
    {failures.length > 0 && <div className="cerebro-errors" role="alert"><strong>Dashboard data may be incomplete</strong><ul>{failures.map((message,index)=><li key={index}>{message}</li>)}</ul></div>}
    {unmatched.length > 0 && <div className="cerebro-errors" role="alert">{unmatched.length} shard row(s) could not be assigned uniquely to a node. They appear in the unmatched row on their respective index pages.</div>}
    <div className="cerebro-dashboard-heading"><div><h2>Node and shard placement</h2><p>Nodes are rows; indexes are columns. P = primary, R = replica. Right-click or activate a STARTED shard to select a destination. Data comes from separate API requests and is not an atomic snapshot. Select Refresh to update.</p></div><div className="cerebro-legend"><span><i className="cerebro-dot cerebro-dot--started"/> Started</span><span><i className="cerebro-dot cerebro-dot--moving"/> Initializing / relocating</span><span><i className="cerebro-dot cerebro-dot--unassigned"/> Unassigned</span></div></div>
    <div className="cerebro-filter"><label>Filter indexes <input value={filter} onChange={event=>{setFilter(event.target.value);setPage(0)}} /></label><span>{matching.length} of {indexes.length} indexes · Page {currentPage+1} / {pages}</span><button disabled={currentPage===0} onClick={()=>setPage(currentPage-1)}>Previous</button><button disabled={currentPage>=pages-1} onClick={()=>setPage(currentPage+1)}>Next</button></div>
    <div className="cerebro-matrix-scroll"><table className="cerebro-matrix"><thead><tr><th className="cerebro-first-col">Node / metrics</th>{visibleIndexes.length === 0 && <th>No matching index or shard data</th>}{visibleIndexes.map(index => <th key={index.index}><div className="cerebro-index-title">{index.index}</div><div className="cerebro-index-info">Health: {valueOrDash(index.health)} · {valueOrDash(index.status)}</div><div className="cerebro-index-info">Docs: {valueOrDash(index['docs.count'])} · Size: {bytes(index['store.size'])}</div><div className="cerebro-index-info">Primary: {valueOrDash(index.pri)} · Replicas: {valueOrDash(index.rep)}</div></th>)}</tr></thead><tbody>
      {rows.map(node => <tr key={node.key}><th scope="row" className="cerebro-first-col"><NodeCell node={node}/></th>{visibleIndexes.map(index=><td key={index.index}><ShardCell shards={node.byIndex.get(index.index)} sourceNode={node} onOpenMove={onMoveShard ? openMove : null}/></td>)}</tr>)}
      <tr className="cerebro-special-row"><th scope="row" className="cerebro-first-col">Unassigned shards</th>{visibleIndexes.map(index=><td key={index.index}><ShardCell shards={unassignedByIndex.get(index.index)}/></td>)}</tr>
      {unmatched.length > 0 && <tr className="cerebro-special-row"><th scope="row" className="cerebro-first-col">Unmatched or ambiguous node</th>{visibleIndexes.map(index=><td key={index.index}><ShardCell shards={unmatchedByIndex.get(index.index)} showLocation/></td>)}</tr>}
    </tbody></table></div>
    {menu && menu.overview === overview && <div ref={menuRef} role="menu" aria-label="Select shard move destination" className="cerebro-move-menu" style={{left:menu.x,top:menu.y}}>
      <strong>Move {menu.shard.prirep === 'p' ? 'primary' : 'replica'} shard {valueOrDash(menu.shard.shard)}</strong>
      <span>{menu.shard.index}</span><span>From: {menu.source.name} ({menu.source.id})</span>
      {menu.targets.length ? <><span>Select destination for preview:</span>{menu.targets.map(target => <button type="button" role="menuitem" key={target.id} onClick={() => {const move={index:menu.shard.index,shard:Number(menu.shard.shard),from_node:menu.source.id,to_node:target.id};setMenu(null);onMoveShard(move)}}>{target.name} · {target.ip} ({target.id})</button>)}</> : <span>No eligible unambiguous destination in the current data. Refresh or check shard ownership and node statistics.</span>}
      <button type="button" role="menuitem" onClick={() => {setMenu(null);triggerRef.current?.focus()}}>Close</button>
    </div>}
  </section>
}

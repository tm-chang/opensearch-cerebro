import React from 'react'
import {buildDashboard} from './CerebroDashboard'

function bytes(value) {
  if (value == null || value === '' || !Number.isFinite(Number(value)) || Number(value) < 0) return '—'
  let n = Number(value), i = 0; const units = ['B','KiB','MiB','GiB','TiB','PiB']
  while (n >= 1024 && i < units.length - 1) {n /= 1024; i++}
  return `${i ? n.toFixed(1) : n} ${units[i]}`
}
function diskUsed(fs) {
  const total = fs?.total_in_bytes, free = fs?.free_in_bytes
  if (total == null || free == null || !Number.isFinite(Number(total)) || !Number.isFinite(Number(free)) || Number(free) < 0 || Number(total) < Number(free)) return null
  return Number(total) - Number(free)
}
export default function NodeInformation({overview}) {
  if (!overview) return <p>Loading node information…</p>
  const stats = overview.node_stats, nodes = overview.nodes
  const rows = buildDashboard(overview).rows
  return <><p>Memory is physical host memory. Disk used is total minus free; available disk is what the OpenSearch process can use. Values are snapshots and may reflect shared filesystems or host resources rather than container limits.</p>
    {(!stats || stats.status >= 400 || !stats.data?.nodes || stats.data?._nodes?.failed > 0) && <div className="error" role="alert">Node statistics are unavailable or incomplete{stats?.status >= 400 ? ` (HTTP ${stats.status})` : ''}. Missing values are shown as —.</div>}
    {nodes?.status >= 400 && <div className="error" role="alert">Node list returned HTTP {nodes.status}.</div>}
    <div className="scroll"><table><thead><tr><th>Node</th><th>IP</th><th>Roles</th><th>CPU</th><th>Memory used</th><th>Memory total</th><th>JVM heap used</th><th>JVM heap max</th><th>Disk used</th><th>Disk total</th><th>Disk available</th></tr></thead><tbody>{rows.map(row=>{const data=row.data || {}, mem=data.os?.mem, heap=data.jvm?.mem, fs=data.fs?.total;return <tr key={row.key}><td>{row.name || '—'}</td><td>{row.ip || '—'}</td><td>{Array.isArray(data.roles) ? data.roles.join(', ') : row.cat?.['node.role'] || '—'}</td><td>{data.os?.cpu?.percent != null ? `${data.os.cpu.percent}%` : '—'}</td><td>{bytes(mem?.used_in_bytes)}</td><td>{bytes(mem?.total_in_bytes)}</td><td>{bytes(heap?.heap_used_in_bytes)}</td><td>{bytes(heap?.heap_max_in_bytes)}</td><td>{bytes(diskUsed(fs))}</td><td>{bytes(fs?.total_in_bytes)}</td><td>{bytes(fs?.available_in_bytes)}</td></tr>})}</tbody></table>{!rows.length && <p>No node information available.</p>}</div>
  </>
}

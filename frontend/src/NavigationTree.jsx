import React, { useEffect, useState } from 'react'
import './NavigationTree.css'

const groups = [
  { id: 'cluster', label: 'Cluster', pages: ['Overview', 'Nodes', 'Shards', 'Shard placement', 'Shard relocation', 'Tasks', 'Cluster diagnostics', 'Cluster settings'] },
  { id: 'indexes', label: 'Indexes', pages: ['Indices', 'Index management', 'Index maintenance', 'Index state management', 'Data streams', 'Aliases', 'Templates', 'Template management', 'Analysis'] },
  { id: 'data', label: 'Data & recovery', pages: ['Ingest pipelines', 'Snapshots', 'Cross-cluster replication'] },
  { id: 'features', label: 'Features', pages: ['Alerting', 'Machine learning', 'Workload management'] },
  { id: 'tools', label: 'Tools', pages: ['REST console', 'Connections'] },
]

function groupFor(tab) {
  return groups.find(group => group.pages.includes(tab))?.id
}

export default function NavigationTree({ tab, onSelect }) {
  const [expanded, setExpanded] = useState(() => new Set(['cluster', groupFor(tab)].filter(Boolean)))

  useEffect(() => {
    const active = groupFor(tab)
    if (active) setExpanded(previous => previous.has(active) ? previous : new Set([...previous, active]))
  }, [tab])

  function toggle(id) {
    setExpanded(previous => {
      const next = new Set(previous)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  return <aside className="navigation-tree" aria-label="Management navigation">
    <div className="navigation-tree__heading">Management</div>
    {groups.map(group => {
      const isOpen = expanded.has(group.id)
      const regionId = `navigation-group-${group.id}`
      return <div className="navigation-tree__group" key={group.id}>
        <button type="button" className="navigation-tree__toggle" aria-expanded={isOpen} aria-controls={regionId} onClick={() => toggle(group.id)}>
          <span aria-hidden="true" className="navigation-tree__chevron">{isOpen ? '▾' : '▸'}</span>{group.label}
        </button>
        <div id={regionId} className="navigation-tree__items" hidden={!isOpen}>
          {group.pages.map(page => <button type="button" key={page} className={`navigation-tree__item${tab === page ? ' navigation-tree__item--active' : ''}`} aria-current={tab === page ? 'page' : undefined} onClick={() => onSelect(page)}>{page}</button>)}
        </div>
      </div>
    })}
  </aside>
}

import assert from 'node:assert/strict'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { ShardPlacement } from '../src/ClusterTools.jsx'

const overview = {
  nodes: {status:200, data:[{name:'node-a',ip:'10.0.0.1'}, {name:'node-a',ip:'10.0.0.2'}, {name:'node-b',ip:'10.0.0.3'}]},
  shards: {status:200, data:[
    {index:'logs', shard:'0', prirep:'p', state:'STARTED', node:'node-a',ip:'10.0.0.1'},
    {index:'logs', shard:'0', prirep:'r', state:'UNASSIGNED', node:'-'},
    {index:'logs', shard:'0', prirep:'r', state:'RELOCATING', node:'node-b',ip:'10.0.0.3'}
  ]}
}
const html = renderToStaticMarkup(<ShardPlacement overview={overview}/>)
for (const text of ['node-a', 'node-b', '10.0.0.1','10.0.0.2','Primary (P)', 'Replica (R)', 'Unassigned / node not reported', 'UNASSIGNED', 'RELOCATING']) assert.ok(html.includes(text), text)
const denied = renderToStaticMarkup(<ShardPlacement overview={{shards:{status:403,data:{error:'denied'}}}}/>)
assert.ok(denied.includes('403'))
assert.ok(!denied.includes('No shards or nodes returned'))
const ambiguous = renderToStaticMarkup(<ShardPlacement overview={{nodes:{status:200,data:[{name:'same',ip:'10.0.0.1'},{name:'same',ip:'10.0.0.1'}]},shards:{status:200,data:[]}}}/>)
assert.ok(ambiguous.includes('Multiple nodes share this name and IP'))
console.log('PASS: placement preserves primary, replicas, relocating, unassigned and errors')

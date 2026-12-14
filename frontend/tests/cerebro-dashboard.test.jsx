import assert from 'node:assert/strict'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import CerebroDashboard from '../src/CerebroDashboard.jsx'

const overview = {
  health:{status:200,data:{cluster_name:'demo',status:'yellow',number_of_nodes:1,active_shards:1,unassigned_shards:1}},
  nodes:{status:200,data:[{name:'node-a',ip:'10.0.0.1'}]},
  indices:{status:200,data:[{index:'logs',health:'yellow',status:'open','docs.count':'5','store.size':'2048',pri:'1',rep:'1'}]},
  shards:{status:200,data:[{index:'logs',shard:'0',prirep:'p',state:'STARTED',node:'node-a',ip:'10.0.0.1'}, {index:'logs',shard:'0',prirep:'r',state:'UNASSIGNED'}]},
  node_stats:{status:200,data:{_nodes:{failed:0},nodes:{idA:{name:'node-a',ip:'10.0.0.1:9300',roles:['data'],os:{cpu:{percent:21,load_average:{'1m':0.5,'5m':0.2,'15m':0.1}},mem:{used_percent:60}},process:{cpu:{percent:12}},jvm:{mem:{heap_used_percent:33}},fs:{total:{total_in_bytes:1000,free_in_bytes:200}}}}}}
}
const html=renderToStaticMarkup(<CerebroDashboard overview={overview}/> )
for (const value of ['demo','node-a','logs','Process CPU','12%','System CPU','21%','0.50 / 0.20 / 0.10','60%','33%','80%','Unassigned shards','STARTED','UNASSIGNED']) assert.ok(html.includes(value),value)
const missing=renderToStaticMarkup(<CerebroDashboard overview={{...overview,node_stats:{status:403,data:{}},shards:{status:502,data:{}}}}/>)
assert.ok(missing.includes('Node statistics returned HTTP 403'))
assert.ok(missing.includes('Shards returned HTTP 502'))
const timeout=renderToStaticMarkup(<CerebroDashboard overview={{...overview,health:{status:502,data:{error:'OpenSearch connection or request timed out. Check the server and network, then refresh.'}}}} />)
assert.ok(timeout.includes('OpenSearch connection or request timed out'))
const duplicate=structuredClone(overview)
duplicate.node_stats.data.nodes.idB={...duplicate.node_stats.data.nodes.idA}
const ambiguous=renderToStaticMarkup(<CerebroDashboard overview={duplicate}/> )
assert.ok(ambiguous.includes('could not be assigned uniquely'))
assert.ok(ambiguous.includes('Unmatched or ambiguous node'))
assert.equal((ambiguous.match(/class="cerebro-node-name"/g) || []).length, 2)
const many=structuredClone(overview)
many.indices.data=Array.from({length:25},(_,i)=>({index:`index-${String(i).padStart(2,'0')}`}))
many.shards.data=[]
const paged=renderToStaticMarkup(<CerebroDashboard overview={many}/> )
assert.ok(paged.includes('25 of 25 indexes'))
assert.ok(paged.includes('index-19'))
assert.ok(!paged.includes('index-20'))
console.log('PASS: dashboard metrics, unassigned shards, errors and ambiguous identities')

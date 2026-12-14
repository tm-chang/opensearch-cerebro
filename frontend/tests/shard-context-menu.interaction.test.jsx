import assert from 'node:assert/strict'
import { JSDOM } from 'jsdom'
import React from 'react'
import CerebroDashboard from '../src/CerebroDashboard.jsx'

const dom=new JSDOM('<!doctype html><html><body></body></html>',{url:'http://localhost/'})
globalThis.window=dom.window;globalThis.document=dom.window.document;globalThis.HTMLElement=dom.window.HTMLElement
Object.defineProperty(globalThis,'navigator',{value:dom.window.navigator,configurable:true})
globalThis.IS_REACT_ACT_ENVIRONMENT=true
const {render,fireEvent,cleanup}=await import('@testing-library/react')
const names=[['idA','node-a','10.0.0.1'],['idB','node-b','10.0.0.2'],['idC','node-c','10.0.0.3']]
const overview={
 health:{status:200,data:{cluster_name:'test',status:'green'}},
 nodes:{status:200,data:names.map(([,name,ip])=>({name,ip}))},
 indices:{status:200,data:[{index:'logs',health:'green'}]},
 shards:{status:200,data:[{index:'logs',shard:'0',prirep:'p',state:'STARTED',node:'node-a',ip:'10.0.0.1'},{index:'logs',shard:'0',prirep:'r',state:'STARTED',node:'node-b',ip:'10.0.0.2'},{index:'logs',shard:'1',prirep:'r',state:'UNASSIGNED'}]},
 node_stats:{status:200,data:{_nodes:{failed:0},nodes:Object.fromEntries(names.map(([id,name,ip])=>[id,{name,ip}]))}}
}
const selections=[]
const ui=render(<CerebroDashboard overview={overview} onMoveShard={move=>selections.push(move)}/> )
const source=ui.getByRole('button',{name:'Shard 0, Primary, STARTED. Open move menu.'})
fireEvent.contextMenu(source,{clientX:100,clientY:100})
let menu=ui.getByRole('menu',{name:'Select shard move destination'})
assert.ok(menu.textContent.includes('node-c'))
assert.ok(!menu.textContent.includes('node-b'))
fireEvent.click(ui.getByRole('menuitem',{name:/node-c/}))
assert.deepEqual(selections,[{index:'logs',shard:0,from_node:'idA',to_node:'idC'}])
assert.equal(ui.queryByRole('menu'),null)
fireEvent.click(source)
assert.ok(ui.getByRole('menu'))
fireEvent.keyDown(document,{key:'Escape'})
assert.equal(ui.queryByRole('menu'),null)
fireEvent.contextMenu(source)
ui.rerender(<CerebroDashboard overview={structuredClone(overview)} onMoveShard={move=>selections.push(move)}/> )
assert.equal(ui.queryByRole('menu'),null)
const withUnmatched=structuredClone(overview)
withUnmatched.shards.data.push({index:'logs',shard:'0',prirep:'r',state:'RELOCATING',node:'unknown',ip:'10.99.0.1'})
ui.rerender(<CerebroDashboard overview={withUnmatched} onMoveShard={move=>selections.push(move)}/> )
fireEvent.contextMenu(ui.getByRole('button',{name:'Shard 0, Primary, STARTED. Open move menu.'}))
menu=ui.getByRole('menu')
assert.ok(menu.textContent.includes('No eligible'))
assert.equal(ui.queryByRole('menuitem',{name:/node-c/}),null)
cleanup();dom.window.close()
console.log('PASS: right click selects only a safe known destination; keyboard, refresh and ambiguity handled')

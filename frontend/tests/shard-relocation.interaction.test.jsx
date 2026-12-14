import assert from 'node:assert/strict'
import { JSDOM } from 'jsdom'
import React from 'react'
import ShardRelocation from '../src/ShardRelocation.jsx'

const dom = new JSDOM('<!doctype html><html><body></body></html>', {url:'http://localhost/'})
globalThis.window = dom.window
globalThis.document = dom.window.document
globalThis.HTMLElement = dom.window.HTMLElement
Object.defineProperty(globalThis,'navigator',{value:dom.window.navigator,configurable:true})
globalThis.IS_REACT_ACT_ENVIRONMENT = true
const {render, fireEvent, waitFor, cleanup} = await import('@testing-library/react')
const calls=[]
const api=async (path,options)=>{
  calls.push({path,body:JSON.parse(options.body),profile:options.headers['X-Cerebro-Profile']})
  if(path.endsWith('/preview')) return {result:{status:200,data:{acknowledged:true}},preview_token:'t'.repeat(43),expires_in_seconds:300}
  return {status:200,data:{acknowledged:true}}
}
const request=(method,body)=>({method,body:JSON.stringify(body)})
window.confirm=()=>true
const ui=render(<ShardRelocation cluster="cluster-a" profile="profile-a" api={api} request={request} initialMove={{index:'logs',shard:0,from_node:'node-a',to_node:'node-b'}}/>)
assert.equal(ui.getByLabelText('Index').value,'logs')
assert.equal(ui.getByLabelText('Shard number').value,'0')
assert.equal(ui.getByLabelText('Source node name or ID').value,'node-a')
assert.equal(ui.getByLabelText('Destination node name or ID').value,'node-b')
fireEvent.click(ui.getByText('Preview move'))
await waitFor(()=>assert.ok(ui.queryByText('Apply shard move')))
assert.deepEqual(calls[0].body,{index:'logs',shard:0,from_node:'node-a',to_node:'node-b'})
assert.equal(calls[0].profile,'profile-a')
fireEvent.click(ui.getByText('Apply shard move'))
await waitFor(()=>assert.ok(ui.queryByText(/Apply response/)))
assert.deepEqual(calls[1].body,{preview_token:'t'.repeat(43)})
cleanup();dom.window.close()
console.log('PASS: selected shard is prefilled, previewed, then confirmed before apply')

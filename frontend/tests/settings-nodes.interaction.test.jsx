import React from 'react'
import {JSDOM} from 'jsdom'
import assert from 'node:assert/strict'
import ClusterSettings from '../src/ClusterSettings.jsx'
import NodeInformation from '../src/NodeInformation.jsx'
const dom=new JSDOM('<!doctype html><html><body></body></html>',{url:'http://localhost/'})
globalThis.window=dom.window;globalThis.document=dom.window.document;globalThis.HTMLElement=dom.window.HTMLElement
Object.defineProperty(globalThis,'navigator',{value:dom.window.navigator,configurable:true});globalThis.IS_REACT_ACT_ENVIRONMENT=true
const {render,fireEvent,waitFor,cleanup}=await import('@testing-library/react')
const calls=[];let accept=false
const api=async (path,options)=>{const payload=JSON.parse(options.body);calls.push(payload);if(payload.action==='cluster_settings_get')return {status:200,data:{defaults:{cluster:{name:'static-name',routing:{allocation:{enable:'all'}}}},persistent:{},transient:{}}};if(payload.action==='cluster_settings_describe')return {status:200,data:{settings:{'cluster.name':{dynamic:false},'cluster.routing.allocation.enable':{dynamic:true,default:'all'}}}};return {status:200,data:{acknowledged:true}}}
const request=(method,body)=>({method,body:JSON.stringify(body)})
window.confirm=()=>accept
let ui=render(<ClusterSettings cluster="test" profile="p" api={api} request={request}/> )
await waitFor(()=>assert.ok(ui.getByText('cluster.routing.allocation.enable')))
assert.equal(ui.queryByText('cluster.name'),null)
fireEvent.click(ui.getByText('Select'))
fireEvent.change(ui.getByLabelText('Value'),{target:{value:'primaries'}})
fireEvent.click(ui.getByText('Update setting'));assert.equal(calls.length,2)
accept=true;fireEvent.click(ui.getByText('Update setting'))
await waitFor(()=>assert.equal(calls.length,5))
assert.deepEqual(calls[2].body,{persistent:{'cluster.routing.allocation.enable':'primaries'}})
fireEvent.click(ui.getByText('Select'))
fireEvent.change(ui.getByLabelText('Scope'),{target:{value:'transient'}})
fireEvent.click(ui.getByText('Reset override'))
await waitFor(()=>assert.equal(calls.length,8))
assert.deepEqual(calls[5].body,{transient:{'cluster.routing.allocation.enable':null}})
cleanup()
let completeWrite, writes = 0
const pendingWrite = async (path, options) => {
  const {action} = JSON.parse(options.body)
  if (action === 'cluster_settings_get') return {status:200,data:{defaults:{cluster:{blocks:{read_only:'false'}}},persistent:{},transient:{}}}
  if (action === 'cluster_settings_describe') return {status:200,data:{settings:{'cluster.blocks.read_only':{dynamic:true,default:'false'}}}}
  writes++
  return new Promise(resolve => {completeWrite = resolve})
}
ui=render(<ClusterSettings cluster="test" profile="p" api={pendingWrite} request={request}/>)
await waitFor(()=>assert.ok(ui.getByText('cluster.blocks.read_only')))
fireEvent.click(ui.getByText('Select'))
fireEvent.click(ui.getByText('Update setting'))
fireEvent.click(ui.getByText('Update setting'))
assert.equal(writes,1)
completeWrite({status:200,data:{acknowledged:true}})
await waitFor(()=>assert.ok(ui.getByRole('status')))
cleanup()
const failingWrite = async (path, options) => {
  const {action} = JSON.parse(options.body)
  if (action === 'cluster_settings_get') return {status:200,data:{defaults:{cluster:{blocks:{read_only:'false'}}},persistent:{},transient:{}}}
  if (action === 'cluster_settings_describe') return {status:200,data:{settings:{'cluster.blocks.read_only':{dynamic:true,default:'false'}}}}
  throw Error('Connection lost')
}
ui=render(<ClusterSettings cluster="test" profile="p" api={failingWrite} request={request}/>)
await waitFor(()=>assert.ok(ui.getByText('cluster.blocks.read_only')))
fireEvent.click(ui.getByText('Select'))
fireEvent.click(ui.getByText('Update setting'))
await waitFor(()=>assert.match(ui.getByRole('alert').textContent,/outcome may be unknown/))
cleanup()
let refreshCount = 0
const failingRefresh = async (path, options) => {
  const {action} = JSON.parse(options.body)
  if (action === 'cluster_settings_get') {
    refreshCount++
    return refreshCount === 1 ? {status:200,data:{defaults:{cluster:{blocks:{read_only:'false'}}},persistent:{},transient:{}}} : {status:503,data:{error:'unavailable'}}
  }
  if (action === 'cluster_settings_describe') return {status:200,data:{settings:{'cluster.blocks.read_only':{dynamic:true,default:'false'}}}}
  return {status:200,data:{acknowledged:true}}
}
ui=render(<ClusterSettings cluster="test" profile="p" api={failingRefresh} request={request}/>)
await waitFor(()=>assert.ok(ui.getByText('cluster.blocks.read_only')))
fireEvent.click(ui.getByText('Select'))
fireEvent.click(ui.getByText('Update setting'))
await waitFor(()=>assert.ok(ui.getByRole('alert')))
assert.equal(Boolean(ui.queryByText(/Values below were reloaded/)),false)
cleanup()
ui=render(<NodeInformation overview={{nodes:{status:200,data:[]},node_stats:{status:200,data:{_nodes:{failed:0},nodes:{n1:{name:'node',ip:'127.0.0.1',os:{mem:{used_in_bytes:1073741824,total_in_bytes:2147483648}},jvm:{mem:{heap_used_in_bytes:512,heap_max_in_bytes:1024}},fs:{total:{total_in_bytes:10737418240,free_in_bytes:2147483648,available_in_bytes:1073741824}}}}}}}} />)
assert.ok(ui.getByText('8.0 GiB'));assert.ok(ui.getByText('10.0 GiB'));assert.equal(ui.getAllByText('1.0 GiB').length,2);assert.ok(ui.getByText('2.0 GiB'))
cleanup();dom.window.close();console.log('PASS: setting confirmation, update/reset payloads, and node capacities')

import React from 'react'
import {JSDOM} from 'jsdom'
import assert from 'node:assert/strict'
import Operations from '../src/Operations.jsx'
import IndexMaintenance from '../src/IndexMaintenance.jsx'
import TemplateManager from '../src/TemplateManager.jsx'
const dom = new JSDOM('<!doctype html><html><body></body></html>', {url:'http://localhost/'})
globalThis.window = dom.window; globalThis.document = dom.window.document; globalThis.HTMLElement = dom.window.HTMLElement
globalThis.IS_REACT_ACT_ENVIRONMENT = true
Object.defineProperty(globalThis, 'navigator', {value:dom.window.navigator, configurable:true})
const {render,fireEvent,waitFor,cleanup} = await import('@testing-library/react')
const entries = [['snapshot_delete','Delete snapshot',true,true],['repositories_list','List repositories']]
const request = (method, body) => ({method,body:JSON.stringify(body)})
let resolveRequest, calls = 0, confirmation = ''
const api = () => {calls++; return new Promise(resolve => {resolveRequest = resolve})}
window.confirm = text => {confirmation = text; return true}
let ui = render(<Operations cluster="prod" profile="p" group="Snapshots" entries={entries} readonly={['repositories_list']} api={api} request={request}/> )
fireEvent.change(ui.getByLabelText('Repository name'),{target:{value:'repository-a'}})
fireEvent.change(ui.getByLabelText('Snapshot name'),{target:{value:'snapshot-b'}})
const form = ui.getByText('Run operation').closest('form')
fireEvent.submit(form); fireEvent.submit(form)
assert.equal(calls,1)
assert.match(confirmation,/prod/); assert.match(confirmation,/repository-a/); assert.match(confirmation,/snapshot-b/)
assert.equal(ui.getByLabelText('Operation').disabled,true)
assert.equal(ui.getByLabelText('Repository name').disabled,true)
resolveRequest({status:403,data:{error:'denied'}})
await waitFor(()=>assert.ok(ui.getByRole('alert').textContent.includes('HTTP 403')))
fireEvent.change(ui.getByLabelText('Operation'),{target:{value:'repositories_list'}})
assert.equal(ui.queryByText(/HTTP 403/),null)
cleanup()
ui = render(<Operations cluster="prod" profile="p" group="Snapshots" entries={entries} readonly={['repositories_list']} api={async()=>{throw Error('Connection lost')}} request={request}/> )
fireEvent.change(ui.getByLabelText('Repository name'),{target:{value:'repository-a'}})
fireEvent.change(ui.getByLabelText('Snapshot name'),{target:{value:'snapshot-b'}})
fireEvent.submit(ui.getByText('Run operation').closest('form'))
await waitFor(()=>assert.ok(ui.getByRole('alert').textContent.includes('outcome may be unknown')))
cleanup()
for (const Component of [IndexMaintenance, TemplateManager]) {
  let rejectRequest, count = 0
  const pendingApi = path => path.endsWith('/quotas') ? Promise.resolve([]) : (count++, new Promise((resolve,reject) => {rejectRequest = reject}))
  ui = render(<Component cluster="prod" profile="p" api={pendingApi} request={request}/> )
  if (Component === TemplateManager) {
    fireEvent.change(ui.getByLabelText('Operation'), {target:{value:'component_save'}})
    fireEvent.change(ui.getByLabelText('Template name'), {target:{value:'template'}})
  } else fireEvent.change(ui.getByLabelText('Index, alias or data stream'), {target:{value:'logs'}})
  const operationForm = ui.getByText('Run operation').closest('form')
  fireEvent.submit(operationForm); fireEvent.submit(operationForm)
  assert.equal(count, 1)
  rejectRequest(Error('Connection lost'))
  await waitFor(()=>assert.ok(ui.getByRole('alert').textContent.includes('outcome may be unknown')))
  cleanup()
}
let quotaRequests = []
const quotaApi = async (path, options = {}) => {
  quotaRequests.push([path, options])
  if (options.method === 'PUT') return {ok:true}
  return []
}
ui = render(<IndexMaintenance cluster="prod" profile="p" api={quotaApi} request={request} canManage={true}/> )
fireEvent.change(ui.getByLabelText('Index name or pattern'), {target:{value:'logs*'}})
fireEvent.change(ui.getByLabelText('Block threshold (GiB)'), {target:{value:'45.1'}})
fireEvent.submit(ui.getByText('Save quota rule').closest('form'))
await waitFor(() => assert.ok(quotaRequests.some(([, options]) => options.method === 'PUT')))
const savedQuota = quotaRequests.find(([, options]) => options.method === 'PUT')
assert.deepEqual(JSON.parse(savedQuota[1].body), {index:'logs*', threshold_bytes:Math.round(45.1 * 1024 ** 3)})
assert.match(confirmation, /each index matching logs\* on prod/)
cleanup()
dom.window.close();console.log('PASS: operation targets, pending guard, error visibility, and unknown outcomes')

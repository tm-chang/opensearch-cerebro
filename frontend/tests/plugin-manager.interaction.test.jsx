import React from 'react'
import {JSDOM} from 'jsdom'
import assert from 'node:assert/strict'
import PluginManager from '../src/PluginManager.jsx'
const dom=new JSDOM('<!doctype html><html><body></body></html>',{url:'http://localhost/'})
globalThis.window=dom.window;globalThis.document=dom.window.document;globalThis.HTMLElement=dom.window.HTMLElement
Object.defineProperty(globalThis,'navigator',{value:dom.window.navigator,configurable:true});globalThis.IS_REACT_ACT_ENVIRONMENT=true
const {render,fireEvent,waitFor,cleanup}=await import('@testing-library/react')
const sent=[];const warnings=[]
const api=async (path,options)=>{sent.push({path,payload:JSON.parse(options.body),profile:options.headers['X-Cerebro-Profile']});return {status:200,data:{ok:true}}}
const request=(method,body)=>({method,body:JSON.stringify(body)})
window.confirm=text=>{warnings.push(text);return true}
let ui=render(<PluginManager tab="Index state management" cluster="c" profile="p" api={api} request={request}/> )
fireEvent.change(ui.getByLabelText('Operation'),{target:{value:'ism_save'}})
fireEvent.change(ui.getByLabelText('Policy ID'),{target:{value:'policy1'}})
fireEvent.change(ui.getByLabelText('Sequence number'),{target:{value:'0'}})
fireEvent.change(ui.getByLabelText('Primary term'),{target:{value:'1'}})
fireEvent.click(ui.getByText('Run operation'))
await waitFor(()=>assert.equal(sent.length,1))
assert.equal(sent[0].payload.action,'ism_save');assert.equal(sent[0].payload.seq_no,0);assert.equal(sent[0].payload.primary_term,1);assert.equal(sent[0].profile,'p')
cleanup()
ui=render(<PluginManager tab="Alerting" cluster="c" profile="p" api={api} request={request}/> )
fireEvent.change(ui.getByLabelText('Operation'),{target:{value:'alert_update'}})
fireEvent.change(ui.getByLabelText('Monitor ID'),{target:{value:'m1'}})
fireEvent.submit(ui.getByText('Run operation').closest('form'))
assert.ok(ui.getByRole('alert').textContent.includes('sequence number'));assert.equal(sent.length,1)
fireEvent.change(ui.getByLabelText('Sequence number'),{target:{value:'3'}})
fireEvent.change(ui.getByLabelText('Primary term'),{target:{value:'1'}})
fireEvent.submit(ui.getByText('Run operation').closest('form'))
await waitFor(()=>assert.equal(sent.length,2));assert.equal(sent[1].payload.action,'alert_update')
cleanup()
ui=render(<PluginManager tab="Data streams" cluster="c" profile="p" api={api} request={request}/> )
fireEvent.change(ui.getByLabelText('Operation'),{target:{value:'stream_delete'}})
fireEvent.change(ui.getByLabelText('Data stream name'),{target:{value:'data1'}})
fireEvent.click(ui.getByText('Run operation'))
await waitFor(()=>assert.equal(sent.length,3));assert.ok(warnings.at(-1).includes('backing indexes and documents'))
cleanup();dom.window.close();console.log('PASS: ISM concurrency, alert update guard, and stream deletion warning')

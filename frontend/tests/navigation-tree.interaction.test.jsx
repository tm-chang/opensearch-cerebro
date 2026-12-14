import assert from 'node:assert/strict'
import {JSDOM} from 'jsdom'
import React from 'react'
import NavigationTree from '../src/NavigationTree.jsx'
const dom = new JSDOM('<!doctype html><html><body></body></html>', {url:'http://localhost/'})
globalThis.window = dom.window
globalThis.document = dom.window.document
globalThis.HTMLElement = dom.window.HTMLElement
Object.defineProperty(globalThis,'navigator',{value:dom.window.navigator,configurable:true})
globalThis.IS_REACT_ACT_ENVIRONMENT=true
const {render,fireEvent,waitFor,cleanup} = await import('@testing-library/react')
const selections=[]
const view=render(<NavigationTree tab="Overview" onSelect={value=>selections.push(value)}/>)
assert.equal(view.getByRole('button',{name:'Overview'}).getAttribute('aria-current'),'page')
const group=view.getByRole('button',{name:'Indexes'})
assert.equal(group.getAttribute('aria-expanded'),'false')
fireEvent.click(group)
assert.equal(group.getAttribute('aria-expanded'),'true')
fireEvent.click(view.getByRole('button',{name:'Data streams'}))
assert.deepEqual(selections,['Data streams'])
view.rerender(<NavigationTree tab="Workload management" onSelect={value=>selections.push(value)}/>)
await waitFor(()=>assert.equal(view.getByRole('button',{name:'Workload management'}).getAttribute('aria-current'),'page'))
assert.equal(view.getByRole('button',{name:'Features'}).getAttribute('aria-expanded'),'true')
cleanup();dom.window.close()
console.log('PASS: tree expands, selects and exposes active page')

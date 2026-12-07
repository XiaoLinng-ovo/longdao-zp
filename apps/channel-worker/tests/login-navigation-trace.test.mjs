import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { test } from 'node:test'
import { traceLoginNavigation } from '../src/login-navigation-trace.mjs'

test('navigation trace maps script ids, bounds output, resumes immediately and detaches', async () => {
  const session = new EventEmitter(), calls = [], records = []
  session.send = async (method, input) => {
    calls.push({ method, input })
    if (method === 'Runtime.evaluate') return { result: { objectId: 'history-method' } }
    return method === 'Debugger.setBreakpointOnFunctionCall' ? { breakpointId: 'breakpoint-' + calls.length } : {}
  }
  session.detach = async () => { calls.push({ method: 'detach' }) }
  const stop = await traceLoginNavigation({ async newCDPSession() { return session } }, {}, event => records.push(event))
  session.emit('Debugger.scriptParsed', { scriptId: '1', url: 'https://www.zhipin.com/test.js' })
  const historyBreakpoint = calls.findLast(call => call.method === 'Debugger.setBreakpointOnFunctionCall')
  session.emit('Debugger.paused', { hitBreakpoints: ['breakpoint-' + (calls.indexOf(historyBreakpoint) + 1)], callFrames: Array.from({ length: 15 }, () => ({
    functionName: 'onDevToolOpen', location: { scriptId: '1', lineNumber: 1 }, url: '',
    scopeChain: [{ value: 'must-not-be-recorded' }],
  })) })
  assert.equal(records[0].frames.length, 10)
  assert.equal(records[0].method, 'history.go')
  assert.deepEqual(records[0].frames[0], { functionName: 'onDevToolOpen', url: 'https://www.zhipin.com/test.js', line: 2 })
  assert.equal(JSON.stringify(records).includes('must-not-be-recorded'), false)
  assert.equal(calls.at(-1).method, 'Debugger.resume')
  assert.equal(calls.filter(call => call.method === 'Debugger.setBreakpointOnFunctionCall').length, 2)
  session.emit('Debugger.paused', { hitBreakpoints: [], callFrames: [] })
  assert.equal(records.length, 1)
  assert.equal(calls.at(-1).method, 'Debugger.resume')
  await stop()
  assert.deepEqual(calls.slice(-2).map(call => call.method), ['Debugger.disable', 'detach'])
})

test('a failed trace setup disables debugging and detaches without exporting raw browser data', async () => {
  const session = new EventEmitter(), calls = []
  session.send = async method => {
    calls.push(method)
    if (method === 'Runtime.enable') throw new Error('test setup failed')
  }
  session.detach = async () => calls.push('detach')
  await assert.rejects(traceLoginNavigation({ async newCDPSession() { return session } }, {}, () => {}), /test setup failed/)
  assert.deepEqual(calls.slice(-2), ['Debugger.disable', 'detach'])
})

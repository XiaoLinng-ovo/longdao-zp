// Read only fixed diagnostic fields; never forward the platform's user/session telemetry.
export function platformDiagnostic(request) {
  try {
    if (request.method() !== 'POST') return []
    const url = new URL(request.url())
    if (url.origin !== 'https://logapi.zhipin.com' || url.pathname !== '/dap/api/json'
      || url.username || url.password) return []
    const body = request.postData()
    if (typeof body !== 'string' || Buffer.byteLength(body) > 64 * 1024) return []
    const data = JSON.parse(body)
    if (!Array.isArray(data.events)) return []
    return data.events.slice(0, 32).flatMap(event => {
      if (!event || event.eventType !== 'dts' || event.dtEnabled !== true) return []
      const names = { 0: 'RegToString', 1: 'DefineId', 3: 'DateToString',
        4: 'FuncToString', 5: 'Der', 6: 'Performance', 7: 'DLB' }
      if (!Number.isInteger(event.dtType) || !Object.hasOwn(names, event.dtType)
        || event.dtTypeDesc !== names[event.dtType]) return []
      return [{ kind: 'platform_diagnostic', detector: names[event.dtType], type: event.dtType }]
    })
  } catch { return [] }
}

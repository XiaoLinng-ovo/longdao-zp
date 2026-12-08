export function virusScanEnabled(enabled = false): boolean {
  return enabled
}

export function initialResumeScanStatus(enabled = false): 'clean' | 'quarantined' {
  return virusScanEnabled(enabled) ? 'quarantined' : 'clean'
}

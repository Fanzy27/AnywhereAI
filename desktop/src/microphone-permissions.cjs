/**
 * Scoped Electron microphone permissions modelled on DSH (`apps/desktop/src/microphone-permissions.ts`).
 *
 * Keeps existing notifications + clipboard-sanitized-write grants untouched, and opens audio-only
 * `media` access strictly for the owned main application window's main frame, triggering the real
 * macOS system authorization prompt via `systemPreferences.askForMediaAccess('microphone')`.
 */
'use strict'

function isAllowedAudioRequest({ wc, win, details, origin, isAppUrl }) {
  if (!wc || !win || (typeof win.isDestroyed === 'function' && win.isDestroyed())) return false
  if (wc !== win.webContents) return false
  if (details && details.isMainFrame === false) return false
  const url = (details && details.requestingUrl) || origin || (typeof wc.getURL === 'function' ? wc.getURL() : '')
  if (!url || !isAppUrl(url)) return false
  if (details && Array.isArray(details.mediaTypes)) {
    return details.mediaTypes.length === 1 && details.mediaTypes[0] === 'audio'
  }
  if (details && typeof details.mediaType === 'string') {
    return details.mediaType === 'audio'
  }
  return false
}

function getMicPermissionStatus({ systemPreferences, platform = process.platform }) {
  if (platform !== 'darwin') return 'granted'
  try {
    const status = systemPreferences?.getMediaAccessStatus?.('microphone')
    if (status === 'not-determined' || status === 'granted' || status === 'denied' || status === 'restricted') {
      return status
    }
    return 'unknown'
  } catch {
    return 'unknown'
  }
}

async function requestMicPermission({ systemPreferences, platform = process.platform }) {
  if (platform !== 'darwin') return { granted: true, status: 'granted' }
  const current = getMicPermissionStatus({ systemPreferences, platform })
  if (current === 'granted') return { granted: true, status: 'granted' }
  if (current === 'denied' || current === 'restricted') return { granted: false, status: current }
  try {
    const granted = Boolean(await systemPreferences?.askForMediaAccess?.('microphone'))
    return { granted, status: granted ? 'granted' : getMicPermissionStatus({ systemPreferences, platform }) }
  } catch {
    return { granted: false, status: getMicPermissionStatus({ systemPreferences, platform }) }
  }
}

function installMicrophonePermissions({ session, getWindow, isAppUrl, systemPreferences, platform = process.platform }) {
  if (typeof session.setPermissionCheckHandler === 'function') {
    session.setPermissionCheckHandler((wc, permission, requestingOrigin, details) => {
      if (permission === 'notifications' || permission === 'clipboard-sanitized-write') return true
      if (permission !== 'media') return false
      const allowed = isAllowedAudioRequest({ wc, win: getWindow(), details, origin: requestingOrigin, isAppUrl })
      if (!allowed) return false
      if (platform !== 'darwin') return true
      return getMicPermissionStatus({ systemPreferences, platform }) === 'granted'
    })
  }
  if (typeof session.setPermissionRequestHandler === 'function') {
    session.setPermissionRequestHandler((wc, permission, callback, details) => {
      if (permission === 'notifications' || permission === 'clipboard-sanitized-write') {
        callback(true)
        return
      }
      if (permission !== 'media') {
        callback(false)
        return
      }
      const allowed = isAllowedAudioRequest({ wc, win: getWindow(), details, origin: details?.requestingUrl, isAppUrl })
      if (!allowed) {
        callback(false)
        return
      }
      if (platform !== 'darwin') {
        callback(true)
        return
      }
      void requestMicPermission({ systemPreferences, platform }).then(
        (res) => callback(Boolean(res.granted)),
        () => callback(false),
      )
    })
  }
}

module.exports = {
  isAllowedAudioRequest,
  getMicPermissionStatus,
  requestMicPermission,
  installMicrophonePermissions,
}

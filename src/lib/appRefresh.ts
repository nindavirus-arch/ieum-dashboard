import { useEffect, useRef } from 'react'
import { clearClientDataCache, DATA_UPDATED_EVENT, invalidateDataCache, syncManagementData } from './dataService'

const VERSION_CHECK_INTERVAL_MS = 10 * 60_000
const DATA_REFRESH_INTERVAL_MS = 60_000
const VERSION_RELOAD_GUARD_KEY = 'ieum:version-reload-guard'

type VersionResponse = { buildId?: string }

async function fetchDeployedBuildId() {
  const response = await fetch(`/version.json?t=${Date.now()}`, {
    cache: 'no-store',
    headers: { Accept: 'application/json' },
  })
  if (!response.ok) return ''
  const data = await response.json() as VersionResponse
  return String(data.buildId || '')
}

export function useDeploymentRefresh() {
  useEffect(() => {
    if (__APP_BUILD_ID__ === 'development') return
    let checking = false

    async function checkVersion() {
      if (checking || document.visibilityState !== 'visible') return
      checking = true
      try {
        const deployedBuildId = await fetchDeployedBuildId()
        if (!deployedBuildId || deployedBuildId === __APP_BUILD_ID__) return

        const guard = window.sessionStorage.getItem(VERSION_RELOAD_GUARD_KEY)
        const nextGuard = `${__APP_BUILD_ID__}:${deployedBuildId}`
        if (guard === nextGuard) return

        window.sessionStorage.setItem(VERSION_RELOAD_GUARD_KEY, nextGuard)
        clearClientDataCache()
        window.location.reload()
      } catch {
        // A failed update check must never interrupt the current dashboard session.
      } finally {
        checking = false
      }
    }

    const handleVisibility = () => {
      if (document.visibilityState === 'visible') void checkVersion()
    }
    const interval = window.setInterval(() => void checkVersion(), VERSION_CHECK_INTERVAL_MS)
    document.addEventListener('visibilitychange', handleVisibility)
    void checkVersion()

    return () => {
      window.clearInterval(interval)
      document.removeEventListener('visibilitychange', handleVisibility)
    }
  }, [])
}

export function useAutoDataRefresh(refresh: () => void | Promise<void>) {
  const refreshRef = useRef(refresh)
  const refreshingRef = useRef(false)
  const pendingRefreshRef = useRef(false)
  const lastRefreshRef = useRef(Date.now())

  useEffect(() => {
    refreshRef.current = refresh
  }, [refresh])

  useEffect(() => {
    async function refreshData(force = false) {
      if (
        document.visibilityState !== 'visible' ||
        refreshingRef.current ||
        (!force && Date.now() - lastRefreshRef.current < DATA_REFRESH_INTERVAL_MS)
      ) return

      refreshingRef.current = true
      lastRefreshRef.current = Date.now()
      try {
        if (force) {
          invalidateDataCache()
          await refreshRef.current()
        } else {
          // Keep the one-minute freshness check, but rebuild the page only when
          // the management API reports an actual row change.
          await syncManagementData()
        }
      } catch {
        // Individual pages keep their existing data and error handling on refresh failure.
      } finally {
        refreshingRef.current = false
        if (pendingRefreshRef.current) {
          pendingRefreshRef.current = false
          void refreshData(true)
        }
      }
    }

    const handleVisibility = () => {
      if (document.visibilityState === 'visible') void refreshData()
    }
    const handleDataUpdated = () => {
      if (refreshingRef.current) {
        pendingRefreshRef.current = true
        return
      }
      void refreshData(true)
    }
    const interval = window.setInterval(() => void refreshData(), DATA_REFRESH_INTERVAL_MS)
    document.addEventListener('visibilitychange', handleVisibility)
    window.addEventListener(DATA_UPDATED_EVENT, handleDataUpdated)

    return () => {
      window.clearInterval(interval)
      document.removeEventListener('visibilitychange', handleVisibility)
      window.removeEventListener(DATA_UPDATED_EVENT, handleDataUpdated)
    }
  }, [])
}

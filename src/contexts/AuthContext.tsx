import { createContext, useContext, useState, useCallback, useEffect, type ReactNode } from 'react'
import { getLoginStatus, getUserInfo, logout as apiLogout } from '@/services/api'

const STORAGE_KEY = 'bilimusic_user'

interface AuthState {
  isLoggedIn: boolean
  username: string
  avatar: string
  loading: boolean
}

interface AuthActions {
  checkLogin: () => Promise<void>
  logout: () => Promise<void>
  showLogin: boolean
  setShowLogin: (open: boolean) => void
}

type AuthContextValue = AuthState & AuthActions

const AuthContext = createContext<AuthContextValue | null>(null)

function loadCachedUser() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    if (raw) return JSON.parse(raw) as { username: string; avatar: string }
  } catch { /* ignore */ }
  return null
}

function saveCachedUser(username: string, avatar: string) {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify({ username, avatar }))
  } catch { /* ignore */ }
}

function clearCachedUser() {
  try {
    localStorage.removeItem(STORAGE_KEY)
  } catch { /* ignore */ }
}

export function AuthProvider({ children }: { children: ReactNode }) {
  const cached = loadCachedUser()
  const [isLoggedIn, setIsLoggedIn] = useState(false)
  const [username, setUsername] = useState(cached?.username || '未登录')
  const [avatar, setAvatar] = useState(cached?.avatar || '')
  const [loading, setLoading] = useState(true)
  const [showLogin, setShowLogin] = useState(false)

  const checkLogin = useCallback(async () => {
    let status: { isLoggedIn: boolean }
    try {
      status = await getLoginStatus()
    } catch {
      // v1.5.3：登录态查询本身失败（网络/风控/平台异常）时不清缓存、不改判未登录，保留现有状态
      setLoading(false)
      return
    }
    if (!status.isLoggedIn) {
      // 只有 getLoginStatus 明确未登录才清缓存并置未登录
      setIsLoggedIn(false)
      clearCachedUser()
      setUsername('未登录')
      setAvatar('')
      setLoading(false)
      return
    }
    // 登录态已确认：后续拿昵称失败（如 nav 请求被风控/网络波动）不能把已登录误判成未登录
    setIsLoggedIn(true)
    const keepCachedUser = () => {
      const cachedUser = loadCachedUser()
      setUsername(cachedUser?.username || '已登录（未能获取昵称）')
      setAvatar(cachedUser?.avatar || '')
    }
    try {
      const info = await getUserInfo()
      if (info?.isLogin && info.uname) {
        setUsername(info.uname)
        setAvatar(info.face)
        saveCachedUser(info.uname, info.face)
      } else {
        keepCachedUser()
      }
    } catch {
      keepCachedUser()
    } finally {
      setLoading(false)
    }
  }, [])

  const logout = useCallback(async () => {
    try {
      await apiLogout()
    } catch { /* Electron 环境才能登出 */ }
    setIsLoggedIn(false)
    setUsername('未登录')
    setAvatar('')
    clearCachedUser()
  }, [])

  useEffect(() => {
    checkLogin()
  }, [checkLogin])

  return (
    <AuthContext.Provider
      value={{
        isLoggedIn,
        username,
        avatar,
        loading,
        checkLogin,
        logout,
        showLogin,
        setShowLogin,
      }}
    >
      {children}
    </AuthContext.Provider>
  )
}

export function useAuth(): AuthContextValue {
  const ctx = useContext(AuthContext)
  if (!ctx) throw new Error('useAuth must be used within AuthProvider')
  return ctx
}

'use client'

import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from 'react'
import { createClient } from '@/lib/supabase/client'
import type { Profile } from '@/lib/types'
import type { User } from '@supabase/supabase-js'

interface AuthContextType {
  user: User | null
  profile: Profile | null
  loading: boolean
  signOut: () => Promise<void>
}

const AuthContext = createContext<AuthContextType>({
  user: null,
  profile: null,
  loading: true,
  signOut: async () => {},
})

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<User | null>(null)
  const [profile, setProfile] = useState<Profile | null>(null)
  const [loading, setLoading] = useState(true)

  // Perfil ya cargado, para no perderlo ante un fallo pasajero de red
  const profileRef = useRef<Profile | null>(null)
  // Usuario cuyo perfil está cargado: evita recargarlo en cada renovación de token
  const loadedUserIdRef = useRef<string | null>(null)

  useEffect(() => {
    // Create client inside effect to avoid SSR issues
    const supabase = createClient()
    let cancelled = false

    const applyProfile = (next: Profile | null) => {
      profileRef.current = next
      if (!cancelled) setProfile(next)
    }

    const fetchProfile = async (userId: string, attempt = 1): Promise<void> => {
      const fetchPromise = async () => {
        const { data, error } = await supabase
          .from('profiles')
          .select('*')
          .eq('id', userId)
          .single()
        if (error) throw error
        return data as Profile
      }

      try {
        const data = await Promise.race([
          fetchPromise(),
          new Promise<never>((_, reject) =>
            setTimeout(() => reject(new Error('Profile fetch timeout')), 8000)
          ),
        ])
        loadedUserIdRef.current = userId
        applyProfile(data)
      } catch (err) {
        console.warn(`Profile fetch failed (attempt ${attempt}):`, err)

        if (attempt < 3) {
          // Reintento con espera creciente: un corte de red de un segundo no
          // tiene por qué dejar al usuario sin permisos
          await new Promise((r) => setTimeout(r, attempt * 1500))
          return fetchProfile(userId, attempt + 1)
        }

        // Si ya teníamos el perfil de este mismo usuario, se conserva.
        // Antes se ponía en null ante cualquier fallo, y el panel caía al menú
        // restringido: un administrador "pasaba" a vendedor sin que su rol
        // hubiera cambiado en la base.
        if (profileRef.current?.id !== userId) applyProfile(null)
      }
    }

    // Step 1: Use getSession() to read the local session immediately.
    // This reads from browser cookies/localStorage — no network request needed.
    // This is what resolves the loading state fast.
    const initAuth = async () => {
      try {
        const { data: { session } } = await supabase.auth.getSession()
        const currentUser = session?.user ?? null
        setUser(currentUser)
        if (currentUser) {
          await fetchProfile(currentUser.id)
        }
      } catch (err) {
        console.error('Auth init error:', err)
        setUser(null)
        applyProfile(null)
      } finally {
        setLoading(false)
      }
    }

    initAuth()

    // Step 2: Subscribe to future auth changes (login, logout, token refresh)
    //
    // El callback NO puede hacer await de consultas a Supabase: supabase-js lo
    // ejecuta con el candado de la sesión tomado, y cualquier consulta adentro
    // espera ese mismo candado. Quedaba trabado hasta el timeout en cada
    // renovación del token (aprox. cada hora) y el perfil se perdía. Por eso
    // el callback es síncrono y la carga se difiere con setTimeout.
    const { data: { subscription } } = supabase.auth.onAuthStateChange(
      (event: string, session: any) => {
        const currentUser = session?.user ?? null
        setUser(currentUser)

        if (!currentUser) {
          loadedUserIdRef.current = null
          applyProfile(null)
          setLoading(false)
          return
        }

        // La renovación del token no cambia el rol: no hace falta recargar.
        // Sí se recarga al entrar, al cambiar de usuario o al editar la cuenta.
        const needsReload =
          loadedUserIdRef.current !== currentUser.id || event === 'USER_UPDATED'

        if (needsReload) {
          setTimeout(() => {
            fetchProfile(currentUser.id).finally(() => {
              if (!cancelled) setLoading(false)
            })
          }, 0)
        } else {
          setLoading(false)
        }
      }
    )

    // Register service worker for PWA
    if (typeof window !== 'undefined' && 'serviceWorker' in navigator) {
      navigator.serviceWorker.register('/sw.js').catch(() => {
        // Ignore SW registration errors silently
      })
    }

    return () => {
      cancelled = true
      subscription.unsubscribe()
    }
  }, [])

  const signOut = async () => {
    const supabase = createClient()
    await supabase.auth.signOut()
    setUser(null)
    setProfile(null)
    window.location.href = '/login'
  }

  return (
    <AuthContext.Provider value={{ user, profile, loading, signOut }}>
      {children}
    </AuthContext.Provider>
  )
}

export const useAuth = () => useContext(AuthContext)

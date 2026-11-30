import { createServerClient } from '@supabase/ssr'
import { NextResponse, type NextRequest } from 'next/server'

export async function updateSession(request: NextRequest) {
  let supabaseResponse = NextResponse.next({ request })

  const url = process.env.NEXT_PUBLIC_SUPABASE_URL
  const anonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY

  if (!url || !anonKey) {
    return supabaseResponse
  }

  const supabase = createServerClient(
    url,
    anonKey,
    {
      cookies: {
        getAll() {
          return request.cookies.getAll()
        },
        setAll(cookiesToSet) {
          cookiesToSet.forEach(({ name, value }) =>
            request.cookies.set(name, value)
          )
          supabaseResponse = NextResponse.next({ request })
          cookiesToSet.forEach(({ name, value, options }) =>
            supabaseResponse.cookies.set(name, value, options)
          )
        },
      },
    }
  )

  // Wrap user retrieval with a timeout to avoid GATEWAY_TIMEOUT (504)
  const getUserWithTimeout = async () => {
    try {
      const userPromise = supabase.auth.getUser()
      const timeoutPromise = new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error('Timeout fetching user')), 8000)
      )
      const result = await Promise.race([userPromise, timeoutPromise])
      return result as any
    } catch (err) {
      console.error('Middleware: Error fetching user (possible timeout):', err)
      return { data: { user: null }, error: err }
    }
  }

  const {
    data: { user },
  } = await getUserWithTimeout()

  const pathname = request.nextUrl.pathname

  // El rol se resuelve SIEMPRE contra la tabla profiles.
  // user_metadata no sirve como fuente de verdad: el propio usuario puede
  // modificarlo con auth.updateUser y auto-asignarse el rol de admin.
  let cachedRole: string | null | undefined
  const getUserRole = async (): Promise<string | null> => {
    if (!user) return null
    if (cachedRole !== undefined) return cachedRole

    // Dos intentos: un corte de red puntual mandaba a un administrador al
    // portal del inversor en medio de su trabajo.
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        const profilePromise = supabase
          .from('profiles')
          .select('role')
          .eq('id', user.id)
          .single()
        const timeoutPromise = new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error('Timeout fetching profile role')), 4000)
        )
        const { data: profile } = await Promise.race([profilePromise, timeoutPromise]) as any
        cachedRole = profile?.role ?? null
        return cachedRole ?? null
      } catch (err) {
        console.error(`Proxy: error leyendo el rol (intento ${attempt}):`, err)
      }
    }

    // Ante un fallo persistente se trata como inversor: nunca se concede admin por defecto
    cachedRole = null
    return null
  }

  // Rutas públicas.
  // `/recuperar` y `/restablecer` tienen que entrar acá: al volver del enlace
  // de recuperación el usuario ya trae sesión, y sin esta excepción el proxy
  // lo mandaba al panel sin dejarlo cambiar la contraseña.
  const isPublicRoute =
    pathname === '/login' ||
    pathname === '/registro' ||
    pathname === '/' ||
    pathname === '/recuperar' ||
    pathname === '/restablecer' ||
    pathname.startsWith('/firmar') ||
    pathname.startsWith('/auth/') ||
    pathname.startsWith('/_next') ||
    pathname.startsWith('/api') ||
    pathname.startsWith('/manifest') ||
    pathname.startsWith('/sw') ||
    pathname.startsWith('/icons')

  if (isPublicRoute) {
    // Sólo estas tres mandan al panel cuando ya hay sesión iniciada
    if (user && (pathname === '/login' || pathname === '/registro' || pathname === '/')) {
      const role = await getUserRole()
      if (role === 'admin' || role === 'vendedor') {
        return NextResponse.redirect(new URL('/admin', request.url))
      } else {
        return NextResponse.redirect(new URL('/portal', request.url))
      }
    }
    
    return supabaseResponse
  }

  // Not logged in - redirect to login
  if (!user) {
    const url = request.nextUrl.clone()
    url.pathname = '/login'
    return NextResponse.redirect(url)
  }

  // Check role-based access
  const role = await getUserRole()

  // Admin routes protection
  if (pathname.startsWith('/admin')) {
    if (role !== 'admin' && role !== 'vendedor') {
      return NextResponse.redirect(new URL('/portal', request.url))
    }

    // Limit seller access under /admin
    if (role === 'vendedor') {
      const isAllowedVendedorRoute =
        pathname === '/admin' ||
        pathname.startsWith('/admin/clientes') ||
        pathname.startsWith('/admin/contratos') ||
        pathname.startsWith('/admin/creditos') ||
        pathname.startsWith('/admin/perfil')

      if (!isAllowedVendedorRoute) {
        return NextResponse.redirect(new URL('/admin', request.url))
      }
    }
  }

  // Portal routes protection
  if (pathname.startsWith('/portal')) {
    if (role === 'vendedor') {
      // Vendedores should be in the admin panel
      return NextResponse.redirect(new URL('/admin', request.url))
    }
    // Admins are allowed to see portal if they want, but default redirect to admin is handled elsewhere
  }

  return supabaseResponse
}

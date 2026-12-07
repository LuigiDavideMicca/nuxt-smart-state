import { tryUseNuxtApp, useRequestEvent } from '#app'
import { getRequestHeader, setCookie, type H3Event } from 'h3'
import { cookieStorage, type CookieStorageOptions, type StorageLike } from 'vue-smart-state'
import { configOf, isServer, markServerReadable } from './shared'

/** The request cookies by encoded name, values decoded; the first of a repeated name wins, as browsers send the most specific path first. */
const parseCookies = (header: string | undefined): Map<string, string | null> => {
  const cookies = new Map<string, string | null>()
  if (!header) return cookies
  for (const part of header.split(';')) {
    const trimmed = part.trim()
    const eq = trimmed.indexOf('=')
    if (eq < 1) continue
    const name = trimmed.slice(0, eq)
    if (cookies.has(name)) continue
    let value: string | null
    try {
      value = decodeURIComponent(trimmed.slice(eq + 1))
    } catch {
      value = null
    }
    cookies.set(name, value)
  }
  return cookies
}

// one storage per options on the client, so same-tab instances of a key find each other
const clientStorages = new Map<string, StorageLike>()

type WrittenCookies = Map<string, string | null>
const writtenIn = (event: H3Event): WrittenCookies => {
  const context = event.context as { smartStateCookies?: WrittenCookies }
  return (context.smartStateCookies ??= new Map())
}
// the Cookie header is parsed once per request, not once per read
const requestCookies = (event: H3Event): Map<string, string | null> => {
  const context = event.context as { smartStateRequestCookies?: Map<string, string | null> }
  return (context.smartStateRequestCookies ??= parseCookies(getRequestHeader(event, 'cookie')))
}

/**
 * A `StorageLike` over cookies, readable by the server: on the server it reads
 * the request cookies and answers writes with `Set-Cookie`; on the client it is
 * vue-smart-state's `cookieStorage` (`document.cookie`). Same name and value
 * encoding on both sides, so either can read what the other wrote.
 * Call it during setup (or anywhere with the Nuxt context) on the server.
 * Options not given come from the module's `cookie` options in nuxt.config.
 */
export function useCookieStorage(options: CookieStorageOptions = {}): StorageLike {
  const {
    days = 365,
    path = '/',
    domain,
    sameSite = 'lax',
    secure = false
  } = { ...configOf(tryUseNuxtApp()).cookie, ...options }

  if (!isServer) {
    const id = JSON.stringify([days, path, domain, sameSite, secure])
    let storage = clientStorages.get(id)
    if (!storage) {
      storage = markServerReadable(cookieStorage({ days, path, sameSite, secure, ...(domain && { domain }) }))
      clientStorages.set(id, storage)
    }
    return storage
  }

  // Nuxt 4.7 types this as a union ready for Nitro 3; on Nitro 2 (the default)
  // it is the h3 v1 event the cookie helpers expect
  const event = useRequestEvent() as H3Event | undefined
  const write = (key: string, value: string | null) => {
    if (!event) return
    // like the client: a cookie the browser would drop reaches onError instead
    if (value !== null && encodeURIComponent(key).length + 1 + encodeURIComponent(value).length > 4096) {
      throw new Error(`cookie "${key}" is over the 4096-byte limit`)
    }
    writtenIn(event).set(key, value)
    setCookie(event, encodeURIComponent(key), value ?? '', {
      encode: encodeURIComponent,
      maxAge: value === null ? 0 : Math.round(days * 86_400),
      expires: value === null ? new Date(0) : new Date(Date.now() + days * 86_400_000),
      path,
      ...(domain && { domain }),
      sameSite,
      secure: secure || sameSite === 'none'
    })
  }

  return markServerReadable({
    getItem: (key) => {
      if (!event) return null
      const written = writtenIn(event)
      if (written.has(key)) return written.get(key) ?? null
      return requestCookies(event).get(encodeURIComponent(key)) ?? null
    },
    setItem: (key, value) => write(key, value),
    removeItem: (key) => write(key, null)
  })
}

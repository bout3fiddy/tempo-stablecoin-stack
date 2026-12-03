// A password manager's extension can answer a passkey request before the browser does. When the
// person tells it to use the browser instead, the extension repeats the request while its own
// window is closing, and Chrome refuses that as "the page does not have focus". Nothing was
// created or signed. Ask the browser itself, through a frame the extension has not wrapped, and
// wait out the moment the page takes to be focused again. Bounded: 20 attempts, about 10 seconds.
// A credential from the frame belongs to the frame's own PublicKeyCredential class, so callers
// must not test the result with `instanceof`.
const directAttempts = 20

const unfocused = (error: unknown) =>
  error instanceof DOMException && error.name === 'NotAllowedError' && /focus/i.test(error.message)

function pause(ms: number, signal?: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(resolve, ms)
    signal?.addEventListener('abort', () => (clearTimeout(timer), reject(signal.reason)), {
      once: true,
    })
  })
}

// Passkeys this browser reached without the extension (the fallback below succeeded for them).
// Later requests for the same passkey go to the browser first, so the extension's window does not
// open only to be dismissed again. Storage may be unavailable: then every request asks as before.
const directSlot = 'demousd.passkey.direct.v1'
const directLimit = 16

function directIds(): string[] {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(directSlot) ?? '[]')
    return Array.isArray(saved)
      ? saved.filter((id) => typeof id === 'string').slice(0, directLimit)
      : []
  } catch {
    return []
  }
}

function setDirect(id: string, direct: boolean) {
  try {
    const rest = directIds().filter((known) => known !== id)
    const next = direct ? [id, ...rest].slice(0, directLimit) : rest
    localStorage.setItem(directSlot, JSON.stringify(next))
  } catch {
    // Not remembered: the next request asks the extension first again.
  }
}

function learn<T>(result: T) {
  const id = (result as { id?: unknown } | null)?.id

  if (typeof id === 'string' && id.length <= 1400) setDirect(id, true)

  return result
}

async function throughFrame<T>(
  call: (credentials: CredentialsContainer) => Promise<T>,
  signal: AbortSignal | undefined,
  refusal: unknown,
): Promise<T> {
  const frame = document.createElement('iframe')
  frame.hidden = true
  document.body.append(frame)

  try {
    for (let attempt = 0; attempt < directAttempts; attempt++) {
      if (refusal !== undefined) await pause(500, signal)

      const direct = frame.contentWindow?.navigator.credentials

      if (!direct) break

      try {
        return learn(await call(direct))
      } catch (error) {
        if (!unfocused(error)) throw error

        refusal = error
      }
    }

    // Still a NotAllowedError: callers report it as a prompt that was not completed.
    throw refusal ?? new DOMException('Passkey prompt not completed.', 'NotAllowedError')
  } finally {
    frame.remove()
  }
}

/** `id`: the one passkey this request can use, when the request names it. */
export async function askBrowser<T>(
  call: (credentials: CredentialsContainer) => Promise<T>,
  signal?: AbortSignal,
  id?: string,
): Promise<T> {
  if (id && directIds().includes(id)) {
    try {
      return await throughFrame(call, signal, undefined)
    } catch (error) {
      // Cancelled, or the passkey is no longer where it was: ask the usual way next time.
      setDirect(id, false)
      throw error
    }
  }

  try {
    return await call(window.navigator.credentials)
  } catch (error) {
    if (!unfocused(error)) throw error

    return throughFrame(call, signal, error)
  }
}

/** `navigator.credentials.get` with the fallback above, in the shape signing libraries accept. */
export function browserGet(signal?: AbortSignal, id?: string) {
  return (request?: unknown) =>
    askBrowser((credentials) => credentials.get(request as CredentialRequestOptions), signal, id)
}

// if baseUrl path doesn't ends with /, this path will be not prepended to passed pathname for new URL(input, base)
import { CancellationError, CancellationToken } from "builder-util-runtime"
import { URL } from "url"

/** @internal */
export function newBaseUrl(url: string): URL {
  const result = new URL(url)
  if (!result.pathname.endsWith("/")) {
    result.pathname += "/"
  }
  return result
}

// addRandomQueryToAvoidCaching is false by default because in most cases URL already contains version number,
// so, it makes sense only for Generic Provider for channel files
export function newUrlFromBase(pathname: string, baseUrl: URL, addRandomQueryToAvoidCaching = false): URL {
  const result = new URL(pathname, baseUrl)
  // search is not propagated (search is an empty string if not specified)
  const search = baseUrl.search
  if (search != null && search.length !== 0) {
    result.search = search
  } else if (addRandomQueryToAvoidCaching) {
    result.search = `noCache=${Date.now().toString(32)}`
  }
  return result
}

export function getChannelFilename(channel: string): string {
  return `${channel}.yml`
}

/**
 * A differential download that failed because the user cancelled it must surface as a cancellation, not fall back to a
 * full download: rethrows a {@link CancellationError}, or throws one when the token was cancelled and the failure is a
 * side effect of that (e.g. an aborted request). Returns normally for any other failure.
 * @internal
 */
export function throwIfCancelled(error: unknown, cancellationToken: CancellationToken): void {
  if (error instanceof CancellationError) {
    throw error
  }
  if (cancellationToken.cancelled) {
    throw new CancellationError()
  }
}

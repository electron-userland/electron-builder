import { BinaryToTextEncoding, createHash, Hash, randomBytes, scryptSync } from "crypto"
import { sleep } from "./retry.js"
import _debug from "debug"
import { createWriteStream } from "fs"
import { IncomingMessage, OutgoingHttpHeader, OutgoingHttpHeaders, RequestOptions } from "http"
import { isIPv4, Socket } from "net"
import { Transform } from "stream"
import { URL } from "url"
import { Nullish } from "./index.js"
import { CancellationToken } from "./CancellationToken.js"
import { newError } from "./error.js"
import { deepAssign } from "./objects.js"
import { ProgressCallbackTransform, ProgressInfo } from "./ProgressCallbackTransform.js"

const debug = _debug("electron-builder")

// ── Sensitive-data registries ────────────────────────────────────────────────

// Normalise a header or field name: lowercase + strip all separators (- and _).
// Shared by both registries so lookup is always separator-agnostic.
const normalizeName = (name: string): string => name.toLowerCase().replace(/[-_]/g, "")

// HTTP header names (normalised) of well-known credentials. The default policy leaves them off a redirect to another origin like every header
// not in CROSS_ORIGIN_REDIRECT_HEADERS, but does not report them to onDropped (see createDefaultCrossOriginHeaderPolicy): no server expects
// them to follow a redirect to another origin, so leaving them out needs no warning. Stored normalised; lookup normalises the key with normalizeName().
const UNREPORTED_CREDENTIAL_HEADERS: ReadonlySet<string> = new Set([
  "authorization",
  "proxyauthorization",
  "privatetoken",
  "xapikey",
  "xauthtoken",
  "xaccesstoken",
  "xgitlabtoken",
  "cookie",
  "xcsrftoken",
])

/** A request, or a redirect, from one origin to another (see {@link HttpExecutor.isCrossOrigin}). */
export interface CrossOriginHop {
  /** The URL the request's headers are meant for: the update feed, or the URL that redirected. */
  readonly from: URL
  /** The URL on the other origin. */
  readonly to: URL
}

/**
 * Chooses the request headers a hop to another origin sends: gets the headers the request is about to send (a copy) and returns the ones
 * to send. A throw fails the request. Afterwards the request's own headers ({@link ApiRequestOptions.ownHeaders}) that it left out, and the
 * default `User-Agent` and `Cache-Control` of {@link configureRequestOptions}, are added back.
 */
export type CrossOriginHeaderPolicy = (headers: OutgoingHttpHeaders, hop: CrossOriginHop) => OutgoingHttpHeaders

// The request headers (lowercase) that an HttpExecutor without a cross-origin header policy of its own sends on a redirect to another origin:
// content negotiation, caching, conditional and range requests, and the description of the request's body, which a redirect sends again.
// None of them carries a credential.
const CROSS_ORIGIN_REDIRECT_HEADERS: ReadonlySet<string> = new Set([
  "accept",
  "accept-encoding",
  "accept-language",
  "cache-control",
  "content-encoding",
  "content-language",
  "content-length",
  "content-type",
  "if-match",
  "if-modified-since",
  "if-none-match",
  "if-range",
  "if-unmodified-since",
  "pragma",
  "range",
  "user-agent",
])

/**
 * The cross-origin header policy of an HttpExecutor without one of its own, such as electron-builder's publishers: it sends only `Accept`,
 * `Accept-Encoding`, `Accept-Language`, `Cache-Control`, `Content-Encoding`, `Content-Language`, `Content-Length`, `Content-Type`, `If-Match`,
 * `If-Modified-Since`, `If-None-Match`, `If-Range`, `If-Unmodified-Since`, `Pragma`, `Range` and `User-Agent`, which carry no credential, and
 * leaves every other header, a custom one too, on the original origin. `onDropped` gets the lowercase names of the headers it leaves out,
 * never their values, when there are any, except the well-known credential headers `Authorization`, `Proxy-Authorization`, `Cookie`,
 * `PRIVATE-TOKEN`, `X-Api-Key`, `X-Auth-Token`, `X-Access-Token`, `X-GitLab-Token` and `X-CSRF-Token` (with any `-` or `_` separators).
 */
export function createDefaultCrossOriginHeaderPolicy(onDropped?: (headerNames: ReadonlyArray<string>, hop: CrossOriginHop) => void): CrossOriginHeaderPolicy {
  return (headers, hop) => {
    const isSent = (name: string) => CROSS_ORIGIN_REDIRECT_HEADERS.has(name.toLowerCase())
    if (onDropped != null) {
      const droppedNames = Object.entries(headers)
        .filter(([name, value]) => value != null && !isSent(name) && !UNREPORTED_CREDENTIAL_HEADERS.has(normalizeName(name)))
        .map(([name]) => name.toLowerCase())
      if (droppedNames.length !== 0) {
        onDropped([...new Set(droppedNames)], hop)
      }
    }
    return filterHeaders(headers, isSent)
  }
}

const defaultCrossOriginHeaderPolicy = createDefaultCrossOriginHeaderPolicy()

/**
 * A copy of the headers of `headers` that `keep` accepts. Built with {@link deepAssign}, which never assigns `__proto__`, `constructor` or
 * `prototype`: a header name, from a server, the app or a provider, cannot reach an object's prototype. Every header object built from
 * another one by name goes through here.
 */
export function filterHeaders(headers: OutgoingHttpHeaders, keep: (name: string, value: OutgoingHttpHeaders[string]) => boolean): OutgoingHttpHeaders {
  return deepAssign<OutgoingHttpHeaders>({}, Object.fromEntries(Object.entries(headers).filter(([name, value]) => keep(name, value))))
}

// Substrings: a field name containing any of these (after normalization) is redacted.
const SENSITIVE_FIELD_PATTERNS: string[] = ["token", "password", "secret", "authorization", "credential", "apikey", "passphrase", "auth"] as const

// Suffixes: a field name ending with any of these (after normalization) is redacted.
// Intentionally greedy — "publicKey" is also stripped; over-stripping debug logs is
// acceptable, under-stripping a credential is not.
const SENSITIVE_FIELD_SUFFIXES: string[] = ["key"] as const

/**
 * Register an additional substring pattern used by {@link safeStringifyJson} to
 * identify sensitive field names. Input is normalized (lowercased, separators stripped).
 * Intended for custom publishers that store credentials under non-standard field names.
 */
export function addSensitiveFieldPattern(pattern: string): void {
  SENSITIVE_FIELD_PATTERNS.push(pattern.toLowerCase().replace(/[-_]/g, ""))
}

/** The most bytes `downloadToBuffer` holds in memory by default: 500 MB. */
const MAX_BUFFER_DOWNLOAD_SIZE = 524288000

export interface RequestHeaders extends OutgoingHttpHeaders {
  [key: string]: OutgoingHttpHeader | undefined
}

/** The options of an API request, see {@link HttpExecutor.request}. */
export interface ApiRequestOptions extends RequestOptions {
  /**
   * The largest body, in bytes, read into memory (set by electron-updater for update info, which is parsed before it is verified):
   * a larger response fails the request with `ERR_UPDATER_RESPONSE_TOO_LARGE` and aborts it. Applies when it is a finite number of at
   * least 0, and is kept on redirects, whose options are copied from these.
   */
  maxResponseSize?: number

  /**
   * The headers of `headers` the request's sender builds for this request itself, such as `Accept` or `Range`: a hop to another origin adds
   * back the ones its {@link CrossOriginHeaderPolicy} left out, so the policy decides only the other headers. Kept on redirects.
   */
  ownHeaders?: OutgoingHttpHeaders | null

  /**
   * Set by {@link HttpExecutor.prepareRedirectUrlOptions} on a redirect's options when a URL of the redirect chain so far is not on a loopback
   * host (see {@link isLoopbackHostname}): electron-updater rejects a redirect from such a host to a loopback one.
   */
  redirectedFromNonLoopback?: boolean
}

export interface DownloadOptions {
  readonly headers?: OutgoingHttpHeaders | null
  /** The request's own headers, part of `headers` too: see {@link ApiRequestOptions.ownHeaders}. */
  readonly ownHeaders?: OutgoingHttpHeaders | null
  readonly sha2?: string | null
  readonly sha512?: string | null
  /**
   * The most bytes a download accepts (electron-updater sets it to the `size` of the file in the update info for a full download): once
   * more arrive, the download fails with `ERR_UPDATER_DOWNLOAD_SIZE_EXCEEDED` and its request is aborted. Applies only when it is a number
   * of at least 0: any other value, such as a `size` of another type read from a manifest, sets no limit of its own.
   */
  readonly maxSize?: number | null

  readonly cancellationToken: CancellationToken

  // noinspection JSUnusedLocalSymbols
  onProgress?: (progress: ProgressInfo) => void
}

export function createHttpError(response: IncomingMessage, description: any | null = null) {
  return new HttpError(
    response.statusCode || -1,
    `${response.statusCode} ${response.statusMessage}` +
      (description == null ? "" : "\n" + JSON.stringify(description, null, "  ")) +
      "\nHeaders: " +
      safeStringifyJson(response.headers),
    description
  )
}

const HTTP_STATUS_CODES = new Map<number, string>([
  [429, "Too many requests"],
  [400, "Bad request"],
  [403, "Forbidden"],
  [404, "Not found"],
  [405, "Method not allowed"],
  [406, "Not acceptable"],
  [408, "Request timeout"],
  [413, "Request entity too large"],
  [500, "Internal server error"],
  [502, "Bad gateway"],
  [503, "Service unavailable"],
  [504, "Gateway timeout"],
  [505, "HTTP version not supported"],
])

export class HttpError extends Error {
  constructor(
    readonly statusCode: number,
    message = `HTTP error: ${HTTP_STATUS_CODES.get(statusCode) || statusCode}`,
    readonly description: any | null = null
  ) {
    super(message)

    this.name = "HttpError"
    ;(this as NodeJS.ErrnoException).code = `HTTP_ERROR_${statusCode}`
  }

  isServerError() {
    return this.statusCode >= 500 && this.statusCode <= 599
  }
}

export function parseJson(result: Promise<string | null>) {
  return result.then(it => (it == null || it.length === 0 ? null : JSON.parse(it)))
}

interface Request {
  abort: () => void
  end: (data?: Buffer) => void
}
export abstract class HttpExecutor<T extends Request> {
  protected readonly maxRedirects = 10

  /**
   * @param crossOriginHeaderPolicy chooses the headers each redirect to another origin sends on; the default sends only the headers that carry
   * no credential, such as `Accept`, `Content-Type`, `Range` and `User-Agent`, and leaves every other one, a custom one too, on the original origin.
   */
  constructor(readonly crossOriginHeaderPolicy: CrossOriginHeaderPolicy = defaultCrossOriginHeaderPolicy) {}

  request(options: ApiRequestOptions, cancellationToken: CancellationToken = new CancellationToken(), data?: { [name: string]: any } | null): Promise<string | null> {
    configureRequestOptions(options)
    const json = data == null ? undefined : JSON.stringify(data)
    const encodedData = json ? Buffer.from(json) : undefined
    if (encodedData != null) {
      if (debug.enabled) {
        debug(safeStringifyJson(data))
      }
      const { headers, ...opts } = options
      options = {
        method: "post",
        headers: {
          "Content-Type": "application/json",
          "Content-Length": encodedData.length,
          ...headers,
        },
        ...opts,
      }
    }
    return this.doApiRequest(options, cancellationToken, it => it.end(encodedData))
  }

  doApiRequest(
    options: ApiRequestOptions,
    cancellationToken: CancellationToken,
    requestProcessor: (request: T, reject: (error: Error) => void) => void,
    redirectCount = 0
  ): Promise<string> {
    if (debug.enabled) {
      const { headers: _headers, auth: _auth, ...safeOptions } = options as any
      debug(`Request: ${safeStringifyJson(safeOptions)}`)
    }

    return cancellationToken.createPromise<string>((resolve, reject, onCancel) => {
      const request = this.createRequest(options, (response: any) => {
        try {
          this.handleResponse(response, options, cancellationToken, resolve, reject, redirectCount, requestProcessor, () => request.abort())
        } catch (e: any) {
          reject(e)
        }
      })
      this.addErrorAndTimeoutHandlers(request, reject, options.timeout)
      this.addRedirectHandlers(request, options, reject, redirectCount, options => {
        this.doApiRequest(options, cancellationToken, requestProcessor, redirectCount + 1)
          .then(resolve)
          .catch(reject)
      })
      requestProcessor(request, reject)
      onCancel(() => request.abort())
    })
  }

  /**
   * Follows the redirects of `request` when it reports them as events instead of 3xx responses (Electron's `net` with
   * `redirect: "manual"`, see ElectronHttpExecutor): the request is aborted and `handler` gets the options for the redirect
   * target from {@link HttpExecutor.prepareRedirectUrlOptions} (with {@link HttpExecutor.crossOriginHeaderPolicy}), or `reject` gets the too-many-redirects error when
   * `redirectCount`, the number of redirects already followed, has reached the limit. Node.js requests answer a redirect
   * with a 3xx response, so this does nothing here.
   */
  // noinspection JSUnusedLocalSymbols
  // eslint-disable-next-line
  addRedirectHandlers(request: any, options: ApiRequestOptions, reject: (error: Error) => void, redirectCount: number, handler: (options: ApiRequestOptions) => void) {
    // not required for NodeJS
  }

  addErrorAndTimeoutHandlers(request: any, reject: (error: Error) => void, timeout = 60 * 1000) {
    this.addTimeOutHandler(request, reject, timeout)
    request.on("error", reject)
    request.on("aborted", () => {
      reject(new Error("Request has been aborted by the server"))
    })
  }

  private handleResponse(
    response: IncomingMessage,
    options: ApiRequestOptions,
    cancellationToken: CancellationToken,
    resolve: (data?: any) => void,
    reject: (error: Error) => void,
    redirectCount: number,
    requestProcessor: (request: T, reject: (error: Error) => void) => void,
    abort: () => void
  ) {
    if (debug.enabled) {
      const { headers: _headers, auth: _auth, ...safeOptions } = options as any
      debug(`Response: ${response.statusCode} ${response.statusMessage}, request options: ${safeStringifyJson(safeOptions)}`)
    }

    // we handle any other >= 400 error on request end (read detailed message in the response body)
    if (response.statusCode === 404) {
      // error is clear, we don't need to read detailed error description
      reject(
        createHttpError(
          response,
          `method: ${options.method || "GET"} url: ${options.protocol || "https:"}//${options.hostname}${options.port ? `:${options.port}` : ""}${urlWithoutQuery(options.path ?? "")}

Please double check that your authentication token is correct. Due to security reasons, actual status maybe not reported, but 404.
`
        )
      )
      return
    } else if (response.statusCode === 204) {
      // on DELETE request
      resolve()
      return
    }

    const code = response.statusCode ?? 0
    const shouldRedirect = code >= 300 && code < 400
    const redirectUrl = safeGetHeader(response, "location")
    if (shouldRedirect && redirectUrl != null) {
      if (redirectCount >= this.maxRedirects) {
        reject(this.createMaxRedirectError())
        return
      }

      this.doApiRequest(HttpExecutor.prepareRedirectUrlOptions(redirectUrl, options, this.crossOriginHeaderPolicy), cancellationToken, requestProcessor, redirectCount + 1)
        .then(resolve)
        .catch(reject)
      return
    }

    response.setEncoding("utf8")

    const limit = options.maxResponseSize
    const maxResponseSize = limit != null && Number.isFinite(limit) && limit >= 0 ? limit : null
    let data = ""
    let size = 0
    let isTooLarge = false
    response.on("error", reject)
    response.on("data", (chunk: string) => {
      if (isTooLarge) {
        return
      }
      if (maxResponseSize != null) {
        size += Buffer.byteLength(chunk)
        if (size > maxResponseSize) {
          isTooLarge = true
          data = ""
          reject(
            newError(
              // the path without its query, which can carry credentials
              `Response from ${options.protocol || "https:"}//${options.hostname}${options.port ? `:${options.port}` : ""}${(options.path ?? "").replace(/[?#].*$/s, "")} exceeds the maximum allowed size of ${maxResponseSize} bytes`,
              "ERR_UPDATER_RESPONSE_TOO_LARGE"
            )
          )
          abort()
          return
        }
      }
      data += chunk
    })
    response.on("end", () => {
      if (isTooLarge) {
        return
      }
      try {
        if (response.statusCode != null && response.statusCode >= 400) {
          const contentType = safeGetHeader(response, "content-type")
          const isJson = contentType != null && (Array.isArray(contentType) ? contentType.find(it => it.includes("json")) != null : contentType.includes("json"))
          reject(
            createHttpError(
              response,
              `method: ${options.method || "GET"} url: ${options.protocol || "https:"}//${options.hostname}${options.port ? `:${options.port}` : ""}${urlWithoutQuery(options.path ?? "")}

          Data:
          ${isJson ? safeStringifyJson(JSON.parse(data)) : data}
          `
            )
          )
        } else {
          resolve(data.length === 0 ? null : data)
        }
      } catch (e: any) {
        reject(e)
      }
    })
  }

  // noinspection JSUnusedLocalSymbols
  abstract createRequest(options: RequestOptions, callback: (response: any) => void): T

  /**
   * Downloads `url` into memory: at most 500 MB, or `options.maxSize` bytes when that is smaller (see {@link DownloadOptions.maxSize}). A
   * response past the limit fails the download with `ERR_UPDATER_DOWNLOAD_SIZE_EXCEEDED` as soon as it passes it, and its request is
   * aborted before the rest is received.
   */
  async downloadToBuffer(url: URL, options: DownloadOptions): Promise<Buffer> {
    const maxSize = options.maxSize
    const limit = typeof maxSize === "number" && maxSize >= 0 && maxSize < MAX_BUFFER_DOWNLOAD_SIZE ? maxSize : MAX_BUFFER_DOWNLOAD_SIZE
    return await options.cancellationToken.createPromise<Buffer>((resolve, reject, onCancel) => {
      const responseChunks: Buffer[] = []
      const requestOptions = {
        headers: options.headers || undefined,
        ownHeaders: options.ownHeaders,
        // because PrivateGitHubProvider requires HttpExecutor.prepareRedirectUrlOptions logic, so, we need to redirect manually
        redirect: "manual",
      }
      configureRequestUrl(url, requestOptions)
      configureRequestOptions(requestOptions)
      this.doDownload(
        requestOptions,
        {
          destination: null,
          options,
          onCancel,
          callback: error => {
            if (error == null) {
              resolve(Buffer.concat(responseChunks))
            } else {
              reject(error)
            }
          },
          responseHandler: (response, callback, abort) => {
            let receivedLength = 0
            let isDone = false
            const finish = (error: Error | null) => {
              if (isDone) {
                return
              }
              isDone = true
              callback(error)
            }
            response.on("data", (chunk: Buffer) => {
              if (isDone) {
                return
              }
              receivedLength += chunk.length
              if (receivedLength > limit) {
                finish(
                  newError(
                    `Response from ${urlWithoutQuery(url)} exceeds the maximum allowed size of ${limit === MAX_BUFFER_DOWNLOAD_SIZE ? "500 MB" : `${limit} bytes`}`,
                    "ERR_UPDATER_DOWNLOAD_SIZE_EXCEEDED"
                  )
                )
                response.destroy()
                // destroying the response of Electron's net only stops reading it: the request goes on until it is aborted
                abort()
                return
              }
              responseChunks.push(chunk)
            })
            response.on("end", () => {
              finish(null)
            })
          },
        },
        0
      )
    })
  }

  protected doDownload(requestOptions: ApiRequestOptions, options: DownloadCallOptions, redirectCount: number) {
    // a failure of the request (a lost connection, a timeout) goes to whoever reports the failures of the download: the callback, until
    // configurePipes takes the response over and reports them once the destination is closed (see there)
    let reportFailure: (error: Error) => void = options.callback
    const request = this.createRequest(requestOptions, (response: IncomingMessage) => {
      const code = response.statusCode ?? 0
      if (code >= 400) {
        // the body is not used: drain it, so the response ends and releases its socket (see the redirect below)
        response.resume()
        // the path without its query, which can carry credentials (e.g. a signed release asset link)
        const url = `${requestOptions.protocol || "https:"}//${requestOptions.hostname}${urlWithoutQuery(requestOptions.path ?? "")}`
        options.callback(new HttpError(code, `Cannot download "${url}", status ${code}: ${response.statusMessage}`))
        return
      }

      // It is possible for the response stream to fail, e.g. when a network is lost while
      // response stream is in progress. Stop waiting and reject so consumer can catch the error.
      response.on("error", options.callback)

      // Node.js reports a redirect as a 3xx response, Electron's net reports 301/302/303/307/308 as "redirect" events (see
      // addRedirectHandlers) and any other 3xx as a response: a Location on a response that is not 3xx is ignored
      const redirectUrl = code >= 300 && code < 400 ? safeGetHeader(response, "location") : null
      if (redirectUrl != null) {
        // the body of the redirect is not used: drain it, so the response ends and releases its socket, whose timeout would otherwise
        // call back a second time
        response.resume()
        if (redirectCount >= this.maxRedirects) {
          options.callback(this.createMaxRedirectError())
          return
        }
        // a response listener: a throw (from preparing the options, or from sending the new request) would escape as an uncaught
        // exception and the download would never settle
        try {
          const redirectOptions = HttpExecutor.prepareRedirectUrlOptions(redirectUrl, requestOptions, this.crossOriginHeaderPolicy)
          if (redirectOptions.protocol !== "http:" && redirectOptions.protocol !== "https:") {
            throw new Error(`Cannot follow the redirect to the "${redirectOptions.protocol ?? ""}" protocol`)
          }
          this.doDownload(redirectOptions, options, redirectCount + 1)
        } catch (e: unknown) {
          options.callback(e instanceof Error ? e : new Error(`Cannot follow the redirect: ${String(e)}`))
        }
        return
      }

      if (options.responseHandler != null) {
        options.responseHandler(response, options.callback, () => request.abort())
        return
      }
      const resume = options.options.resume
      if (resume != null) {
        const encoding = safeGetHeader(response, "content-encoding")
        if (
          code !== 206 ||
          safeGetHeader(response, "content-range") !== `bytes ${resume.offset}-${resume.size - 1}/${resume.size}` ||
          (encoding != null && String(encoding).toLowerCase() !== "identity")
        ) {
          // Aborting may also report an aborted request. Deliver the range error only once.
          reportFailure = () => {}
          options.callback(newError("The server did not return the requested update range", "ERR_UPDATER_INVALID_DOWNLOAD_RANGE"))
          request.abort()
          return
        }
      }
      reportFailure = configurePipes(options, response, () => request.abort())
    })
    this.addErrorAndTimeoutHandlers(request, error => reportFailure(error), requestOptions.timeout)
    this.addRedirectHandlers(request, requestOptions, options.callback, redirectCount, requestOptions => {
      this.doDownload(requestOptions, options, redirectCount + 1)
    })
    // a cancel aborts the request in flight, or its response would go on downloading into the destination. The promise keeps one cancel
    // handler: a redirect's new request replaces this one, which the redirect has already ended
    options.onCancel(() => request.abort())
    request.end()
  }

  protected createMaxRedirectError() {
    return new Error(`Too many redirects (> ${this.maxRedirects})`)
  }

  private addTimeOutHandler(request: any, callback: (error: Error) => void, timeout: number) {
    request.on("socket", (socket: Socket) => {
      const onTimeout = () => {
        request.abort()
        callback(new Error("Request timed out"))
      }
      socket.setTimeout(timeout, onTimeout)
      // a keep-alive agent keeps the socket after the request and sets its own idle timeout on it: that timeout is not this request's
      request.once("close", () => socket.removeListener("timeout", onTimeout))
    })
  }

  /**
   * Options for the request to `redirectUrl`, redirected from `options`. When the target is on another origin, the headers are the ones
   * `crossOriginHeaderPolicy` chooses with the request's own headers added back (see {@link HttpExecutor.crossOriginHeaders}), and the `auth`
   * option, which Node.js sends as an `Authorization` header for the original origin, is dropped. The default `User-Agent` and
   * `Cache-Control` are set after that (see {@link configureRequestOptions}).
   */
  static prepareRedirectUrlOptions(
    redirectUrl: string,
    options: ApiRequestOptions,
    crossOriginHeaderPolicy: CrossOriginHeaderPolicy = defaultCrossOriginHeaderPolicy
  ): ApiRequestOptions {
    const originalUrl = HttpExecutor.reconstructOriginalUrl(options)
    const parsedRedirectUrl = parseUrl(redirectUrl, options)
    const newOptions: ApiRequestOptions = { ...options }
    // net.request connects to `host` when it is set (where ElectronHttpExecutor moves a `Host` header), else to the hostname
    let hostname = originalUrl.hostname
    try {
      hostname = options.host ? new URL(`http://${options.host}`).hostname : hostname
    } catch {
      // a host that does not parse is not loopback
      hostname = String(options.host)
    }
    if (options.redirectedFromNonLoopback === true || !isLoopbackHostname(hostname)) {
      newOptions.redirectedFromNonLoopback = true
    }
    // the target is hostname and port: Electron's net prefers `host` (where ElectronHttpExecutor moves a `Host` header) over them
    delete newOptions.host

    if (HttpExecutor.isCrossOriginRedirect(originalUrl, parsedRedirectUrl)) {
      if (newOptions.auth != null && debug.enabled) {
        // the origins only: never the credentials
        debug(`Cross-origin redirect (${originalUrl.origin} → ${parsedRedirectUrl.origin}): dropping the request's auth option`)
      }
      // Node's `auth` option becomes a Basic Authorization header on the request, so it is a credential for the original origin: it is
      // never sent on to another origin, whatever the headers are
      delete newOptions.auth
      newOptions.headers = HttpExecutor.crossOriginHeaders(options.headers ?? {}, options.ownHeaders, { from: originalUrl, to: parsedRedirectUrl }, crossOriginHeaderPolicy)
    }
    // after the policy: the default User-Agent and Cache-Control are the executor's own
    return configureRequestOptionsFromUrl(redirectUrl, newOptions)
  }

  /**
   * The headers to send to `hop.to` for a request whose headers are meant for `hop.from`: `headers` itself when `to` is on the same origin
   * (see {@link HttpExecutor.isCrossOrigin}), without calling `crossOriginHeaderPolicy`; else the ones `crossOriginHeaderPolicy` returns,
   * and the request's `ownHeaders` it left out. A `Host` header is never sent to another origin: it is removed before the policy is asked, and
   * from what it returns, since Electron's `net` connects to a `Host` header's value instead of `hop.to`. Never mutates `headers`; what
   * `crossOriginHeaderPolicy` throws fails the request. The headers are copied with {@link filterHeaders}.
   */
  static crossOriginHeaders(
    headers: OutgoingHttpHeaders,
    ownHeaders: OutgoingHttpHeaders | null | undefined,
    hop: CrossOriginHop,
    crossOriginHeaderPolicy: CrossOriginHeaderPolicy
  ): OutgoingHttpHeaders {
    if (!HttpExecutor.isCrossOriginRedirect(hop.from, hop.to)) {
      return headers
    }
    const isNotHost = (name: string) => name.toLowerCase() !== "host"
    const sent = filterHeaders(crossOriginHeaderPolicy(filterHeaders(headers, isNotHost), hop), isNotHost)
    const sentNames = new Set(Object.keys(sent).map(it => it.toLowerCase()))
    const result = { ...sent, ...filterHeaders(ownHeaders ?? {}, (name, value) => value != null && !sentNames.has(name.toLowerCase())) }
    if (debug.enabled) {
      // names only: a value could be a credential
      debug(`Cross-origin request (${hop.from.host} → ${hop.to.host}): sending the headers ${Object.keys(result).join(", ")}`)
    }
    return result
  }

  private static reconstructOriginalUrl(options: RequestOptions): URL {
    const protocol = options.protocol || "https:"
    if (!options.hostname) {
      throw new Error("Missing hostname in request options")
    }
    const hostname = options.hostname
    const port = options.port ? `:${options.port}` : ""
    const path = options.path || "/"
    return new URL(`${protocol}//${hostname}${port}${path}`)
  }

  /**
   * Whether `targetUrl` is on another origin than `originUrl` for the purpose of sending credentials: another host, port or
   * scheme, except an `http` → `https` upgrade of the same host on the default ports.
   */
  static isCrossOrigin(originUrl: URL, targetUrl: URL): boolean {
    return HttpExecutor.isCrossOriginRedirect(originUrl, targetUrl)
  }

  private static isCrossOriginRedirect(originalUrl: URL, redirectUrl: URL): boolean {
    // Case-insensitive hostname comparison
    if (originalUrl.hostname.toLowerCase() !== redirectUrl.hostname.toLowerCase()) {
      return true
    }

    // Special case: allow http -> https redirect on same host with standard ports
    // This matches the behavior of Python requests library for backward compatibility
    // url.port returns an empty string if the port is omitted
    // or explicitly set to the default port for a given protocol.
    if (
      originalUrl.protocol === "http:" &&
      // This can be replaced with `!originalUrl.port`, but for the sake of clarity.
      ["80", ""].includes(originalUrl.port) &&
      redirectUrl.protocol === "https:" &&
      // This can be replaced with `!redirectUrl.port`, but for the sake of clarity.
      ["443", ""].includes(redirectUrl.port)
    ) {
      return false
    }

    // According to RFC 7235, a change in protocol or port constitutes a cross-origin request.
    // Forwarding authentication headers to a different origin can be a security risk.
    // For example, https://example.com:443 and http://example.com:80 are different origins.
    // We only make an exception for HTTP -> HTTPS upgrades on standard ports for backward compatibility.

    // Strip auth on any other protocol change
    if (originalUrl.protocol !== redirectUrl.protocol) {
      return true
    }

    // Strip auth on port change (accounting for default ports)
    const originalPort = originalUrl.port
    const redirectPort = redirectUrl.port
    return originalPort !== redirectPort
  }

  static async retryOnServerError(task: () => Promise<any>, maxRetries = 3): Promise<any> {
    for (let attemptNumber = 0; ; attemptNumber++) {
      try {
        return await task()
      } catch (e: any) {
        if (attemptNumber < maxRetries && ((e instanceof HttpError && e.isServerError()) || e.code === "EPIPE")) {
          await sleep(1000 * (attemptNumber + 1))
          continue
        }
        throw e
      }
    }
  }
}

export interface FileDownloadOptions extends DownloadOptions {
  /** Append only the requested suffix. The caller must verify the assembled file's size and digest. */
  readonly resume?: { readonly offset: number; readonly size: number }
}

export interface DownloadCallOptions {
  /** `abort` aborts the request of `response`, so that the rest of its body is not received. */
  responseHandler: ((response: IncomingMessage, callback: (error: Error | null) => void, abort: () => void) => void) | null
  onCancel: (callback: () => void) => void
  callback: (error: Error | null) => void

  options: FileDownloadOptions

  destination: string | null
}

/**
 * `url` as logs and error messages name it: without its query and fragment, which can carry a credential (such as the signature of a
 * pre-signed URL or a feed token), nor its user info. A relative URL or a request path (such as a `files[].url` of `latest*.yml`) keeps its
 * path.
 */
export function urlWithoutQuery(url: URL | string): string {
  if (url instanceof URL) {
    return `${url.protocol}//${url.host}${url.pathname}`
  }
  // a malformed update info (latest*.yml is parsed without validation) can lack a url: error messages built with it must not throw
  if (typeof url !== "string") {
    return "(no url)"
  }
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    // relative: a path
    return url.replace(/[?#].*$/s, "")
  }
  return `${parsed.protocol}//${parsed.host}${parsed.pathname}`
}

/**
 * The parameter names of a URL query (`query`: the text after its `?`, up to a `#`) as logs name them, decoded like URLSearchParams and
 * each once. A part without a name (without `=` or with nothing before it, such as `?token` or `?=token`) is a value, such as a bare
 * token, and so is a part whose decoded value is empty or only `=` (the base64 padding of a bare token, such as `?YWI=` or `?dGVzdA==`,
 * or `?dGVzdA=%3D` as URLSearchParams writes it back): it is only counted, in a last entry such as `1 value without a name`. A name with
 * an empty value (`?token=`) cannot be told apart from a token with a single `=` of padding, so it is counted too.
 */
export function queryParameterNamesForLog(query: string): Array<string> {
  const parameters = query.split("&").filter(it => it !== "")
  // `&` first, or URLSearchParams drops the leading `?` of a doubled `??`, which URL.searchParams keeps as a name
  const named = [...new URLSearchParams(`&${parameters.filter(it => it.indexOf("=") > 0).join("&")}`)].filter(([, value]) => !/^=*$/.test(value))
  const names = [...new Set(named.map(([name]) => name))]
  const unnamed = parameters.length - named.length
  return unnamed === 0 ? names : [...names, `${unnamed} ${unnamed === 1 ? "value" : "values"} without a name`]
}

function parseUrl(url: string, options: RequestOptions): URL {
  try {
    // Would throw exception if url is not absolute
    return new URL(url)
  } catch {
    // Relative URL - construct base URL from original options
    const hostname = options.hostname
    const protocol = options.protocol || "https:"
    const port = options.port ? `:${options.port}` : ""
    const baseUrl = `${protocol}//${hostname}${port}`
    return new URL(url, baseUrl)
  }
}

export function configureRequestOptionsFromUrl(url: string, options: RequestOptions) {
  const result = configureRequestOptions(options)
  const parsedUrl = parseUrl(url, options)
  configureRequestUrl(parsedUrl, result)
  return result
}

export function configureRequestUrl(url: URL, options: RequestOptions): void {
  options.protocol = url.protocol
  options.hostname = url.hostname
  if (url.port) {
    options.port = url.port
  } else if (options.port) {
    delete options.port
  }
  options.path = url.pathname + url.search
}

export class DigestTransform extends Transform {
  private readonly digester: Hash

  private _actual: string | null = null

  // noinspection JSUnusedGlobalSymbols
  get actual() {
    return this._actual
  }

  isValidateOnEnd = true

  constructor(
    readonly expected: string,
    private readonly algorithm: string = "sha512",
    private readonly encoding: BinaryToTextEncoding = "base64"
  ) {
    super()

    this.digester = createHash(algorithm)
  }

  // noinspection JSUnusedGlobalSymbols
  _transform(chunk: Buffer, encoding: string, callback: any) {
    this.digester.update(chunk)
    callback(null, chunk)
  }

  // noinspection JSUnusedGlobalSymbols
  _flush(callback: any): void {
    this._actual = this.digester.digest(this.encoding)

    if (this.isValidateOnEnd) {
      try {
        this.validate()
      } catch (e: any) {
        callback(e)
        return
      }
    }

    callback(null)
  }

  validate() {
    if (this._actual == null) {
      throw newError("Not finished yet", "ERR_STREAM_NOT_FINISHED")
    }

    if (this._actual !== this.expected) {
      throw newError(`${this.algorithm} checksum mismatch, expected ${this.expected}, got ${this._actual}`, "ERR_CHECKSUM_MISMATCH")
    }

    return null
  }
}

function checkSha2(sha2Header: string | Nullish, sha2: string | Nullish, callback: (error: Error | null) => void): boolean {
  if (sha2Header != null && sha2 != null && sha2Header !== sha2) {
    callback(new Error(`checksum mismatch: expected ${sha2} but got ${sha2Header} (X-Checksum-Sha2 header)`))
    return false
  }
  return true
}

export function safeGetHeader(response: any, headerKey: string) {
  const value = response.headers[headerKey]
  if (value == null) {
    return null
  } else if (Array.isArray(value)) {
    // electron API
    return value.length === 0 ? null : value[value.length - 1]
  } else {
    return value
  }
}

/**
 * electron-builder has emitted base64-encoded sha512 values in latest*.yml since 19.x (2017); hex-encoded values
 * are a legacy back-compat path for pre-19.x manifests or hand-rolled manifests built from raw `sha512sum` output.
 * Detection is unambiguous: base64-encoded sha512 is always 88 characters ending in "==", so it can never match the
 * strict 128-hex-character pattern (and a wrong pick would only fail closed with ERR_CHECKSUM_MISMATCH).
 *
 * Hex-encoded sha512 manifest values are deprecated and support will be removed in v28 — emit base64 instead.
 */
export function detectSha512Encoding(sha512: string): BinaryToTextEncoding {
  const isLegacyHex = sha512.length === 128 && /^[0-9a-fA-F]{128}$/.test(sha512)
  if (isLegacyHex) {
    debug("Deprecation warning: hex-encoded sha512 detected in the update manifest. Hex support is deprecated and will be removed in v28 — emit base64 instead.")
    return "hex"
  }
  return "base64"
}

/**
 * Writes `response` into `options.destination`, taking the response over from doDownload: its failures, which doDownload reports to
 * `options.callback`, are reported once the destination is closed. Returns the function that reports a failure of the download from now
 * on: that one, or `options.callback` when the download has already failed without taking the response over.
 */
function configurePipes(options: DownloadCallOptions, response: IncomingMessage, abort: () => void): (error: Error) => void {
  if (!checkSha2(safeGetHeader(response, "X-Checksum-Sha2"), options.options.sha2, options.callback)) {
    return options.callback
  }
  const destination = options.destination
  if (destination == null) {
    options.callback(new Error("Cannot download into a file: no destination"))
    return options.callback
  }

  const streams: Array<any> = []
  const resume = options.options.resume
  const maxSize = resume?.size ?? options.options.maxSize
  if (typeof maxSize === "number" && maxSize >= 0) {
    let receivedSize = resume?.offset ?? 0
    const sizeLimit = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        receivedSize += chunk.length
        if (receivedSize > maxSize) {
          callback(
            newError(
              `The download is larger than the ${maxSize} bytes declared for it (size in the update info): a full download stops once it receives more bytes than that. Publish the update info generated together with the file, so that its size matches. See https://www.electron.build/docs/migration/v27-runtime-changes#full-downloads-stop-at-the-declared-size`,
              "ERR_UPDATER_DOWNLOAD_SIZE_EXCEEDED"
            )
          )
          return
        }
        callback(null, chunk)
      },
    })
    // a failing pipe destination only unpipes the response: abort the request, so that the rest of the body is not received (destroying
    // the response of Electron's net only stops reading it, the request goes on until it is aborted)
    sizeLimit.on("error", abort)
    streams.push(sizeLimit)
  }
  if (options.options.onProgress != null) {
    const onProgress = options.options.onProgress
    if (resume != null) {
      streams.push(
        new ProgressCallbackTransform(resume.size - resume.offset, options.options.cancellationToken, progress => {
          const transferred = resume.offset + progress.transferred
          onProgress({ ...progress, transferred, total: resume.size, percent: (transferred / resume.size) * 100 })
        })
      )
    } else {
      const contentLength = safeGetHeader(response, "content-length")
      if (contentLength != null) {
        streams.push(new ProgressCallbackTransform(parseInt(contentLength, 10), options.options.cancellationToken, onProgress))
      }
    }
  }

  // Keep the X-Checksum-Sha2 header check above. A suffix cannot be compared with a whole-file
  // digest, so the caller hashes the assembled file after a resumed transfer.
  if (resume == null) {
    const sha512 = options.options.sha512
    if (sha512 != null) {
      streams.push(new DigestTransform(sha512, "sha512", detectSha512Encoding(sha512)))
    } else if (options.options.sha2 != null) {
      streams.push(new DigestTransform(options.options.sha2, "sha256", "hex"))
    }
  }

  const fileOut = createWriteStream(destination, resume == null ? undefined : { flags: "a" })
  streams.push(fileOut)

  // A failure is reported once the destination is closed. createWriteStream opens the file asynchronously: reported before, a caller
  // that removes the partly written file (electron-updater empties pending/) can run before that open creates it and leave it behind,
  // and on Windows a file that is still open cannot be removed. The first failure is the download's: the abort that a failed stream
  // leads to (the size limit's) fails the response and the request too.
  let failure: Error | null = null
  const fail = (error: Error) => {
    if (failure != null) {
      return
    }
    failure = error
    fileOut.close(() => {
      if (!options.options.cancellationToken.cancelled) {
        options.callback(error)
      }
    })
  }
  response.removeListener("error", options.callback)
  response.on("error", fail)
  let lastStream = response
  for (const stream of streams) {
    stream.on("error", fail)
    lastStream = lastStream.pipe(stream)
  }

  // .pipe() does not pass a failure of its source on: a response that errors or is aborted before its end (lost connection,
  // a request timeout, Electron's request.abort() destroying it) would leave the transforms and fileOut, and with it the
  // destination's file descriptor, open for the life of the process. The error itself is reported by whoever ended it.
  let isResponseEnded = false
  response.on("end", () => {
    isResponseEnded = true
  })
  const destroyStreams = () => {
    if (!isResponseEnded) {
      for (const stream of streams) {
        stream.destroy()
      }
    }
  }
  response.on("error", destroyStreams)
  response.on("aborted", destroyStreams)
  response.on("close", destroyStreams)

  fileOut.on("finish", () => {
    fileOut.close(() => {
      // a failure of fileOut after "finish" (its close) is reported by `fail`
      if (failure == null) {
        options.callback(null)
      }
    })
  })
  return fail
}

export function configureRequestOptions(options: RequestOptions, token?: string | null, method?: "GET" | "DELETE" | "PUT" | "POST"): RequestOptions {
  if (method != null) {
    options.method = method
  }

  options.headers = { ...options.headers }
  const headers = options.headers

  if (token != null) {
    ;(headers as any).authorization = token.startsWith("Basic") || token.startsWith("Bearer") ? token : `token ${token}`
  }
  if (headers["User-Agent"] == null) {
    headers["User-Agent"] = "electron-builder"
  }

  if (method == null || method === "GET" || headers["Cache-Control"] == null) {
    headers["Cache-Control"] = "no-cache"
  }

  // do not specify for node (in any case we use https module)
  if (options.protocol == null && (process.versions as any).electron != null) {
    options.protocol = "https:"
  }
  return options
}

/**
 * Whether `hostname` (a URL hostname: an IPv6 address may be in brackets) names the loopback interface: `localhost`, an address
 * in `127.0.0.0/8` or `::1`. A plain `http` update feed on such a host never leaves the machine.
 */
export function isLoopbackHostname(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[(.*)\]$/, "$1")
  return host === "localhost" || host === "::1" || (isIPv4(host) && host.startsWith("127."))
}

export function isSensitiveFieldName(name: string): boolean {
  const normalized = normalizeName(name)
  return SENSITIVE_FIELD_PATTERNS.some(p => normalized.includes(p)) || SENSITIVE_FIELD_SUFFIXES.some(s => normalized.endsWith(s))
}

// The key of the fingerprints of this process, created on first use and never logged
let fingerprintKey: Buffer | null = null

/** What a sensitive value is logged as when its fingerprint cannot be computed. */
export const REDACTED_VALUE = "<redacted>"

// The data given to safeStringifyJson can come from a server (an error response body or its headers), with any number of sensitive
// values: each fingerprint takes a few milliseconds of synchronous work, so one call computes at most this many
const MAX_FINGERPRINTS_PER_CALL = 16

/**
 * Stands in for a secret (a password, token or key) in logs and error messages: a fingerprint that is the same for the same
 * value within this process, so log lines can be compared, but that cannot be checked against guesses offline, since it is
 * keyed with a random secret of this process. Derived with scrypt at a low cost: it runs whenever a secret is logged, and
 * {@link safeStringifyJson} computes at most 16 fingerprints per call by default, logging the other values
 * as {@link REDACTED_VALUE}. Never throws: it returns {@link REDACTED_VALUE} when the fingerprint cannot be computed.
 */
export function hashSensitiveValue(value: string): string {
  try {
    if (fingerprintKey == null) {
      fingerprintKey = randomBytes(32)
    }
    const fingerprint = scryptSync(String(value), fingerprintKey, 16, { N: 1024, r: 8, p: 1 }).toString("hex")
    return `${fingerprint} (redacted fingerprint)`
  } catch {
    return REDACTED_VALUE
  }
}

/**
 * The JSON of `data` with the values of sensitive fields (and of `skippedNames`) replaced: a string by its fingerprint (see
 * {@link hashSensitiveValue}), anything else by a placeholder. At most `maxFingerprints` (by default 16) values are fingerprinted, the other
 * sensitive strings are written as {@link REDACTED_VALUE}: a caller that uses the result as an identity key passes
 * `Number.POSITIVE_INFINITY`, so data that differ in any sensitive value give different keys.
 */
export function safeStringifyJson(data: any, skippedNames?: Set<string>, maxFingerprints: number = MAX_FINGERPRINTS_PER_CALL): string {
  let fingerprintCount = 0
  return JSON.stringify(
    data,
    (name, value) => {
      if (isSensitiveFieldName(name) || (skippedNames != null && skippedNames.has(name))) {
        if (typeof value !== "string") {
          return "<stripped sensitive data>"
        }
        return fingerprintCount++ < maxFingerprints ? hashSensitiveValue(value) : REDACTED_VALUE
      }
      return value
    },
    2
  )
}

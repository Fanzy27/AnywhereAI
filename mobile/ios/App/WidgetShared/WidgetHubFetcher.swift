import Foundation

/// Native `URLSession` Hub fetcher used by iOS `WidgetKit` (`TimelineProvider`) and `AnywhereWidgetPlugin.refreshNow()`
/// to pull live Todos, Inbox, and Schedule directly from the user's AnywhereAI Hub without opening the app.
public enum WidgetHubFetcher {
    public struct FetchResult {
        public let ok: Bool
        public let snapshot: WidgetSnapshot
        public let errorCode: String?
        public let errorMessage: String?
    }

    private static let maxBodyBytes = 4 * 1024 * 1024

    private final class NoRedirectDelegate: NSObject, URLSessionTaskDelegate {
        func urlSession(
            _ session: URLSession,
            task: URLSessionTask,
            willPerformHTTPRedirection response: HTTPURLResponse,
            newRequest request: URLRequest,
            completionHandler: @escaping (URLRequest?) -> Void
        ) {
            // Never auto-follow redirects with Authorization: Bearer attached.
            completionHandler(nil)
        }
    }

    public static func isAuthError(_ code: String?) -> Bool {
        code == "E_UNAUTHENTICATED" || code == "E_TOKEN_REVOKED" || code == "E_FORBIDDEN"
    }

    public static func fetch(
        hubUrl rawUrl: String,
        token: String,
        config: WidgetConfig,
        previousSnapshot: WidgetSnapshot,
        source: String = "background",
        timeoutSeconds: TimeInterval = 12,
        now: Date = Date(),
        completion: @escaping (FetchResult) -> Void
    ) {
        let base = rawUrl.trimmingCharacters(in: .whitespacesAndNewlines).trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        guard let baseParsed = URL(string: base),
              let scheme = baseParsed.scheme?.lowercased(),
              (scheme == "https" || scheme == "http"),
              baseParsed.user == nil,
              baseParsed.password == nil,
              !token.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
            completion(failPreserving(previousSnapshot, code: "E_UNAUTHENTICATED", message: "No valid hub credentials", now: now))
            return
        }

        let origin: String
        if let host = baseParsed.host {
            let portPart = baseParsed.port.map { ":\($0)" } ?? ""
            origin = "\(scheme)://\(host)\(portPart)"
        } else {
            origin = base
        }

        let sessionCfg = URLSessionConfiguration.ephemeral
        sessionCfg.timeoutIntervalForRequest = timeoutSeconds
        sessionCfg.timeoutIntervalForResource = timeoutSeconds
        sessionCfg.requestCachePolicy = .reloadIgnoringLocalCacheData
        let session = URLSession(configuration: sessionCfg, delegate: NoRedirectDelegate(), delegateQueue: nil)
        let finish: (FetchResult) -> Void = { result in
            session.finishTasksAndInvalidate()
            completion(result)
        }

        getJson(session: session, urlString: "\(base)/api/v1/docs/sync", token: token) { docsRes in
            if let err = docsRes.errorCode {
                finish(failPreserving(previousSnapshot, code: err, message: docsRes.errorMessage ?? err, now: now))
                return
            }
            guard let docsObj = docsRes.json else {
                finish(failPreserving(previousSnapshot, code: "E_PARSE", message: "Invalid /api/v1/docs/sync response", now: now))
                return
            }

            getJson(session: session, urlString: "\(base)/api/v1/inbox?limit=50", token: token) { inboxRes in
                if isAuthError(inboxRes.errorCode) {
                    finish(failPreserving(previousSnapshot, code: inboxRes.errorCode!, message: inboxRes.errorMessage ?? "Unauthorized", now: now))
                    return
                }
                getJson(session: session, urlString: "\(base)/api/v1/extraction/inbox", token: token) { extRes in
                    if isAuthError(extRes.errorCode) {
                        finish(failPreserving(previousSnapshot, code: extRes.errorCode!, message: extRes.errorMessage ?? "Unauthorized", now: now))
                        return
                    }
                    let docs = WidgetMarkdownParser.parseDocsSyncObject(docsObj)
                    var snap = WidgetMarkdownParser.buildSnapshot(
                        docs: docs,
                        liveInboxObject: inboxRes.json,
                        extractionObject: extRes.json,
                        config: config,
                        lang: previousSnapshot.lang,
                        theme: previousSnapshot.theme,
                        hubOrigin: origin,
                        source: source,
                        now: now
                    )
                    if let inboxErr = inboxRes.errorCode, inboxErr != "E_NOT_FOUND" {
                        snap.lastErrorCode = inboxErr
                        snap.lastErrorMessage = inboxRes.errorMessage
                        snap.lastErrorAt = now.timeIntervalSince1970 * 1000.0
                    }
                    finish(FetchResult(ok: true, snapshot: snap, errorCode: nil, errorMessage: nil))
                }
            }
        }
    }

    private struct HttpJsonResult {
        let json: [String: Any]?
        let errorCode: String?
        let errorMessage: String?
    }

    private static func getJson(
        session: URLSession,
        urlString: String,
        token: String,
        completion: @escaping (HttpJsonResult) -> Void
    ) {
        guard let url = URL(string: urlString) else {
            completion(HttpJsonResult(json: nil, errorCode: "E_VALIDATION", errorMessage: "Invalid URL"))
            return
        }
        var req = URLRequest(url: url)
        req.httpMethod = "GET"
        req.setValue("application/json", forHTTPHeaderField: "Accept")
        req.setValue("no-store", forHTTPHeaderField: "Cache-Control")
        req.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")

        let task = session.dataTask(with: req) { data, response, error in
            if let nsErr = error as NSError? {
                let code = nsErr.code == NSURLErrorTimedOut ? "E_TIMEOUT" : "E_NETWORK"
                completion(HttpJsonResult(json: nil, errorCode: code, errorMessage: sanitize(nsErr.localizedDescription)))
                return
            }
            guard let http = response as? HTTPURLResponse else {
                completion(HttpJsonResult(json: nil, errorCode: "E_NETWORK", errorMessage: "No HTTP response"))
                return
            }
            if let data, data.count > maxBodyBytes {
                completion(HttpJsonResult(json: nil, errorCode: "E_NETWORK", errorMessage: "Response exceeds 4 MiB limit"))
                return
            }
            let parsed = data.flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] }
            if (200..<300).contains(http.statusCode) {
                if let parsed {
                    completion(HttpJsonResult(json: parsed, errorCode: nil, errorMessage: nil))
                } else {
                    completion(HttpJsonResult(json: nil, errorCode: "E_PARSE", errorMessage: "Invalid JSON payload"))
                }
                return
            }
            let serverCode = (parsed?["error"] as? [String: Any])?["code"] as? String ?? parsed?["code"] as? String
            switch http.statusCode {
            case 401:
                completion(HttpJsonResult(json: nil, errorCode: serverCode ?? "E_UNAUTHENTICATED", errorMessage: "HTTP 401 Unauthorized"))
            case 403:
                completion(HttpJsonResult(json: nil, errorCode: serverCode ?? "E_FORBIDDEN", errorMessage: "HTTP 403 Forbidden"))
            case 404:
                completion(HttpJsonResult(json: nil, errorCode: "E_NOT_FOUND", errorMessage: "HTTP 404 Not Found"))
            case 429:
                completion(HttpJsonResult(json: nil, errorCode: "E_RATE_LIMITED", errorMessage: "HTTP 429 Rate Limited"))
            case 500..<600:
                completion(HttpJsonResult(json: nil, errorCode: "E_HTTP_5XX", errorMessage: "HTTP \(http.statusCode) Server Error"))
            default:
                completion(HttpJsonResult(json: nil, errorCode: serverCode ?? "E_HTTP_\(http.statusCode)", errorMessage: "HTTP \(http.statusCode)"))
            }
        }
        task.resume()
    }

    private static func failPreserving(_ prev: WidgetSnapshot, code: String, message: String, now: Date) -> FetchResult {
        var kept = prev
        kept.lastErrorCode = code
        kept.lastErrorMessage = sanitize(message)
        kept.lastErrorAt = now.timeIntervalSince1970 * 1000.0
        return FetchResult(ok: false, snapshot: kept, errorCode: code, errorMessage: kept.lastErrorMessage)
    }

    private static func sanitize(_ msg: String) -> String {
        let redacted = msg.replacingOccurrences(of: #"(?i)bearer\s+\S+"#, with: "Bearer [redacted]", options: .regularExpression)
        return String(redacted.prefix(160))
    }
}

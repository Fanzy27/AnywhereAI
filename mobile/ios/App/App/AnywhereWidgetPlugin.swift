import Capacitor
import Foundation
import UIKit
import WidgetKit

/// Local Capacitor 7 plugin bridging AnywhereAI Web UI <-> iOS WidgetKit via App Group shared container.
@objc(AnywhereWidgetPlugin)
public class AnywhereWidgetPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "AnywhereWidgetPlugin"
    public let jsName = "AnywhereWidget"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "getStatus", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "syncSnapshot", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "clearCredentials", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "refreshNow", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "requestPinWidget", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "openAppSettings", returnType: CAPPluginReturnPromise)
    ]

    private let store = WidgetSharedStore.shared
    private let workQueue = DispatchQueue(label: "app.anywhereai.mobile.widget", qos: .utility)

    @objc func getStatus(_ call: CAPPluginCall) {
        let cfg = store.loadConfig()
        let snap = store.loadSnapshot()
        let err = store.loadErrorState()
        let appGroupOk = store.isAppGroupAvailable

        let finish: (Int, Int, Int) -> Void = { todos, inbox, schedule in
            var res: [String: Any] = [
                "platform": "ios",
                "supported": appGroupOk,
                "bridgeAvailable": true,
                "pinSupported": false,
                "appGroupAvailable": appGroupOk,
                "pinnedCounts": [
                    "todos": todos,
                    "inbox": inbox,
                    "schedule": schedule,
                    "total": todos + inbox + schedule
                ],
                "backgroundRestricted": false,
                "ignoringBatteryOptimizations": true,
                "notificationsEnabled": true,
                "hasCredentials": self.store.loadCredentials() != nil,
                "configured": cfg.configured,
                "refreshIntervalMinutes": cfg.refreshIntervalMinutes
            ]
            if snap.generatedAt > 0 && snap.mode == "live" {
                res["lastSyncAt"] = snap.generatedAt
                res["lastRefreshSource"] = snap.source
            }
            if let code = err?.code ?? snap.lastErrorCode {
                res["lastErrorCode"] = code
                res["lastErrorMessage"] = err?.message ?? snap.lastErrorMessage ?? ""
                res["lastErrorAt"] = err?.at ?? snap.lastErrorAt ?? 0
            }
            call.resolve(res)
        }

        if #available(iOS 14.0, *) {
            WidgetCenter.shared.getCurrentConfigurations { result in
                switch result {
                case .success(let infos):
                    let todos = infos.filter { $0.kind == "AnywhereTodoWidget" }.count
                    let inbox = infos.filter { $0.kind == "AnywhereInboxWidget" }.count
                    let schedule = infos.filter { $0.kind == "AnywhereScheduleWidget" }.count
                    finish(todos, inbox, schedule)
                case .failure:
                    finish(0, 0, 0)
                }
            }
        } else {
            finish(0, 0, 0)
        }
    }

    @objc func syncSnapshot(_ call: CAPPluginCall) {
        guard store.isAppGroupAvailable else {
            call.resolve(["ok": false, "code": "E_APP_GROUP_UNAVAILABLE"])
            return
        }

        let cfgObj = call.getObject("config")
        let hubObj = call.getObject("hub")
        let snapObj = call.getObject("snapshot")

        workQueue.async { [weak self] in
            guard let self = self else { return }
            let decoder = JSONDecoder()
            if let cfgObj = cfgObj,
               let data = try? JSONSerialization.data(withJSONObject: cfgObj),
               let cfg = try? decoder.decode(WidgetConfig.self, from: data) {
                _ = self.store.saveConfig(cfg)
            }

            var decodedSnap: WidgetSnapshot?
            if let snapObj = snapObj,
               let data = try? JSONSerialization.data(withJSONObject: snapObj),
               let snap = try? decoder.decode(WidgetSnapshot.self, from: data) {
                decodedSnap = snap
            }
            let isLiveMode = decodedSnap?.mode == "live"

            if let hubObj = hubObj,
               let url = hubObj["url"] as? String, !url.isEmpty,
               let token = hubObj["token"] as? String, !token.isEmpty {
                _ = self.store.saveCredentials(WidgetHubCredentials(url: url, token: token))
            } else if !isLiveMode {
                // Wipe stale Keychain credentials when the web layer explicitly syncs a disconnected state.
                self.store.clearCredentials()
            }

            var syncedAt = Date().timeIntervalSince1970 * 1000.0
            if var snap = decodedSnap {
                if snap.generatedAt <= 0 { snap.generatedAt = syncedAt }
                syncedAt = snap.generatedAt
                _ = self.store.saveSnapshot(snap, clearError: isLiveMode)
            }

            if #available(iOS 14.0, *) {
                WidgetCenter.shared.reloadAllTimelines()
            }

            call.resolve(["ok": true, "syncedAt": syncedAt])
        }
    }

    @objc func clearCredentials(_ call: CAPPluginCall) {
        workQueue.async { [weak self] in
            guard let self = self else { return }
            self.store.clearCredentials()
            if #available(iOS 14.0, *) {
                WidgetCenter.shared.reloadAllTimelines()
            }
            call.resolve(["ok": true])
        }
    }

    @objc func refreshNow(_ call: CAPPluginCall) {
        guard store.isAppGroupAvailable else {
            call.resolve(["ok": false, "code": "E_APP_GROUP_UNAVAILABLE", "message": "iOS App Group container unavailable"])
            return
        }
        guard let creds = store.loadCredentials() else {
            call.resolve(["ok": false, "code": "E_UNAUTHENTICATED", "message": "No server credentials stored"])
            return
        }
        let cfg = store.loadConfig()
        let prev = store.loadSnapshot()
        WidgetHubFetcher.fetch(
            hubUrl: creds.url,
            token: creds.token,
            config: cfg,
            previousSnapshot: prev,
            source: "manual"
        ) { result in
            if result.ok {
                _ = self.store.saveSnapshot(result.snapshot, clearError: true)
                if #available(iOS 14.0, *) {
                    WidgetCenter.shared.reloadAllTimelines()
                }
                call.resolve([
                    "ok": true,
                    "syncedAt": result.snapshot.generatedAt,
                    "counts": [
                        "todos": result.snapshot.todosTotalOpen,
                        "inbox": result.snapshot.inboxTotalCount,
                        "events": result.snapshot.eventsTotalCount
                    ]
                ])
            } else {
                _ = self.store.saveSnapshot(result.snapshot, clearError: false)
                if #available(iOS 14.0, *) {
                    WidgetCenter.shared.reloadAllTimelines()
                }
                call.resolve([
                    "ok": false,
                    "code": result.errorCode ?? "E_NETWORK",
                    "message": result.errorMessage ?? "Refresh failed"
                ])
            }
        }
    }

    @objc func requestPinWidget(_ call: CAPPluginCall) {
        // iOS does not expose programmatic Home Screen widget pinning; users add from Widget Gallery.
        call.resolve([
            "ok": false,
            "status": "ios_manual_add"
        ])
    }

    @objc func openAppSettings(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            if let url = URL(string: UIApplication.openSettingsURLString), UIApplication.shared.canOpenURL(url) {
                UIApplication.shared.open(url, options: [:]) { ok in
                    call.resolve(["ok": ok])
                }
            } else {
                call.resolve(["ok": false])
            }
        }
    }
}

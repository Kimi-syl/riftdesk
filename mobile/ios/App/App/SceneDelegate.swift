import UIKit
import Capacitor

/// Owns the app window and hosts Capacitor's bridge view controller as the window root.
///
/// Capacitor's CAPBridgeViewController is designed to be a root/contained UIKit view controller.
/// Wrapping it in SwiftUI's `UIViewControllerRepresentable` (a UIHostingController parent) crashed
/// under UIKit when WebKit added child view controllers (for example on DOM fullscreen requests):
/// "child view controller should have parent view controller:(null) but actual parent is UIHostingController".
class SceneDelegate: UIResponder, UIWindowSceneDelegate {
    var window: UIWindow?

    func scene(
        _ scene: UIScene,
        willConnectTo session: UISceneSession,
        options connectionOptions: UIScene.ConnectionOptions
    ) {
        guard let windowScene = scene as? UIWindowScene else { return }
        let window = UIWindow(windowScene: windowScene)
        window.backgroundColor = UIColor(red: 5.0 / 255.0, green: 7.0 / 255.0, blue: 13.0 / 255.0, alpha: 1.0)
        window.rootViewController = RiftBridgeController()
        self.window = window
        window.makeKeyAndVisible()

        // Cold-start deep links / universal links go to Capacitor.
        for context in connectionOptions.urlContexts {
            SceneDelegateProxy.shared.handle(openURL: context.url)
        }
        for activity in connectionOptions.userActivities {
            SceneDelegateProxy.shared.handle(userActivity: activity)
        }
    }

    func scene(_ scene: UIScene, openURLContexts URLContexts: Set<UIOpenURLContext>) {
        for context in URLContexts {
            SceneDelegateProxy.shared.handle(openURL: context.url)
        }
    }

    func scene(_ scene: UIScene, continue userActivity: NSUserActivity) {
        SceneDelegateProxy.shared.handle(userActivity: userActivity)
    }
}

import WebKit
import Security

class RiftBridgeController: CAPBridgeViewController {
    override func capacitorDidLoad() {
        super.capacitorDidLoad()
        webView?.configuration.userContentController.addScriptMessageHandler(
            GatewayLogin(), contentWorld: .page, name: "riftLogin")
    }
}

extension SceneDelegate {
    private func signal(_ active: Bool) {
        let view = (window?.rootViewController as? RiftBridgeController)?.webView
        let name = active ? "rift-active" : "rift-background"
        view?.evaluateJavaScript("window.dispatchEvent(new Event('\(name)'))")
    }

    func sceneDidBecomeActive(_ scene: UIScene) { signal(true) }
    func sceneDidEnterBackground(_ scene: UIScene) { signal(false) }
}

// Accept requests only from the bundled shell. Never redirect credentials,
// expose saved passwords to JavaScript, or override platform TLS checks.
private final class GatewayLogin: NSObject, WKScriptMessageHandlerWithReply, URLSessionTaskDelegate, @unchecked Sendable {
    func urlSession(_ session: URLSession, task: URLSessionTask,
                    willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest,
                    completionHandler: @escaping (URLRequest?) -> Void) {
        completionHandler(nil)
    }

    func userContentController(_ controller: WKUserContentController,
                               didReceive message: WKScriptMessage,
                               replyHandler: @escaping (Any?, String?) -> Void) {
        let origin = message.frameInfo.securityOrigin
        guard message.frameInfo.isMainFrame, origin.protocol == "capacitor", origin.host == "localhost",
              let data = message.body as? [String: String],
              let host = data["host"], let user = data["user"], !user.isEmpty,
              let url = URL(string: "https://\(host)/guacamole/api/tokens"),
              url.host != nil, url.user == nil, url.password == nil,
              url.path == "/guacamole/api/tokens", url.query == nil, url.fragment == nil,
              host == url.host || host == url.host! + ":" + String(url.port ?? 443)
        else { replyHandler(nil, "Invalid gateway"); return }

        let key: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: "com.riftdesk.gateway." + host,
            kSecAttrAccount as String: user
        ]
        if data["forget"] == "yes" {
            let status = SecItemDelete(key as CFDictionary)
            replyHandler(status == errSecSuccess || status == errSecItemNotFound, nil)
            return
        }

        var password = data["password"] ?? ""
        if password.isEmpty {
            var query = key
            query[kSecReturnData as String] = true
            var item: CFTypeRef?
            guard SecItemCopyMatching(query as CFDictionary, &item) == errSecSuccess,
                  let bytes = item as? Data, let saved = String(data: bytes, encoding: .utf8)
            else { replyHandler(["auth": true], nil); return }
            password = saved
        }

        var form = URLComponents()
        form.queryItems = [URLQueryItem(name: "username", value: user),
                           URLQueryItem(name: "password", value: password)]
        var request = URLRequest(url: url, timeoutInterval: 10)
        request.httpMethod = "POST"
        request.setValue("application/x-www-form-urlencoded", forHTTPHeaderField: "Content-Type")
        request.httpBody = form.percentEncodedQuery?.replacingOccurrences(of: "+", with: "%2B").data(using: .utf8)
        let session = URLSession(configuration: .ephemeral, delegate: self, delegateQueue: .main)
        Task { @MainActor in
            defer { session.finishTasksAndInvalidate() }
            do {
                let (bytes, response) = try await session.data(for: request)
                let status = (response as? HTTPURLResponse)?.statusCode ?? 0
                if (400..<500).contains(status) && status != 408 {
                    replyHandler(["auth": true], nil)
                    return
                }
                guard status == 200,
                      let json = try JSONSerialization.jsonObject(with: bytes) as? [String: Any],
                      let token = json["authToken"] as? String,
                      let source = json["dataSource"] as? String
                else { replyHandler(nil, "Gateway unavailable"); return }
                var saved = false
                if data["remember"] == "yes" && data["password"]?.isEmpty == false {
                    let fields: [String: Any] = [
                        kSecValueData as String: Data(password.utf8),
                        kSecAttrAccessible as String: kSecAttrAccessibleWhenUnlockedThisDeviceOnly
                    ]
                    let result = SecItemAdd(key.merging(fields) { _, value in value } as CFDictionary, nil)
                    saved = result == errSecSuccess || (result == errSecDuplicateItem &&
                        SecItemUpdate(key as CFDictionary, fields as CFDictionary) == errSecSuccess)
                }
                replyHandler(["token": token, "source": source, "saved": saved], nil)
            } catch { replyHandler(nil, "Gateway unavailable") }
        }
    }
}

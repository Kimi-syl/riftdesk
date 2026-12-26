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
        window.rootViewController = CAPBridgeViewController()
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

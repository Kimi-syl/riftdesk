//! Native single-scene iPad entry point. All UIKit objects stay on the main
//! thread. A public link can only fill the form, never start a connection.
#[cfg(not(target_os = "ios"))]
fn main() {
    eprintln!("Build this app for an Apple iOS target with scripts/build-ipad.sh");
}

#[cfg(target_os = "ios")]
mod app;
#[cfg(target_os = "ios")]
mod render;
#[cfg(target_os = "ios")]
mod storage;
#[cfg(target_os = "ios")]
mod widgets;

#[cfg(target_os = "ios")]
fn main() {
    use objc2::{ClassType, MainThreadMarker};
    use objc2_foundation::NSString;
    use objc2_ui_kit::UIApplication;
    let mtm = MainThreadMarker::new().expect("UIApplication must launch on the main thread");
    let _ = scene::Scene::class();
    let delegate = NSString::from_class(scene::App::class());
    UIApplication::main(None, Some(&delegate), mtm);
}

#[cfg(target_os = "ios")]
mod scene {
    use crate::app::Controller;
    use objc2::{
        DefinedClass, MainThreadOnly, define_class, msg_send,
        rc::{Allocated, Retained},
    };
    use objc2_foundation::{NSObject, NSObjectProtocol, NSSet};
    use objc2_ui_kit::*;
    use std::cell::OnceCell;

    define_class!(
        #[unsafe(super(NSObject))]
        #[thread_kind = MainThreadOnly]
        #[name = "RiftDelegate"]
        pub struct App;
        unsafe impl NSObjectProtocol for App {}
        unsafe impl UIApplicationDelegate for App {}
    );

    #[derive(Default)]
    pub struct SceneState {
        window: OnceCell<Retained<UIWindow>>,
        root: OnceCell<Retained<Controller>>,
    }

    define_class!(
        #[unsafe(super(NSObject))]
        #[thread_kind = MainThreadOnly]
        #[name = "RiftScene"]
        #[ivars = SceneState]
        pub struct Scene;

        impl Scene {
            #[unsafe(method_id(init))]
            fn init(this: Allocated<Self>) -> Retained<Self> {
                let this = this.set_ivars(SceneState::default());
                // SAFETY: NSObject's designated initializer takes no parameters.
                unsafe { msg_send![super(this), init] }
            }
        }

        unsafe impl NSObjectProtocol for Scene {}
        unsafe impl UIWindowSceneDelegate for Scene {}
        unsafe impl UISceneDelegate for Scene {
            #[unsafe(method(scene:willConnectToSession:options:))]
            fn connect(&self, scene: &UIScene, _session: &UISceneSession, options: &UISceneConnectionOptions) {
                let Some(ws) = scene.downcast_ref::<UIWindowScene>() else { return };
                let window = UIWindow::initWithWindowScene(UIWindow::alloc(self.mtm()), ws);
                let root = Controller::new(self.mtm());
                window.setRootViewController(Some(&root));
                window.makeKeyAndVisible();
                let _ = self.ivars().root.set(root);
                let _ = self.ivars().window.set(window);
                self.open(&options.URLContexts());
            }

            #[unsafe(method(scene:openURLContexts:))]
            fn open_urls(&self, _scene: &UIScene, urls: &NSSet<UIOpenURLContext>) {
                self.open(urls);
            }
            #[unsafe(method(sceneDidBecomeActive:))]
            fn active(&self, _scene: &UIScene) {
                if let Some(c) = self.ivars().root.get() { c.foreground(true); }
            }
            #[unsafe(method(sceneWillResignActive:))]
            fn resign(&self, _scene: &UIScene) {
                if let Some(c) = self.ivars().root.get() { c.foreground(false); }
            }
            #[unsafe(method(sceneDidEnterBackground:))]
            fn background(&self, _scene: &UIScene) {
                if let Some(c) = self.ivars().root.get() { c.foreground(false); }
            }
            #[unsafe(method(sceneDidDisconnect:))]
            fn disconnect(&self, _scene: &UIScene) {
                if let Some(c) = self.ivars().root.get() { c.close(); }
            }
        }
    );

    impl Scene {
        fn open(&self, urls: &NSSet<UIOpenURLContext>) {
            if let Some(root) = self.ivars().root.get()
                && let Some(link) = urls.anyObject().and_then(|u| u.URL().absoluteString())
            {
                root.prefill(&link.to_string());
            }
        }
    }
}

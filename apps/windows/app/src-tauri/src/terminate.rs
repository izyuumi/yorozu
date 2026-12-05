use objc2::{
    class, ffi, msg_send,
    runtime::{AnyClass, AnyObject, Bool, Imp, Sel},
    sel,
};
use std::sync::OnceLock;
use tauri::AppHandle;

const NOW: usize = 1;
const LATER: usize = 2;

static APP: OnceLock<AppHandle> = OnceLock::new();

type ShouldTerminate = extern "C-unwind" fn(*mut AnyObject, Sel, *mut AnyObject) -> usize;

extern "C-unwind" fn should_terminate(_: *mut AnyObject, _: Sel, _: *mut AnyObject) -> usize {
    match APP.get() {
        Some(app) if crate::quit::native_terminate(app) => LATER,
        _ => NOW,
    }
}

pub fn install(app: &AppHandle) -> Result<(), &'static str> {
    let _ = APP.set(app.clone());
    let class = AnyClass::get(c"TaoAppDelegateParent").ok_or("no app delegate class")?;
    // SAFETY: the class exists, the selector is not yet implemented on it, and the function matches the "Q@:@" signature of applicationShouldTerminate:.
    let added = unsafe {
        ffi::class_addMethod(
            class as *const AnyClass as *mut AnyClass,
            sel!(applicationShouldTerminate:),
            std::mem::transmute::<ShouldTerminate, Imp>(should_terminate),
            c"Q@:@".as_ptr(),
        )
    };
    added
        .as_bool()
        .then_some(())
        .ok_or("the app delegate already answers applicationShouldTerminate:")
}

pub fn reply(app: &AppHandle) {
    // SAFETY: runs on the main thread, and NSApplication answers both messages with these argument and return types.
    let replied = app.run_on_main_thread(|| unsafe {
        let ns: *mut AnyObject = msg_send![class!(NSApplication), sharedApplication];
        let _: () = msg_send![ns, replyToApplicationShouldTerminate: Bool::YES];
    });
    if replied.is_err() {
        app.exit(0);
    }
}

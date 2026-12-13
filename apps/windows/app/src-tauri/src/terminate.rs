use objc2::{
    ffi,
    runtime::{AnyClass, AnyObject, Imp, Sel},
    sel, MainThreadMarker,
};
use objc2_app_kit::NSApplication;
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
    let fallback = app.clone();
    let replied = app.run_on_main_thread(move || match MainThreadMarker::new() {
        Some(mtm) => NSApplication::sharedApplication(mtm).replyToApplicationShouldTerminate(true),
        None => fallback.exit(0),
    });
    if replied.is_err() {
        app.exit(0);
    }
}

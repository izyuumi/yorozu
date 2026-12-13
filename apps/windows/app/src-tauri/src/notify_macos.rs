use crate::notify::{
    matching_delivered_ids, Bookkeeper, DeliveredRecord, DeliveryAction, Notifier,
    OpenConversationCallback, PreparedNotification, ReplyNotification,
};
use block2::{DynBlock, RcBlock};
use objc2::{
    define_class, msg_send,
    rc::{autoreleasepool, Retained},
    runtime::{AnyObject, Bool, NSObjectProtocol, ProtocolObject},
    AnyThread, DefinedClass,
};
use objc2_foundation::{ns_string, NSArray, NSBundle, NSDictionary, NSError, NSObject, NSString};
use objc2_user_notifications::{
    UNAuthorizationOptions, UNMutableNotificationContent, UNNotification,
    UNNotificationDismissActionIdentifier, UNNotificationPresentationOptionNone,
    UNNotificationPresentationOptions, UNNotificationRequest, UNNotificationResponse,
    UNNotificationSound, UNUserNotificationCenter, UNUserNotificationCenterDelegate,
};
use std::{
    ptr::NonNull,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
    time::{Instant, SystemTime, UNIX_EPOCH},
};

struct DelegateState {
    bookkeeper: Mutex<Bookkeeper>,
    focused: AtomicBool,
    on_open: OpenConversationCallback,
    started_at: Instant,
}

struct DelegateIvars {
    state: Arc<DelegateState>,
}

define_class!(
    // SAFETY: NSObject has no subclassing requirements and NotificationDelegate does not implement Drop.
    #[unsafe(super(NSObject))]
    #[ivars = DelegateIvars]
    struct NotificationDelegate;

    unsafe impl NSObjectProtocol for NotificationDelegate {}

    unsafe impl UNUserNotificationCenterDelegate for NotificationDelegate {
        #[unsafe(method(userNotificationCenter:willPresentNotification:withCompletionHandler:))]
        fn will_present(
            &self,
            _center: &UNUserNotificationCenter,
            _notification: &UNNotification,
            completion_handler: &DynBlock<dyn Fn(UNNotificationPresentationOptions)>,
        ) {
            let options = if self.ivars().state.focused.load(Ordering::Acquire) {
                UNNotificationPresentationOptionNone
            } else {
                UNNotificationPresentationOptions::Banner
                    | UNNotificationPresentationOptions::List
                    | UNNotificationPresentationOptions::Sound
            };
            completion_handler.call((options,));
        }

        #[unsafe(method(userNotificationCenter:didReceiveNotificationResponse:withCompletionHandler:))]
        fn did_receive(
            &self,
            _center: &UNUserNotificationCenter,
            response: &UNNotificationResponse,
            completion_handler: &DynBlock<dyn Fn()>,
        ) {
            let state = &self.ivars().state;
            let action_id = response.actionIdentifier();
            // SAFETY: UNNotificationDismissActionIdentifier is an immutable Apple framework constant.
            let dismiss_id = unsafe { UNNotificationDismissActionIdentifier };
            if &*action_id != dismiss_id {
                let content = response.notification().request().content();
                let user_info = content.userInfo();
                let conv_id = user_info_string(&user_info, ns_string!("convId"));
                let ref_id = user_info_string(&user_info, ns_string!("ref")).or_else(|| {
                    let tid = content.threadIdentifier().to_string();
                    (!tid.is_empty()).then_some(tid)
                });
                let resolved = {
                    let bookkeeper = state.bookkeeper.lock().unwrap_or_else(|e| e.into_inner());
                    bookkeeper.resolve_conversation(conv_id.as_deref(), ref_id.as_deref())
                };
                if let Some(conv_id) = resolved {
                    (state.on_open)(conv_id);
                }
            }
            completion_handler.call(());
        }
    }
);

impl NotificationDelegate {
    fn new(state: Arc<DelegateState>) -> Retained<Self> {
        let this = Self::alloc().set_ivars(DelegateIvars { state });
        // SAFETY: `this` is freshly allocated with initialized ivars; NSObject::init is the designated initializer.
        unsafe { msg_send![super(this), init] }
    }
}

pub struct MacNotifier {
    state: Arc<DelegateState>,
    _delegate: Option<Retained<NotificationDelegate>>,
}

impl MacNotifier {
    pub fn new(on_open: OpenConversationCallback) -> Self {
        let state = Arc::new(DelegateState {
            bookkeeper: Mutex::new(Bookkeeper::new()),
            focused: AtomicBool::new(false),
            on_open,
            started_at: Instant::now(),
        });
        let delegate = autoreleasepool(|_| {
            let center = notification_center()?;
            let delegate = NotificationDelegate::new(Arc::clone(&state));
            center.setDelegate(Some(ProtocolObject::from_ref(&*delegate)));
            Some(delegate)
        });
        Self {
            state,
            _delegate: delegate,
        }
    }
}

impl Drop for MacNotifier {
    fn drop(&mut self) {
        if self._delegate.is_some() {
            autoreleasepool(|_| {
                if let Some(center) = notification_center() {
                    center.setDelegate(None);
                }
            });
        }
    }
}

impl Notifier for MacNotifier {
    fn notify_reply(&self, reply: ReplyNotification) {
        autoreleasepool(|_| {
            let monotonic_ms =
                u64::try_from(self.state.started_at.elapsed().as_millis()).unwrap_or(u64::MAX);
            let wall_ms = unix_now_ms();
            let action = {
                let mut bookkeeper = self
                    .state
                    .bookkeeper
                    .lock()
                    .unwrap_or_else(|e| e.into_inner());
                bookkeeper.enqueue_reply(&reply, monotonic_ms, wall_ms)
            };
            match action {
                DeliveryAction::Suppressed => {}
                DeliveryAction::RequestAuthorization => {
                    let Some(center) = notification_center() else {
                        let mut bookkeeper = self
                            .state
                            .bookkeeper
                            .lock()
                            .unwrap_or_else(|e| e.into_inner());
                        let _ = bookkeeper.finish_authorization(false);
                        return;
                    };
                    let state = Arc::clone(&self.state);
                    let handler = RcBlock::new(move |granted: Bool, error: *mut NSError| {
                        autoreleasepool(|_| {
                            let allowed = granted.as_bool() && error.is_null();
                            let to_deliver = {
                                let mut bookkeeper =
                                    state.bookkeeper.lock().unwrap_or_else(|e| e.into_inner());
                                bookkeeper.finish_authorization(allowed)
                            };
                            if !to_deliver.is_empty() {
                                if let Some(center) = notification_center() {
                                    for prepared in to_deliver {
                                        let request = build_request(&prepared);
                                        center.addNotificationRequest_withCompletionHandler(
                                            &request, None,
                                        );
                                    }
                                }
                            }
                        });
                    });
                    let options = UNAuthorizationOptions::Alert
                        | UNAuthorizationOptions::Sound
                        | UNAuthorizationOptions::Badge;
                    center.requestAuthorizationWithOptions_completionHandler(options, &handler);
                }
                DeliveryAction::DeliverNow(prepared) => {
                    if let Some(center) = notification_center() {
                        let request = build_request(&prepared);
                        center.addNotificationRequest_withCompletionHandler(&request, None);
                    }
                }
            }
        });
    }

    fn remove_delivered(&self, conv_id: &str, read_up_to_ms: Option<i64>) {
        autoreleasepool(|_| {
            {
                let mut bookkeeper = self
                    .state
                    .bookkeeper
                    .lock()
                    .unwrap_or_else(|e| e.into_inner());
                let _ = bookkeeper.remove_delivered(conv_id, read_up_to_ms);
            }
            let Some(center) = notification_center() else {
                return;
            };
            let conv_id = conv_id.to_owned();
            let handler = RcBlock::new(move |notifications: NonNull<NSArray<UNNotification>>| {
                autoreleasepool(|_| {
                    // SAFETY: UserNotifications supplies a valid NSArray<UNNotification> for the callback duration.
                    let list = unsafe { notifications.as_ref() };
                    let mut records = Vec::with_capacity(list.count());
                    for note in list.iter() {
                        let request = note.request();
                        let content = request.content();
                        let delivered_at_ms =
                            (note.date().timeIntervalSince1970() * 1000.0).round() as i64;
                        records.push(DeliveredRecord {
                            identifier: request.identifier().to_string(),
                            thread_id: content.threadIdentifier().to_string(),
                            conv_id: user_info_string(&content.userInfo(), ns_string!("convId")),
                            delivered_at_ms,
                        });
                    }
                    let ids = matching_delivered_ids(&conv_id, read_up_to_ms, &records);
                    if !ids.is_empty() {
                        if let Some(center) = notification_center() {
                            let ns_ids: Vec<Retained<NSString>> =
                                ids.iter().map(|id| NSString::from_str(id)).collect();
                            let array = NSArray::from_retained_slice(&ns_ids);
                            center.removeDeliveredNotificationsWithIdentifiers(&array);
                        }
                    }
                });
            });
            center.getDeliveredNotificationsWithCompletionHandler(&handler);
        });
    }

    fn set_focused(&self, focused: bool) {
        self.state.focused.store(focused, Ordering::Release);
        let mut bookkeeper = self
            .state
            .bookkeeper
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        bookkeeper.set_focused(focused);
    }
}

fn notification_center() -> Option<Retained<UNUserNotificationCenter>> {
    let bundle = NSBundle::mainBundle();
    let has_id = bundle
        .bundleIdentifier()
        .is_some_and(|id| !id.to_string().is_empty());
    let in_app_bundle = bundle.bundlePath().to_string().ends_with(".app");
    if !has_id || !in_app_bundle {
        return None;
    }
    Some(UNUserNotificationCenter::currentNotificationCenter())
}

fn build_request(prepared: &PreparedNotification) -> Retained<UNNotificationRequest> {
    let content = UNMutableNotificationContent::new();
    content.setTitle(&NSString::from_str(&prepared.title));
    content.setBody(&NSString::from_str(&prepared.body));
    content.setThreadIdentifier(&NSString::from_str(&prepared.thread_id));
    let conv_id = NSString::from_str(&prepared.conv_id);
    let user_info = NSDictionary::from_slices(&[ns_string!("convId")], &[&*conv_id]);
    // SAFETY: NSDictionary<NSString, NSString> holds valid Objective-C objects and setUserInfo: copies it.
    unsafe {
        content.setUserInfo(user_info.cast_unchecked());
    }
    if prepared.play_sound {
        let sound = UNNotificationSound::defaultSound();
        content.setSound(Some(&sound));
    }
    let identifier = NSString::from_str(&prepared.identifier);
    UNNotificationRequest::requestWithIdentifier_content_trigger(&identifier, &content, None)
}

fn user_info_string(dict: &NSDictionary, key: &NSString) -> Option<String> {
    let key_obj: &AnyObject = key;
    dict.objectForKey(key_obj)
        .and_then(|value| value.downcast::<NSString>().ok())
        .map(|s| s.to_string())
}

fn unix_now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .ok()
        .and_then(|d| i64::try_from(d.as_millis()).ok())
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::notify::thread_ref;

    #[test]
    fn builds_unnotification_request_with_thread_id_user_info_and_sound() {
        autoreleasepool(|_| {
            let with_sound = PreparedNotification {
                identifier: "reply:conv-1".into(),
                conv_id: "conv-1".into(),
                thread_id: thread_ref("conv-1"),
                title: "Trip planning".into(),
                body: "First line".into(),
                play_sound: true,
            };
            let request = build_request(&with_sound);
            assert_eq!(request.identifier().to_string(), "reply:conv-1");
            let content = request.content();
            assert_eq!(content.title().to_string(), "Trip planning");
            assert_eq!(content.body().to_string(), "First line");
            assert_eq!(content.threadIdentifier().to_string(), "NlJP2PZ0");
            assert_eq!(
                user_info_string(&content.userInfo(), ns_string!("convId")).as_deref(),
                Some("conv-1")
            );
            assert!(content.sound().is_some());

            let silent = PreparedNotification {
                play_sound: false,
                ..with_sound
            };
            let silent_request = build_request(&silent);
            assert!(silent_request.content().sound().is_none());
        });
    }

    #[test]
    fn unbundled_process_handles_notifier_calls_safely() {
        let notifier = MacNotifier::new(Arc::new(|_| {}));
        notifier.set_focused(false);
        notifier.notify_reply(ReplyNotification {
            conv_id: "conv-1".into(),
            title: "Test".into(),
            text: "Hello".into(),
        });
        notifier.remove_delivered("conv-1", None);
        notifier.set_focused(true);
    }

    #[test]
    fn delegate_class_registers_and_conforms_to_protocol() {
        autoreleasepool(|_| {
            let state = Arc::new(DelegateState {
                bookkeeper: Mutex::new(Bookkeeper::new()),
                focused: AtomicBool::new(false),
                on_open: Arc::new(|_| {}),
                started_at: Instant::now(),
            });
            let delegate = NotificationDelegate::new(state);
            let proto: &ProtocolObject<dyn UNUserNotificationCenterDelegate> =
                ProtocolObject::from_ref(&*delegate);
            assert!(proto.isKindOfClass(<NotificationDelegate as objc2::ClassType>::class()));
        });
    }
}

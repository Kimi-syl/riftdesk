//! No extra full-frame copy on the UIKit thread. Core Graphics retains an
//! immutable frame until both the display and any in-flight drawing finish.
use objc2::rc::Retained;
use objc2_core_graphics::{
    CGBitmapInfo, CGColorRenderingIntent, CGColorSpace, CGDataProvider, CGImage, CGImageAlphaInfo,
};
use objc2_ui_kit::UIImage;
use rift::video::Frame;
use std::{ffi::c_void, ptr::NonNull, sync::Arc};

unsafe extern "C-unwind" fn release_frame(info: *mut c_void, _: NonNull<c_void>, _: usize) {
    // SAFETY: the data provider calls this exactly once with the Arc passed below.
    drop(unsafe { Arc::from_raw(info.cast::<Frame>()) });
}

pub fn image(frame: &Arc<Frame>) -> Option<Retained<UIImage>> {
    let rgb = CGColorSpace::new_device_rgb()?;
    let info = Arc::into_raw(frame.clone()).cast_mut().cast::<c_void>();
    // SAFETY: Frame guarantees exactly width * height * 4 initialized RGBA
    // bytes. The provider's strong reference prevents mutation and reuse.
    let provider = unsafe {
        CGDataProvider::with_data(
            info,
            frame.pixels().as_ptr().cast(),
            frame.pixels().len(),
            Some(release_frame),
        )
    };
    let Some(provider) = provider else {
        // No provider was created to own the reference.
        drop(unsafe { Arc::from_raw(info.cast::<Frame>()) });
        return None;
    };
    // SAFETY: tightly packed 8-bit RGBA with the last byte ignored. A null
    // decode table requests the standard sample range for the color space.
    let image = unsafe {
        CGImage::new(
            frame.width(),
            frame.height(),
            8,
            32,
            frame.width() * 4,
            Some(&rgb),
            CGBitmapInfo::from_bits_retain(CGImageAlphaInfo::NoneSkipLast.0),
            Some(&provider),
            std::ptr::null(),
            true,
            CGColorRenderingIntent::RenderingIntentDefault,
        )
    }?;
    Some(UIImage::imageWithCGImage(&image))
}

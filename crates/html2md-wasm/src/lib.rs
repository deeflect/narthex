mod markdown;
mod parser;
mod search;
use std::borrow::Cow;
use std::sync::atomic::{AtomicUsize, Ordering};

static LAST_LEN: AtomicUsize = AtomicUsize::new(0);
#[no_mangle]
pub extern "C" fn alloc(len: usize) -> *mut u8 {
    Box::into_raw(vec![0u8; len].into_boxed_slice()) as *mut u8
}
/// # Safety
/// The buffer must have been returned by this module with exactly this length.
#[no_mangle]
pub unsafe extern "C" fn dealloc(ptr: *mut u8, len: usize) {
    if !ptr.is_null() {
        drop(Box::from_raw(std::ptr::slice_from_raw_parts_mut(ptr, len)));
    }
}
#[no_mangle]
pub extern "C" fn last_len() -> usize {
    LAST_LEN.load(Ordering::Relaxed)
}
unsafe fn read<'a>(ptr: *const u8, len: usize) -> Cow<'a, str> {
    if len == 0 {
        return Cow::Borrowed("");
    }
    String::from_utf8_lossy(std::slice::from_raw_parts(ptr, len))
}
fn result(s: String) -> *mut u8 {
    LAST_LEN.store(s.len(), Ordering::Relaxed);
    Box::into_raw(s.into_bytes().into_boxed_slice()) as *mut u8
}
/// # Safety
/// Both input ranges must be readable for the duration of the call.
#[no_mangle]
pub unsafe extern "C" fn html_to_markdown(
    html: *const u8,
    len: usize,
    url: *const u8,
    url_len: usize,
) -> *mut u8 {
    result(markdown::convert(&read(html, len), &read(url, url_len)))
}
/// # Safety
/// Both input ranges must be readable for the duration of the call.
#[no_mangle]
pub unsafe extern "C" fn search_markdown(
    corpus: *const u8,
    len: usize,
    query: *const u8,
    query_len: usize,
    max: usize,
) -> *mut u8 {
    result(search::search(
        &read(corpus, len),
        &read(query, query_len),
        max,
    ))
}

#[cfg(test)]
mod tests;

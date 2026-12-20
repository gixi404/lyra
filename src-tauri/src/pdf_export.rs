use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tauri::{AppHandle, Manager, WebviewUrl, WebviewWindow, WebviewWindowBuilder};
use tauri::webview::PageLoadEvent;

static PDF_EXPORT_COUNTER: AtomicU64 = AtomicU64::new(1);

const READY_TITLE: &str = "__LYRA_PRINT_READY__";
const ERROR_TITLE_PREFIX: &str = "__LYRA_PRINT_ERROR__:";

struct WindowCleanupGuard(Option<WebviewWindow>);

impl WindowCleanupGuard {
    fn close_now(&mut self) {
        if let Some(win) = self.0.take() {
            let _ = win.close();
        }
    }
}

impl Drop for WindowCleanupGuard {
    fn drop(&mut self) {
        self.close_now();
    }
}

fn validate_pdf_output_path(output_path: &str) -> Result<PathBuf, String> {
    let trimmed = output_path.trim();
    if trimmed.is_empty() {
        return Err("PDF output path cannot be empty".to_string());
    }

    let path = PathBuf::from(trimmed);
    let is_pdf = path
        .extension()
        .and_then(|ext| ext.to_str())
        .map(|ext| ext.eq_ignore_ascii_case("pdf"))
        .unwrap_or(false);
    if !is_pdf {
        return Err("PDF output path must have a .pdf extension".to_string());
    }

    let parent = path
        .parent()
        .ok_or_else(|| "PDF output path must have a parent directory".to_string())?;
    if !parent.is_dir() {
        return Err(format!(
            "Target directory does not exist: {}",
            parent.display()
        ));
    }

    Ok(path)
}

fn is_allowed_print_url(url: &url::Url) -> bool {
    let path_ok = url.path() == "/print.html";
    match url.scheme() {
        "tauri" => path_ok && url.host_str() == Some("localhost"),
        "http" => {
            path_ok
                && matches!(
                    url.host_str(),
                    Some("localhost") | Some("127.0.0.1") | Some("tauri.localhost")
                )
        }
        "https" => path_ok && url.host_str() == Some("tauri.localhost"),
        _ => false,
    }
}

fn build_mount_script(head_html: &str, body_html: &str) -> Result<String, String> {
    let head_json =
        serde_json::to_string(head_html).map_err(|e| format!("Failed to serialize headHtml: {e}"))?;
    let body_json =
        serde_json::to_string(body_html).map_err(|e| format!("Failed to serialize bodyHtml: {e}"))?;
    let ready_json = serde_json::to_string(READY_TITLE)
        .map_err(|e| format!("Failed to serialize ready title: {e}"))?;
    let err_prefix_json = serde_json::to_string(ERROR_TITLE_PREFIX)
        .map_err(|e| format!("Failed to serialize error prefix: {e}"))?;

    Ok(format!(
        r#"(function() {{
  const READY = {ready_json};
  const ERR_PREFIX = {err_prefix_json};
  try {{
    const headHtml = {head_json};
    const bodyHtml = {body_json};

    const headContainer = document.createElement("div");
    headContainer.innerHTML = headHtml;
    const stylePromises = [];
    while (headContainer.firstChild) {{
      const node = headContainer.firstChild;
      headContainer.removeChild(node);
      if (node.nodeType === Node.ELEMENT_NODE && node.tagName === "LINK") {{
        stylePromises.push(new Promise((resolve) => {{
          node.addEventListener("load", resolve, {{ once: true }});
          node.addEventListener("error", resolve, {{ once: true }});
          setTimeout(resolve, 3000);
        }}));
      }}
      document.head.appendChild(node);
    }}

    const root = document.getElementById("lyra-export-print-container");
    if (!root) {{
      throw new Error("Missing #lyra-export-print-container container");
    }}
    root.innerHTML = bodyHtml;

    Promise.all(stylePromises)
      .then(() => (document.fonts && document.fonts.ready ? document.fonts.ready : Promise.resolve()))
      .then(() => {{
        void document.body.offsetHeight;
        return new Promise((resolve) => setTimeout(resolve, 60));
      }})
      .then(() => {{
        document.title = READY;
      }})
      .catch((err) => {{
        document.title = ERR_PREFIX + String(err && err.message ? err.message : err);
      }});
  }} catch (err) {{
    document.title = ERR_PREFIX + String(err && err.message ? err.message : err);
  }}
}})();"#
    ))
}

#[cfg(target_os = "linux")]
fn find_gtk_file_printer_name() -> String {
    use std::ffi::{c_char, c_int, c_void, CStr};

    #[repr(C)]
    struct GtkPrinter {
        _opaque: [u8; 0],
    }

    type GtkPrinterFunc = unsafe extern "C" fn(*mut GtkPrinter, *mut c_void) -> c_int;

    extern "C" {
        fn gtk_enumerate_printers(
            func: GtkPrinterFunc,
            data: *mut c_void,
            destroy: Option<unsafe extern "C" fn(*mut c_void)>,
            wait: c_int,
        );
        fn gtk_printer_get_name(printer: *mut GtkPrinter) -> *const c_char;
        fn gtk_printer_is_virtual(printer: *mut GtkPrinter) -> c_int;
        fn gtk_printer_accepts_pdf(printer: *mut GtkPrinter) -> c_int;
    }

    unsafe extern "C" fn collect_printer(printer: *mut GtkPrinter, data: *mut c_void) -> c_int {
        if printer.is_null() || data.is_null() {
            return 0;
        }
        if gtk_printer_is_virtual(printer) != 0 && gtk_printer_accepts_pdf(printer) != 0 {
            let name_ptr = gtk_printer_get_name(printer);
            if !name_ptr.is_null() {
                if let Ok(name) = CStr::from_ptr(name_ptr).to_str() {
                    let out = &mut *(data as *mut Option<String>);
                    *out = Some(name.to_string());
                    return 1;
                }
            }
        }
        0
    }

    let mut found: Option<String> = None;
    unsafe {
        gtk_enumerate_printers(
            collect_printer,
            (&mut found as *mut Option<String>).cast::<c_void>(),
            None,
            1,
        );
    }
    found.unwrap_or_else(|| "Print to File".to_string())
}

#[cfg(target_os = "linux")]
async fn print_webview_to_pdf(window: &WebviewWindow, output_path: &Path) -> Result<(), String> {
    use gtk::prelude::WidgetExt;
    use webkit2gtk::PrintOperationExt;

    let output_uri = url::Url::from_file_path(output_path)
        .map_err(|()| format!("Invalid PDF output path: {}", output_path.display()))?
        .to_string();

    let (tx, rx) = tokio::sync::oneshot::channel::<Result<(), String>>();
    let tx = Arc::new(Mutex::new(Some(tx)));

    window
        .with_webview(move |webview| {
            let wk_webview: webkit2gtk::WebView = webview.inner();
            if let Some(top) = wk_webview.toplevel() {
                top.realize();
            }
            wk_webview.realize();

            let print_op = webkit2gtk::PrintOperation::new(&wk_webview);

            let printer_name = find_gtk_file_printer_name();
            let settings = gtk::PrintSettings::new();
            settings.set_printer(&printer_name);
            settings.set_print_pages(gtk::PrintPages::All);
            settings.set(gtk::PRINT_SETTINGS_OUTPUT_FILE_FORMAT, Some("pdf"));
            settings.set(gtk::PRINT_SETTINGS_OUTPUT_URI, Some(&output_uri));
            print_op.set_print_settings(&settings);

            let page_setup = gtk::PageSetup::new();
            let paper_size = gtk::PaperSize::new(Some(gtk::PAPER_NAME_A4));
            page_setup.set_paper_size(&paper_size);
            page_setup.set_top_margin(16.0, gtk::Unit::Mm);
            page_setup.set_bottom_margin(16.0, gtk::Unit::Mm);
            page_setup.set_left_margin(16.0, gtk::Unit::Mm);
            page_setup.set_right_margin(16.0, gtk::Unit::Mm);
            print_op.set_page_setup(&page_setup);

            let print_op_hold = std::rc::Rc::new(std::cell::RefCell::new(Some(print_op.clone())));
            let hold_ok = std::rc::Rc::clone(&print_op_hold);
            let tx_ok = Arc::clone(&tx);
            print_op.connect_finished(move |_| {
                *hold_ok.borrow_mut() = None;
                if let Ok(mut guard) = tx_ok.lock() {
                    if let Some(sender) = guard.take() {
                        let _ = sender.send(Ok(()));
                    }
                }
            });

            let hold_err = std::rc::Rc::clone(&print_op_hold);
            let tx_err = Arc::clone(&tx);
            print_op.connect_failed(move |_, err| {
                *hold_err.borrow_mut() = None;
                if let Ok(mut guard) = tx_err.lock() {
                    if let Some(sender) = guard.take() {
                        let _ = sender.send(Err(format!("WebKitGTK print failed: {err}")));
                    }
                }
            });

            print_op.print();
        })
        .map_err(|e| format!("Failed to access WebKitGTK webview: {e}"))?;

    rx.await
        .map_err(|_| "WebKitGTK PDF print operation was cancelled".to_string())?
}

#[cfg(windows)]
async fn print_webview_to_pdf(window: &WebviewWindow, output_path: &Path) -> Result<(), String> {
    use webview2_com::Microsoft::Web::WebView2::Win32::{
        ICoreWebView2Environment6, ICoreWebView2_7,
    };
    use webview2_com::PrintToPdfCompletedHandler;
    use windows_core::{Interface, HSTRING};

    let path_wide = HSTRING::from(output_path.as_os_str());
    let (tx, rx) = tokio::sync::oneshot::channel::<Result<(), String>>();
    let tx = Arc::new(Mutex::new(Some(tx)));

    window
        .with_webview(move |webview| {
            let result = (|| -> Result<(), String> {
                unsafe {
                    let controller = webview.controller();
                    let core = controller
                        .CoreWebView2()
                        .map_err(|e| format!("CoreWebView2 unavailable: {e}"))?;
                    let webview7: ICoreWebView2_7 = core
                        .cast()
                        .map_err(|e| format!("ICoreWebView2_7 unavailable: {e}"))?;

                    let env6: ICoreWebView2Environment6 = webview
                        .environment()
                        .cast()
                        .map_err(|e| format!("ICoreWebView2Environment6 unavailable: {e}"))?;
                    let print_settings = env6
                        .CreatePrintSettings()
                        .map_err(|e| format!("CreatePrintSettings failed: {e}"))?;

                    let _ = print_settings.SetShouldPrintBackgrounds(true);
                    let _ = print_settings.SetShouldPrintHeaderAndFooter(false);
                    let _ = print_settings.SetPageWidth(8.27);
                    let _ = print_settings.SetPageHeight(11.69);
                    let _ = print_settings.SetMarginTop(0.0);
                    let _ = print_settings.SetMarginBottom(0.0);
                    let _ = print_settings.SetMarginLeft(0.0);
                    let _ = print_settings.SetMarginRight(0.0);

                    let tx_cb = Arc::clone(&tx);
                    let handler = PrintToPdfCompletedHandler::create(Box::new(move |hr, ok| {
                        if let Ok(mut guard) = tx_cb.lock() {
                            if let Some(sender) = guard.take() {
                                if hr.is_ok() && ok {
                                    let _ = sender.send(Ok(()));
                                } else {
                                    let _ = sender.send(Err(format!(
                                        "WebView2 PrintToPdf failed (hr={hr:?}, ok={ok})"
                                    )));
                                }
                            }
                        }
                        Ok(())
                    }));

                    webview7
                        .PrintToPdf(&path_wide, &print_settings, &handler)
                        .map_err(|e| format!("PrintToPdf call failed: {e}"))?;
                }
                Ok(())
            })();

            if let Err(err) = result {
                if let Ok(mut guard) = tx.lock() {
                    if let Some(sender) = guard.take() {
                        let _ = sender.send(Err(err));
                    }
                }
            }
        })
        .map_err(|e| format!("Failed to access WebView2: {e}"))?;

    rx.await
        .map_err(|_| "WebView2 PDF print operation was cancelled".to_string())?
}

#[cfg(target_os = "macos")]
async fn print_webview_to_pdf(window: &WebviewWindow, output_path: &Path) -> Result<(), String> {
    use objc2::rc::Retained;
    use objc2::runtime::{AnyObject, ProtocolObject};
    use objc2_app_kit::{
        NSPrintInfo, NSPrintJobDisposition, NSPrintJobSavingURL, NSPrintOperation, NSPrintSaveJob,
    };
    use objc2_foundation::{NSCopying, NSSize, NSString, NSURL};
    use objc2_web_kit::WKWebView;

    let path_str = output_path
        .to_str()
        .ok_or_else(|| "Invalid UTF-8 in PDF output path".to_string())?
        .to_string();

    let (tx, rx) = tokio::sync::oneshot::channel::<Result<(), String>>();
    let tx = Arc::new(Mutex::new(Some(tx)));

    window
        .with_webview(move |webview| {
            let result = (|| -> Result<(), String> {
                unsafe {
                    let wk_ptr = webview.inner() as *mut WKWebView;
                    if wk_ptr.is_null() {
                        return Err("WKWebView handle is null".to_string());
                    }
                    let wk_webview: &WKWebView = &*wk_ptr;

                    let print_info = NSPrintInfo::sharedPrintInfo().copy();
                    let dict = print_info.dictionary();
                    let ns_path = NSString::from_str(&path_str);
                    let file_url = NSURL::fileURLWithPath(&ns_path);
                    let save_job_obj: &AnyObject = NSPrintSaveJob.as_ref();
                    let job_disposition_key: &ProtocolObject<dyn NSCopying> =
                        ProtocolObject::from_ref(NSPrintJobDisposition);
                    dict.setObject_forKey(save_job_obj, job_disposition_key);
                    let file_url_obj: &AnyObject = file_url.as_ref();
                    let saving_url_key: &ProtocolObject<dyn NSCopying> =
                        ProtocolObject::from_ref(NSPrintJobSavingURL);
                    dict.setObject_forKey(file_url_obj, saving_url_key);

                    // A4 in points (595.28 x 841.89) with 0 margins so CSS @page controls layout
                    print_info.setPaperSize(NSSize::new(595.28, 841.89));
                    print_info.setTopMargin(0.0);
                    print_info.setBottomMargin(0.0);
                    print_info.setLeftMargin(0.0);
                    print_info.setRightMargin(0.0);

                    let op: Retained<NSPrintOperation> = wk_webview.printOperationWithPrintInfo(&print_info);
                    op.setShowsPrintPanel(false);
                    op.setShowsProgressPanel(false);

                    let ok = op.runOperation();
                    if !ok {
                        return Err("macOS NSPrintOperation failed".to_string());
                    }
                }
                Ok(())
            })();

            if let Ok(mut guard) = tx.lock() {
                if let Some(sender) = guard.take() {
                    let _ = sender.send(result);
                }
            }
        })
        .map_err(|e| format!("Failed to access WKWebView: {e}"))?;

    rx.await
        .map_err(|_| "WKWebView PDF print operation was cancelled".to_string())?
}

#[cfg(not(any(target_os = "linux", windows, target_os = "macos")))]
async fn print_webview_to_pdf(_window: &WebviewWindow, _output_path: &Path) -> Result<(), String> {
    Err("Native WebView PDF export is not supported on this platform".to_string())
}

#[tauri::command]
pub async fn export_markdown_pdf(
    app: AppHandle,
    head_html: String,
    body_html: String,
    output_path: String,
) -> Result<(), String> {
    let dest_path = validate_pdf_output_path(&output_path)?;
    let mount_script = build_mount_script(&head_html, &body_html)?;

    let label = format!(
        "lyra-pdf-export-{}",
        PDF_EXPORT_COUNTER.fetch_add(1, Ordering::Relaxed)
    );

    let (ready_tx, ready_rx) = tokio::sync::oneshot::channel::<Result<(), String>>();
    let ready_tx = Arc::new(Mutex::new(Some(ready_tx)));
    let mounted = Arc::new(AtomicBool::new(false));

    let ready_tx_nav = Arc::clone(&ready_tx);
    let ready_tx_title = Arc::clone(&ready_tx);
    let mounted_load = Arc::clone(&mounted);
    let script_for_load = mount_script;

    let window = WebviewWindowBuilder::new(&app, &label, WebviewUrl::App("print.html".into()))
        .title("Lyra PDF Export")
        .visible(false)
        .skip_taskbar(true)
        .decorations(false)
        .focused(false)
        .inner_size(794.0, 1123.0)
        .on_navigation(is_allowed_print_url)
        .on_page_load(move |win, payload| {
            if payload.event() == PageLoadEvent::Finished
                && !mounted_load.swap(true, Ordering::SeqCst)
            {
                if let Err(err) = win.eval(&script_for_load) {
                    if let Ok(mut guard) = ready_tx_nav.lock() {
                        if let Some(sender) = guard.take() {
                            let _ = sender.send(Err(format!("Failed to inject print HTML: {err}")));
                        }
                    }
                }
            }
        })
        .on_document_title_changed(move |_win, title| {
            if title == READY_TITLE {
                if let Ok(mut guard) = ready_tx_title.lock() {
                    if let Some(sender) = guard.take() {
                        let _ = sender.send(Ok(()));
                    }
                }
            } else if let Some(msg) = title.strip_prefix(ERROR_TITLE_PREFIX) {
                if let Ok(mut guard) = ready_tx_title.lock() {
                    if let Some(sender) = guard.take() {
                        let _ = sender.send(Err(format!("Print render failed: {msg}")));
                    }
                }
            }
        })
        .build()
        .map_err(|e| format!("Failed to create temporary print WebView: {e}"))?;

    let mut cleanup_guard = WindowCleanupGuard(Some(window.clone()));

    let ready_res = tokio::time::timeout(Duration::from_secs(20), ready_rx)
        .await
        .map_err(|_| "Timed out waiting for print document to render".to_string())?
        .map_err(|_| "Print document channel closed unexpectedly".to_string())?;
    ready_res?;

    tokio::time::timeout(
        Duration::from_secs(30),
        print_webview_to_pdf(&window, &dest_path),
    )
    .await
    .map_err(|_| "Timed out waiting for WebView PDF generation".to_string())??;

    cleanup_guard.close_now();
    // Give the window manager a brief moment if needed, or ensure file exists
    let meta = std::fs::metadata(&dest_path)
        .map_err(|e| format!("PDF file was not written to {}: {e}", dest_path.display()))?;
    if meta.len() == 0 {
        return Err(format!("Generated PDF file is empty: {}", dest_path.display()));
    }

    // Ensure no leftover window reference remains in Manager
    if let Some(leftover) = app.get_webview_window(&label) {
        let _ = leftover.close();
    }

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validate_pdf_output_path_checks_extension_and_parent() {
        let temp_dir = std::env::temp_dir();
        let valid = temp_dir.join("lyra_test_doc.pdf");
        assert!(validate_pdf_output_path(valid.to_str().unwrap()).is_ok());

        let wrong_ext = temp_dir.join("lyra_test_doc.txt");
        assert!(validate_pdf_output_path(wrong_ext.to_str().unwrap()).is_err());

        assert!(validate_pdf_output_path("").is_err());
        assert!(validate_pdf_output_path("/nonexistent_lyra_dir_12345/out.pdf").is_err());
    }

    #[test]
    fn is_allowed_print_url_allows_only_print_shell() {
        assert!(is_allowed_print_url(&url::Url::parse("http://localhost:1420/print.html").unwrap()));
        assert!(is_allowed_print_url(&url::Url::parse("https://tauri.localhost/print.html").unwrap()));
        assert!(is_allowed_print_url(&url::Url::parse("tauri://localhost/print.html").unwrap()));

        assert!(!is_allowed_print_url(&url::Url::parse("https://evil.com/print.html").unwrap()));
        assert!(!is_allowed_print_url(&url::Url::parse("http://localhost:1420/index.html").unwrap()));
        assert!(!is_allowed_print_url(&url::Url::parse("file:///etc/passwd").unwrap()));
    }

    #[test]
    fn build_mount_script_escapes_html_safely() {
        let script = build_mount_script("<style>body{}</style>", "<p>Hola \"mundo\"</p>").unwrap();
        assert!(script.contains("__LYRA_PRINT_READY__"));
        assert!(script.contains("lyra-export-print-container"));
    }
}

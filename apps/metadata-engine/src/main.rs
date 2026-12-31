//! `metadata-engine` — a JSON Lines over stdio worker that wraps the Rust/Lofty
//! music-metadata engine for the Release Maestro Electron app.
//!
//! Transport:
//! - stdin:  one `request` JSON object per line
//! - stdout: one `response` / `event` JSON object per line (protocol messages ONLY)
//! - stderr: human/diagnostic logs ONLY
//!
//! Runtime model (v1): one active operation at a time. A second operation while
//! one is running is rejected with a structured `BUSY` error. While active,
//! `ping` and `cancel` are still honoured. Request ids are always
//! required so events can be correlated and operations cancelled.

mod constants;
mod custom_tags;
mod id3_tags;
mod image_format;
mod metadata;
mod mp4_tags;
mod native_tags;
mod protocol;

use metadata::{
    is_supported_audio_file_extension, read_song_metadata_cancellable, read_song_metadata_v2,
    update_song_metadata, ReadSongMetadataError, SongMetadataUpdateable,
};
use protocol::{classify_engine_error, ErrorCode, Event, Request, Response, PROTOCOL_VERSION};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashSet;
use std::io::{BufRead, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread::JoinHandle;
use std::time::{SystemTime, UNIX_EPOCH};

const ENGINE_VERSION: &str = env!("CARGO_PKG_VERSION");
const EXTRACTOR_VERSION: &str = env!("EXTRACTOR_VERSION");
const DEFAULT_PRESCAN_BATCH_SIZE: usize = 200;

fn diagnostic_time() -> u128 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis()
}

fn diagnostic(level: &str, event: &str, request_id: Option<&str>) {
    let time = diagnostic_time();
    let record = json!({"level":level, "time":time, "event":event, "requestId":request_id});
    // A disconnected log pipe must never affect the protocol.
    let _ = writeln!(std::io::stderr().lock(), "{record}");
}

fn install_panic_diagnostics() {
    let original = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        let location = info.location();
        let file = location.and_then(|loc| Path::new(loc.file()).file_name()?.to_str());
        let record = json!({
            "level": "error", "event": "engine.panic", "time": diagnostic_time(), "requestId": null,
            "module": file.unwrap_or("unknown"), "lineNumber": location.map_or(0, |loc| loc.line()),
            "columnNumber": location.map_or(0, |loc| loc.column()),
        });
        let _ = writeln!(std::io::stderr().lock(), "{record}");
        // Preserve the original payload/backtrace for stderr only.
        original(info);
    }));
}

fn main() {
    install_panic_diagnostics();
    let mut args = std::env::args().skip(1);
    let mut debug = false;
    while let Some(arg) = args.next() {
        match arg.as_str() {
            "--help" | "-h" => return print_help(),
            "--version" | "-V" => {
                println!("metadata-engine {ENGINE_VERSION} (protocol {PROTOCOL_VERSION})");
                return;
            }
            // Accepted no-op flags. The worker always speaks JSONL over stdio.
            "--jsonl" => {}
            "--log-level" => debug = args.next().as_deref() == Some("debug"),
            _ => diagnostic("warn", "engine.unknown-argument", None),
        }
    }

    diagnostic("info", "engine.started", None);
    run_loop(debug);
}

fn print_help() {
    println!(
        "metadata-engine {ENGINE_VERSION}\n\n\
         A JSON Lines over stdio music-metadata worker.\n\n\
         USAGE:\n    metadata-engine [--jsonl] [--log-level <level>]\n\n\
         FLAGS:\n    -h, --help       Print this help\n    -V, --version    Print version\n        --jsonl      Speak JSONL over stdio (default)\n\n\
         Send one JSON request object per line on stdin. Responses and events are\n\
         written one JSON object per line on stdout. Methods: ping, read_file, scan,\n\
         write_tags, cancel."
    );
}

/// Thread-safe writer for the single stdout protocol stream. Cloned into scan
/// worker threads so event/response lines never interleave.
#[derive(Clone)]
struct Emitter {
    out: Arc<Mutex<std::io::Stdout>>,
}

impl Emitter {
    fn new() -> Self {
        Emitter {
            out: Arc::new(Mutex::new(std::io::stdout())),
        }
    }

    fn write_line(&self, value: &impl serde::Serialize) {
        let line = match serde_json::to_string(value) {
            Ok(line) => line,
            Err(_) => {
                diagnostic("error", "protocol.serialize-failed", None);
                return;
            }
        };
        let mut out = self.out.lock().unwrap();
        if writeln!(out, "{line}").is_err() {
            return;
        }
        let _ = out.flush();
    }

    fn response(&self, response: Response) {
        self.write_line(&response);
    }

    fn event(&self, request_id: &str, event: &str, data: Value) {
        self.write_line(&Event::new(request_id.to_string(), event, data));
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ReadFileParams {
    path: String,
    cover_art_cache_dir: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ScanParams {
    paths: Vec<String>,
    cover_art_cache_dir: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PrescanParams {
    paths: Vec<String>,
    batch_size: Option<usize>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ReadFilesParams {
    paths: Vec<String>,
    cover_art_cache_dir: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct PrescanFileFact {
    path: String,
    file_name: String,
    size: u64,
    modified_at: u128,
    #[serde(skip_serializing_if = "Option::is_none")]
    created_at: Option<u128>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct WriteTagsParams {
    path: String,
    update: SongMetadataUpdateable,
    cover_art_cache_dir: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CancelParams {
    request_id: String,
}

/// A scan currently running on a worker thread.
struct ActiveOp {
    id: String,
    cancel: Arc<AtomicBool>,
    finished: Arc<AtomicBool>,
    handle: JoinHandle<()>,
}

fn run_loop(debug: bool) {
    let emitter = Emitter::new();
    let stdin = std::io::stdin();
    let mut active: Option<ActiveOp> = None;

    for line in stdin.lock().lines() {
        let line = match line {
            Ok(line) => line,
            Err(_) => {
                diagnostic("error", "protocol.stdin-read-failed", None);
                break;
            }
        };
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }

        let request: Request = match serde_json::from_str(trimmed) {
            Ok(request) => request,
            Err(error) => {
                emitter.response(Response::err(
                    String::new(),
                    ErrorCode::InvalidRequest.error(format!("Malformed request JSON: {error}")),
                ));
                continue;
            }
        };

        if debug {
            diagnostic("debug", "protocol.request-received", Some(&request.id));
        }
        // Reap a finished scan so a new operation isn't wrongly rejected as BUSY.
        if active
            .as_ref()
            .is_some_and(|op| op.finished.load(Ordering::SeqCst) || op.handle.is_finished())
        {
            if let Some(op) = active.take() {
                let _ = op.handle.join();
            }
        }

        match request.method.as_str() {
            // Always honoured, even while an operation is active.
            "cancel" => handle_cancel(&emitter, &request, &active),
            "ping" => handle_ping(&emitter, &request),
            other => {
                if active.is_some() {
                    emitter.response(Response::err(
                        request.id,
                        ErrorCode::Busy.error("Another operation is already in progress"),
                    ));
                    continue;
                }
                match other {
                    "read_file" => handle_read_file(&emitter, request),
                    "write_tags" => handle_write_tags(&emitter, request),
                    "prescan" => {
                        if let Some(op) = start_prescan(emitter.clone(), request) {
                            active = Some(op);
                        }
                    }
                    "read_files" => {
                        if let Some(op) = start_read_files(emitter.clone(), request) {
                            active = Some(op);
                        }
                    }
                    "scan" => {
                        if let Some(op) = start_scan(emitter.clone(), request) {
                            active = Some(op);
                        }
                    }
                    _ => emitter.response(Response::err(
                        request.id,
                        ErrorCode::UnknownMethod.error(format!("Unknown method '{other}'")),
                    )),
                }
            }
        }
    }

    // stdin closed: cancel and drain any in-flight scan before exiting.
    if let Some(op) = active.take() {
        op.cancel.store(true, Ordering::SeqCst);
        let _ = op.handle.join();
    }
}

fn handle_ping(emitter: &Emitter, request: &Request) {
    emitter.response(Response::ok(
        request.id.clone(),
        json!({ "protocolVersion": PROTOCOL_VERSION, "engineVersion": ENGINE_VERSION, "extractorVersion": EXTRACTOR_VERSION }),
    ));
}

fn handle_cancel(emitter: &Emitter, request: &Request, active: &Option<ActiveOp>) {
    let params: CancelParams = match serde_json::from_value(request.params.clone()) {
        Ok(params) => params,
        Err(error) => {
            return emitter.response(Response::err(
                request.id.clone(),
                ErrorCode::InvalidRequest.error(format!("Invalid cancel params: {error}")),
            ));
        }
    };

    let cancelled = match active {
        Some(op) if op.id == params.request_id => {
            op.cancel.store(true, Ordering::SeqCst);
            true
        }
        _ => false,
    };
    emitter.response(Response::ok(
        request.id.clone(),
        json!({ "cancelled": cancelled }),
    ));
}

fn handle_read_file(emitter: &Emitter, request: Request) {
    let params: ReadFileParams = match serde_json::from_value(request.params) {
        Ok(params) => params,
        Err(error) => {
            return emitter.response(Response::err(
                request.id,
                ErrorCode::InvalidRequest.error(format!("Invalid read_file params: {error}")),
            ));
        }
    };
    ensure_cache_dir(&params.cover_art_cache_dir, &request.id);

    match read_song_metadata_v2(Path::new(&params.path), params.cover_art_cache_dir) {
        Ok(song) => match serde_json::to_value(&song) {
            Ok(value) => emitter.response(Response::ok(request.id, value)),
            Err(error) => emitter.response(Response::err(
                request.id,
                ErrorCode::Internal.error(format!("Failed to serialize metadata: {error}")),
            )),
        },
        Err(error) => emitter.response(Response::err(
            request.id,
            classify_read_song_metadata_error(&error),
        )),
    }
}

fn handle_write_tags(emitter: &Emitter, request: Request) {
    let params: WriteTagsParams = match serde_json::from_value(request.params) {
        Ok(params) => params,
        Err(error) => {
            return emitter.response(Response::err(
                request.id,
                ErrorCode::InvalidRequest.error(format!("Invalid write_tags params: {error}")),
            ));
        }
    };
    ensure_cache_dir(&params.cover_art_cache_dir, &request.id);

    match update_song_metadata(&params.path, params.update, params.cover_art_cache_dir) {
        Ok(song) => match serde_json::to_value(&song) {
            Ok(value) => emitter.response(Response::ok(request.id, value)),
            Err(error) => emitter.response(Response::err(
                request.id,
                ErrorCode::Internal.error(format!("Failed to serialize metadata: {error}")),
            )),
        },
        Err(message) => {
            emitter.response(Response::err(request.id, classify_engine_error(&message)))
        }
    }
}

fn start_prescan(emitter: Emitter, request: Request) -> Option<ActiveOp> {
    let params: PrescanParams = match serde_json::from_value(request.params) {
        Ok(params) => params,
        Err(error) => {
            emitter.response(Response::err(
                request.id,
                ErrorCode::InvalidRequest.error(format!("Invalid prescan params: {error}")),
            ));
            return None;
        }
    };

    let cancel = Arc::new(AtomicBool::new(false));
    let finished = Arc::new(AtomicBool::new(false));
    let id = request.id.clone();
    let thread_cancel = cancel.clone();
    let thread_finished = finished.clone();
    let handle = std::thread::spawn(move || {
        run_prescan(emitter, request.id, params, thread_cancel, thread_finished)
    });

    Some(ActiveOp {
        id,
        cancel,
        finished,
        handle,
    })
}

fn run_prescan(
    emitter: Emitter,
    id: String,
    params: PrescanParams,
    cancel: Arc<AtomicBool>,
    finished: Arc<AtomicBool>,
) {
    let batch_size = params
        .batch_size
        .unwrap_or(DEFAULT_PRESCAN_BATCH_SIZE)
        .clamp(1, 1000);
    let mut stack: Vec<PathBuf> = params.paths.into_iter().map(PathBuf::from).collect();
    let mut visited = HashSet::new();
    let mut batch = Vec::with_capacity(batch_size);
    let mut count = 0usize;
    let mut errors = 0usize;

    emitter.event(&id, "started", json!({ "total": 0 }));

    while let Some(path) = stack.pop() {
        if cancel.load(Ordering::SeqCst) {
            finished.store(true, Ordering::SeqCst);
            return emitter.response(Response::err(
                id,
                ErrorCode::Cancelled.error("Prescan cancelled"),
            ));
        }

        let identity = std::fs::canonicalize(&path).unwrap_or_else(|_| path.clone());
        if !visited.insert(identity) {
            continue;
        }

        let metadata = match std::fs::metadata(&path) {
            Ok(metadata) => metadata,
            Err(error) => {
                errors += 1;
                emitter.event(
                    &id,
                    "item_error",
                    json!({ "path": path.to_string_lossy(), "error": error.to_string() }),
                );
                continue;
            }
        };

        if metadata.is_dir() {
            match std::fs::read_dir(&path) {
                Ok(entries) => stack.extend(entries.flatten().map(|entry| entry.path())),
                Err(error) => {
                    errors += 1;
                    emitter.event(
                        &id,
                        "item_error",
                        json!({ "path": path.to_string_lossy(), "error": error.to_string() }),
                    );
                }
            }
            continue;
        }

        if !is_supported_audio_file_extension(
            path.extension().and_then(|extension| extension.to_str()),
        ) {
            continue;
        }

        match prescan_fact(&path, &metadata) {
            Some(fact) => {
                batch.push(fact);
                count += 1;
            }
            None => {
                errors += 1;
                emitter.event(
                    &id,
                    "item_error",
                    json!({
                        "path": path.to_string_lossy(),
                        "error": "File facts could not be read"
                    }),
                );
            }
        }

        if batch.len() >= batch_size {
            emitter.event(&id, "batch", json!({ "items": batch }));
            batch = Vec::with_capacity(batch_size);
        }
    }

    if !batch.is_empty() {
        emitter.event(&id, "batch", json!({ "items": batch }));
    }

    finished.store(true, Ordering::SeqCst);
    emitter.response(Response::ok(
        id,
        json!({ "count": count, "errors": errors }),
    ));
}

fn start_read_files(emitter: Emitter, request: Request) -> Option<ActiveOp> {
    let params: ReadFilesParams = match serde_json::from_value(request.params) {
        Ok(params) => params,
        Err(error) => {
            emitter.response(Response::err(
                request.id,
                ErrorCode::InvalidRequest.error(format!("Invalid read_files params: {error}")),
            ));
            return None;
        }
    };

    let cancel = Arc::new(AtomicBool::new(false));
    let finished = Arc::new(AtomicBool::new(false));
    let id = request.id.clone();
    let thread_cancel = cancel.clone();
    let thread_finished = finished.clone();
    let handle = std::thread::spawn(move || {
        run_read_files(emitter, request.id, params, thread_cancel, thread_finished)
    });

    Some(ActiveOp {
        id,
        cancel,
        finished,
        handle,
    })
}

fn run_read_files(
    emitter: Emitter,
    id: String,
    params: ReadFilesParams,
    cancel: Arc<AtomicBool>,
    finished: Arc<AtomicBool>,
) {
    ensure_cache_dir(&params.cover_art_cache_dir, &id);
    let total = params.paths.len();
    let mut count = 0usize;

    emitter.event(&id, "started", json!({ "total": total }));

    for (index, path) in params.paths.into_iter().enumerate() {
        if cancel.load(Ordering::SeqCst) {
            finished.store(true, Ordering::SeqCst);
            return emitter.response(Response::err(
                id,
                ErrorCode::Cancelled.error("Metadata read cancelled"),
            ));
        }

        let result = read_song_metadata_cancellable(
            Path::new(&path),
            params.cover_art_cache_dir.clone(),
            &cancel,
        );
        if cancel.load(Ordering::SeqCst) {
            finished.store(true, Ordering::SeqCst);
            return emitter.response(Response::err(
                id,
                ErrorCode::Cancelled.error("Metadata read cancelled"),
            ));
        }
        match result {
            Ok(song) => match serde_json::to_value(&song) {
                Ok(value) => {
                    count += 1;
                    emitter.event(&id, "item", json!({ "metadata": value }));
                }
                Err(error) => emitter.event(
                    &id,
                    "item_error",
                    json!({ "path": path, "error": error.to_string() }),
                ),
            },
            Err(error) => emitter.event(
                &id,
                "item_error",
                json!({
                    "path": path,
                    "code": read_song_metadata_error_code(&error).as_str(),
                    "error": error.to_string()
                }),
            ),
        }
        emitter.event(
            &id,
            "progress",
            json!({ "done": index + 1, "total": total }),
        );
    }

    finished.store(true, Ordering::SeqCst);
    emitter.response(Response::ok(id, json!({ "count": count, "total": total })));
}

fn start_scan(emitter: Emitter, request: Request) -> Option<ActiveOp> {
    let params: ScanParams = match serde_json::from_value(request.params) {
        Ok(params) => params,
        Err(error) => {
            emitter.response(Response::err(
                request.id,
                ErrorCode::InvalidRequest.error(format!("Invalid scan params: {error}")),
            ));
            return None;
        }
    };

    let cancel = Arc::new(AtomicBool::new(false));
    let finished = Arc::new(AtomicBool::new(false));
    let id = request.id.clone();
    let thread_cancel = cancel.clone();
    let thread_finished = finished.clone();
    let handle = std::thread::spawn(move || {
        run_scan(emitter, request.id, params, thread_cancel, thread_finished)
    });

    Some(ActiveOp {
        id,
        cancel,
        finished,
        handle,
    })
}

fn run_scan(
    emitter: Emitter,
    id: String,
    params: ScanParams,
    cancel: Arc<AtomicBool>,
    finished: Arc<AtomicBool>,
) {
    ensure_cache_dir(&params.cover_art_cache_dir, &id);

    // Collect the file list up front so progress events can report a total.
    let mut files: Vec<PathBuf> = Vec::new();
    for root in &params.paths {
        collect_files(Path::new(root), &mut files);
    }
    let total = files.len();
    emitter.event(&id, "started", json!({ "total": total }));

    let mut count = 0usize;
    let mut done = 0usize;
    for file in files {
        if cancel.load(Ordering::SeqCst) {
            finished.store(true, Ordering::SeqCst);
            return emitter.response(Response::err(
                id,
                ErrorCode::Cancelled.error("Scan cancelled"),
            ));
        }

        done += 1;
        let result =
            read_song_metadata_cancellable(&file, params.cover_art_cache_dir.clone(), &cancel);
        if cancel.load(Ordering::SeqCst) {
            finished.store(true, Ordering::SeqCst);
            return emitter.response(Response::err(
                id,
                ErrorCode::Cancelled.error("Scan cancelled"),
            ));
        }
        match result {
            Ok(song) => match serde_json::to_value(&song) {
                Ok(value) => {
                    count += 1;
                    emitter.event(&id, "item", json!({ "metadata": value }));
                }
                Err(error) => emitter.event(
                    &id,
                    "item_error",
                    json!({ "path": file.to_string_lossy(), "error": error.to_string() }),
                ),
            },
            Err(ReadSongMetadataError::UnsupportedFormat { .. }) => {
                // Non-audio files are simply ignored, not treated as errors, not to clutter logs with irrelevant failures.
            }
            Err(error) => emitter.event(
                &id,
                "item_error",
                json!({
                    "path": file.to_string_lossy(),
                    "code": read_song_metadata_error_code(&error).as_str(),
                    "error": error.to_string()
                }),
            ),
        }
        emitter.event(&id, "progress", json!({ "done": done, "total": total }));
    }

    finished.store(true, Ordering::SeqCst);
    emitter.response(Response::ok(id, json!({ "count": count, "total": total })));
}

/// Recursively collect every file (not directory) under `path`.
fn collect_files(path: &Path, out: &mut Vec<PathBuf>) {
    let metadata = match std::fs::metadata(path) {
        Ok(metadata) => metadata,
        Err(_) => return,
    };

    if metadata.is_dir() {
        if let Ok(entries) = std::fs::read_dir(path) {
            for entry in entries.flatten() {
                collect_files(&entry.path(), out);
            }
        }
    } else {
        out.push(path.to_path_buf());
    }
}

fn read_song_metadata_error_code(error: &ReadSongMetadataError) -> ErrorCode {
    match error {
        ReadSongMetadataError::FileNotFound { .. } => ErrorCode::FileNotFound,
        ReadSongMetadataError::UnsupportedFormat { .. } => ErrorCode::UnsupportedFormat,
        ReadSongMetadataError::NotAnAudioFile { .. } => ErrorCode::NotAnAudioFile,
        ReadSongMetadataError::MetadataParseFailed { .. } => ErrorCode::ParseFailed,
        ReadSongMetadataError::FileMetadataReadFailed { .. }
        | ReadSongMetadataError::FileNameMissing { .. } => ErrorCode::Internal,
    }
}

fn classify_read_song_metadata_error(error: &ReadSongMetadataError) -> protocol::ProtocolError {
    read_song_metadata_error_code(error).error(error.to_string())
}

fn epoch_millis(time: SystemTime) -> Option<u128> {
    time.duration_since(UNIX_EPOCH)
        .ok()
        .map(|value| value.as_millis())
}

fn prescan_fact(path: &Path, metadata: &std::fs::Metadata) -> Option<PrescanFileFact> {
    Some(PrescanFileFact {
        path: path.to_string_lossy().into_owned(),
        file_name: path.file_name()?.to_string_lossy().into_owned(),
        size: metadata.len(),
        modified_at: epoch_millis(metadata.modified().ok()?)?,
        created_at: metadata.created().ok().and_then(epoch_millis),
    })
}

fn ensure_cache_dir(dir: &str, request_id: &str) {
    if std::fs::create_dir_all(dir).is_err() {
        diagnostic(
            "error",
            "metadata.cover-art.cache-dir-failed",
            Some(request_id),
        );
    }
}

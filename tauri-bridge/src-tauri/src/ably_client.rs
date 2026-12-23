use futures_util::{SinkExt, StreamExt};
use serde::{Deserialize, Serialize};
use std::time::{Duration, Instant};
use tokio::sync::{mpsc, watch};
use tokio_tungstenite::{connect_async, tungstenite::Message};

use crate::{
    perform_miro_image_create, perform_miro_image_patch, request_local_internal, AppState,
    MiroCreateImageRequest, MiroUpdateImageRequest,
};

pub const DEFAULT_CLOUD_API_BASE: &str = "https://www.syncingboard.com";
const HEARTBEAT_INTERVAL_SECS: u64 = 20;
const SELECTION_THROTTLE_MS: u128 = 400;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CloudControlDesired {
    pub enabled: bool,
    pub pairing_id: Option<String>,
    pub has_local_target: bool,
    pub api_base: String,
}

impl Default for CloudControlDesired {
    fn default() -> Self {
        Self {
            enabled: true,
            pairing_id: None,
            has_local_target: false,
            api_base: DEFAULT_CLOUD_API_BASE.to_string(),
        }
    }
}

#[derive(Clone, Debug)]
pub enum CloudOutboundEvent {
    Selection(serde_json::Value),
    Hotkey(serde_json::Value),
}

#[derive(Deserialize, Debug)]
#[serde(rename_all = "camelCase")]
struct BatchImageItemPayload {
    file_key: Option<String>,
    node_id: String,
    node_name: Option<String>,
    title: Option<String>,
    item_id: Option<String>,
    format: Option<String>,
    scale: Option<f64>,
    width: Option<f64>,
    x: Option<f64>,
    y: Option<f64>,
}

#[derive(Deserialize, Debug)]
#[serde(rename_all = "camelCase")]
struct BridgeCommandPayload {
    request_id: String,
    #[serde(rename = "type")]
    cmd_type: String,
    file_key: Option<String>,
    node_id: Option<String>,
    node_name: Option<String>,
    title: Option<String>,
    board_id: Option<String>,
    item_id: Option<String>,
    miro_token: Option<String>,
    format: Option<String>,
    scale: Option<f64>,
    width: Option<f64>,
    preserve_size: Option<bool>,
    x: Option<f64>,
    y: Option<f64>,
    items: Option<Vec<BatchImageItemPayload>>,
}

#[derive(Serialize)]
struct AblyOutboundMessage {
    name: String,
    data: serde_json::Value,
}

fn build_ably_publish_frame(
    channel: &str,
    name: &str,
    data: serde_json::Value,
    msg_serial: u64,
) -> String {
    serde_json::json!({
        "action": 15,
        "msgSerial": msg_serial,
        "channel": channel,
        "messages": [
            AblyOutboundMessage {
                name: name.to_string(),
                data,
            }
        ]
    })
    .to_string()
}

fn is_valid_api_base(raw: &str) -> bool {
    let trimmed = raw.trim();
    trimmed.starts_with("https://")
        && trimmed.len() <= 128
        && trimmed["https://".len()..]
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-'))
}

async fn fetch_ably_access_token(
    client: &reqwest::Client,
    api_base: &str,
    pairing_id: &str,
) -> Result<String, String> {
    let safe_base = if is_valid_api_base(api_base) {
        api_base.trim()
    } else {
        DEFAULT_CLOUD_API_BASE
    };
    let mut url = reqwest::Url::parse(safe_base)
        .map_err(|e| format!("Invalid API base URL: {}", e))?;
    url.set_path("/api/ably/token");
    url.query_pairs_mut()
        .append_pair("pairingId", pairing_id)
        .append_pair("platform", "figma")
        .append_pair("tabId", "syncingbridge");

    let res = client
        .get(url)
        .header("Cache-Control", "no-store")
        .timeout(Duration::from_secs(12))
        .send()
        .await
        .map_err(|e| format!("Token fetch network error: {}", e))?;

    let status = res.status();
    if !status.is_success() {
        return Err(format!("Ably token HTTP {}", status.as_u16()));
    }

    let json: serde_json::Value = res
        .json()
        .await
        .map_err(|e| format!("Invalid Ably token JSON: {}", e))?;
    json.get("token")
        .and_then(|v| v.as_str())
        .map(|s| s.to_string())
        .ok_or_else(|| "Ably token payload missing 'token' field".to_string())
}

async fn handle_bridge_command(
    state: AppState,
    pairing_id: String,
    _channel_name: String,
    cmd: BridgeCommandPayload,
    ws_tx: mpsc::UnboundedSender<(String, serde_json::Value)>,
) {
    let req_id = cmd.request_id.clone();
    let send_resp = |body: serde_json::Value| {
        let mut obj = match body {
            serde_json::Value::Object(m) => m,
            _ => serde_json::Map::new(),
        };
        obj.insert("requestId".to_string(), serde_json::Value::String(req_id.clone()));
        let _ = ws_tx.send(("bridge-resp".to_string(), serde_json::Value::Object(obj)));
    };

    match cmd.cmd_type.as_str() {
        "health" => {
            state.set_cloud_miro_connected(true).await;
            send_resp(serde_json::json!({
                "ok": true,
                "status": "ok",
                "version": env!("CARGO_PKG_VERSION"),
                "figmaConnected": *state.sources_count.lock().await > 0,
                "miroConnected": true,
                "sessions": 1,
                "transport": "ably-bridge",
            }));
            state
                .log(
                    "CloudBridge",
                    format!("Miro linked via Native Rust Ably control channel ({})", pairing_id),
                )
                .await;
        }
        "node-info" => {
            let Some(node_id) = cmd.node_id else {
                send_resp(serde_json::json!({
                    "ok": false,
                    "error": "Missing required node-info nodeId parameter",
                }));
                return;
            };
            let payload = serde_json::json!({
                "id": req_id,
                "action": "node-info",
                "fileKey": cmd.file_key,
                "shapeId": node_id,
                "client": "miro",
            });
            match request_local_internal(&state, &pairing_id, payload, Some(10_000)).await {
                Ok(res) => {
                    let export_err = res.get("error").and_then(|v| v.as_str());
                    let resolved_name = res
                        .get("data")
                        .and_then(|d| d.get("name"))
                        .and_then(|v| v.as_str())
                        .or_else(|| res.get("name").and_then(|v| v.as_str()))
                        .unwrap_or("")
                        .to_string();
                    if export_err.is_some() || resolved_name.is_empty() {
                        send_resp(serde_json::json!({
                            "ok": false,
                            "fallbackToCloud": true,
                            "error": export_err.unwrap_or("Frame not found in open Figma file"),
                        }));
                    } else {
                        send_resp(serde_json::json!({
                            "ok": true,
                            "data": { "name": resolved_name, "local": true },
                        }));
                    }
                }
                Err(err) => {
                    send_resp(serde_json::json!({
                        "ok": false,
                        "fallbackToCloud": true,
                        "error": err,
                    }));
                }
            }
        }
        "select" => {
            let local_payload = serde_json::json!({
                "id": req_id,
                "action": "select",
                "client": "miro",
            });
            match request_local_internal(&state, &pairing_id, local_payload, Some(10_000)).await {
                Ok(local_res) => {
                    if let Some(err) = local_res.get("error").and_then(|v| v.as_str()) {
                        send_resp(serde_json::json!({ "ok": false, "error": err }));
                    } else {
                        let data = local_res.get("data").cloned().unwrap_or(local_res);
                        send_resp(serde_json::json!({ "ok": true, "data": data }));
                    }
                }
                Err(err) => {
                    send_resp(serde_json::json!({ "ok": false, "error": err }));
                }
            }
        }
        "sync-image" => {
            let (Some(board_id), Some(item_id), Some(node_id), Some(miro_token)) = (
                cmd.board_id.clone(),
                cmd.item_id.clone(),
                cmd.node_id.clone(),
                cmd.miro_token.clone(),
            ) else {
                send_resp(serde_json::json!({
                    "ok": false,
                    "error": "Missing required sync-image parameters",
                }));
                return;
            };

            let fmt = if cmd.format.as_deref() == Some("svg") { "svg" } else { "png" };
            let scale = cmd.scale.unwrap_or(2.0);
            let export_payload = serde_json::json!({
                "id": req_id,
                "action": "export",
                "fileKey": cmd.file_key,
                "shapeId": node_id,
                "format": fmt,
                "scale": scale,
                "client": "miro",
            });

            match request_local_internal(&state, &pairing_id, export_payload, Some(25_000)).await {
                Ok(export_res) => {
                    let data_url = export_res
                        .get("data")
                        .and_then(|d| d.get("dataUrl"))
                        .and_then(|v| v.as_str())
                        .or_else(|| export_res.get("dataUrl").and_then(|v| v.as_str()))
                        .unwrap_or("")
                        .to_string();
                    let resolved_name = export_res
                        .get("data")
                        .and_then(|d| d.get("name"))
                        .and_then(|v| v.as_str())
                        .or_else(|| export_res.get("name").and_then(|v| v.as_str()))
                        .or(cmd.node_name.as_deref())
                        .unwrap_or("")
                        .to_string();
                    let export_err = export_res.get("error").and_then(|v| v.as_str());

                    if export_err.is_some() || data_url.is_empty() {
                        send_resp(serde_json::json!({
                            "ok": false,
                            "fallbackToCloud": true,
                            "error": export_err.unwrap_or("Frame not found in open Figma file"),
                        }));
                        return;
                    }

                    let patch_req = MiroUpdateImageRequest {
                        board_id,
                        item_id: item_id.clone(),
                        node_name: resolved_name.clone(),
                        width: cmd.width,
                        data_url,
                        format: fmt.to_string(),
                        preserve_size: cmd.preserve_size.unwrap_or(false),
                    };

                    match perform_miro_image_patch(&state, &miro_token, &patch_req).await {
                        Ok(_) => {
                            send_resp(serde_json::json!({
                                "ok": true,
                                "data": {
                                    "itemId": item_id,
                                    "name": resolved_name,
                                    "local": true,
                                }
                            }));
                        }
                        Err((_, msg)) => {
                            send_resp(serde_json::json!({ "ok": false, "error": msg }));
                        }
                    }
                }
                Err(err) => {
                    send_resp(serde_json::json!({ "ok": false, "error": err }));
                }
            }
        }
        "create-image" => {
            let (Some(board_id), Some(node_id), Some(miro_token)) = (
                cmd.board_id.clone(),
                cmd.node_id.clone(),
                cmd.miro_token.clone(),
            ) else {
                send_resp(serde_json::json!({
                    "ok": false,
                    "error": "Missing required create-image parameters",
                }));
                return;
            };

            let fmt = if cmd.format.as_deref() == Some("svg") { "svg" } else { "png" };
            let scale = cmd.scale.unwrap_or(2.0);
            let export_payload = serde_json::json!({
                "id": req_id,
                "action": "export",
                "fileKey": cmd.file_key,
                "shapeId": node_id,
                "format": fmt,
                "scale": scale,
                "client": "miro",
            });

            match request_local_internal(&state, &pairing_id, export_payload, Some(25_000)).await {
                Ok(export_res) => {
                    let data_url = export_res
                        .get("data")
                        .and_then(|d| d.get("dataUrl"))
                        .and_then(|v| v.as_str())
                        .or_else(|| export_res.get("dataUrl").and_then(|v| v.as_str()))
                        .unwrap_or("")
                        .to_string();
                    let resolved_name = export_res
                        .get("data")
                        .and_then(|d| d.get("name"))
                        .and_then(|v| v.as_str())
                        .or_else(|| export_res.get("name").and_then(|v| v.as_str()))
                        .or(cmd.node_name.as_deref())
                        .unwrap_or("")
                        .to_string();
                    let export_err = export_res.get("error").and_then(|v| v.as_str());

                    if export_err.is_some() || data_url.is_empty() {
                        send_resp(serde_json::json!({
                            "ok": false,
                            "fallbackToCloud": true,
                            "error": export_err.unwrap_or("Frame not found in open Figma file"),
                        }));
                        return;
                    }

                    let create_req = MiroCreateImageRequest {
                        board_id,
                        title: cmd.title.clone().unwrap_or_else(|| resolved_name.clone()),
                        data_url,
                        format: fmt.to_string(),
                        x: cmd.x,
                        y: cmd.y,
                    };

                    match perform_miro_image_create(&state, &miro_token, &create_req).await {
                        Ok(created) => {
                            let created_id = created
                                .get("id")
                                .and_then(|v| v.as_str())
                                .unwrap_or("")
                                .to_string();
                            send_resp(serde_json::json!({
                                "ok": true,
                                "data": {
                                    "itemId": created_id,
                                    "name": resolved_name,
                                    "local": true,
                                }
                            }));
                        }
                        Err((_, msg)) => {
                            send_resp(serde_json::json!({ "ok": false, "error": msg }));
                        }
                    }
                }
                Err(err) => {
                    send_resp(serde_json::json!({ "ok": false, "error": err }));
                }
            }
        }
        "batch-sync-images" => {
            let (Some(board_id), Some(miro_token), Some(items)) = (
                cmd.board_id.clone(),
                cmd.miro_token.clone(),
                cmd.items,
            ) else {
                send_resp(serde_json::json!({
                    "ok": false,
                    "error": "Missing required batch-sync-images parameters",
                }));
                return;
            };

            let preserve_size = cmd.preserve_size.unwrap_or(false);
            let mut results: Vec<serde_json::Value> = Vec::with_capacity(items.len());
            let mut uploaded_in_batch: usize = 0;

            for (idx, item) in items.into_iter().enumerate() {
                let item_id = item.item_id.clone().unwrap_or_default();
                let fmt = if item.format.as_deref() == Some("svg") { "svg" } else { "png" };
                let scale = item.scale.unwrap_or(2.0);
                let sub_req_id = format!("{}-{}", req_id, idx);

                let export_payload = serde_json::json!({
                    "id": sub_req_id,
                    "action": "export",
                    "fileKey": item.file_key,
                    "shapeId": item.node_id,
                    "format": fmt,
                    "scale": scale,
                    "client": "miro",
                });

                match request_local_internal(&state, &pairing_id, export_payload, Some(25_000)).await {
                    Ok(export_res) => {
                        let data_url = export_res
                            .get("data")
                            .and_then(|d| d.get("dataUrl"))
                            .and_then(|v| v.as_str())
                            .or_else(|| export_res.get("dataUrl").and_then(|v| v.as_str()))
                            .unwrap_or("")
                            .to_string();
                        let resolved_name = export_res
                            .get("data")
                            .and_then(|d| d.get("name"))
                            .and_then(|v| v.as_str())
                            .or_else(|| export_res.get("name").and_then(|v| v.as_str()))
                            .or(item.node_name.as_deref())
                            .unwrap_or("")
                            .to_string();
                        let export_err = export_res.get("error").and_then(|v| v.as_str());

                        if export_err.is_some() || data_url.is_empty() {
                            results.push(serde_json::json!({
                                "ok": false,
                                "itemId": item_id,
                                "nodeId": item.node_id,
                                "fileKey": item.file_key,
                                "fallbackToCloud": true,
                                "error": export_err.unwrap_or("Frame not found in open Figma file"),
                            }));
                            continue;
                        }

                        let patch_req = MiroUpdateImageRequest {
                            board_id: board_id.clone(),
                            item_id: item_id.clone(),
                            node_name: resolved_name.clone(),
                            width: item.width,
                            data_url,
                            format: fmt.to_string(),
                            preserve_size,
                        };

                        if uploaded_in_batch > 0 {
                            tokio::time::sleep(Duration::from_millis(200)).await;
                        }
                        match perform_miro_image_patch(&state, &miro_token, &patch_req).await {
                            Ok(patch_json) => {
                                let skipped = patch_json
                                    .get("skipped")
                                    .and_then(|v| v.as_bool())
                                    .unwrap_or(false);
                                if !skipped {
                                    uploaded_in_batch += 1;
                                }
                                results.push(serde_json::json!({
                                    "ok": true,
                                    "itemId": item_id,
                                    "nodeId": item.node_id,
                                    "fileKey": item.file_key,
                                    "name": resolved_name,
                                    "skipped": skipped,
                                    "local": true,
                                }));
                            }
                            Err((_, msg)) => {
                                results.push(serde_json::json!({
                                    "ok": false,
                                    "itemId": item_id,
                                    "nodeId": item.node_id,
                                    "fileKey": item.file_key,
                                    "error": msg,
                                }));
                            }
                        }
                    }
                    Err(err) => {
                        results.push(serde_json::json!({
                            "ok": false,
                            "itemId": item_id,
                            "nodeId": item.node_id,
                            "fileKey": item.file_key,
                            "error": err,
                        }));
                    }
                }
            }

            send_resp(serde_json::json!({
                "ok": true,
                "data": { "results": results },
            }));
        }
        "batch-create-images" => {
            let (Some(board_id), Some(miro_token), Some(items)) = (
                cmd.board_id.clone(),
                cmd.miro_token.clone(),
                cmd.items,
            ) else {
                send_resp(serde_json::json!({
                    "ok": false,
                    "error": "Missing required batch-create-images parameters",
                }));
                return;
            };

            let mut results: Vec<serde_json::Value> = Vec::with_capacity(items.len());
            for (idx, item) in items.into_iter().enumerate() {
                if idx > 0 {
                    tokio::time::sleep(Duration::from_millis(200)).await;
                }
                let fmt = if item.format.as_deref() == Some("svg") { "svg" } else { "png" };
                let scale = item.scale.unwrap_or(2.0);
                let sub_req_id = format!("{}-{}", req_id, idx);

                let export_payload = serde_json::json!({
                    "id": sub_req_id,
                    "action": "export",
                    "fileKey": item.file_key,
                    "shapeId": item.node_id,
                    "format": fmt,
                    "scale": scale,
                    "client": "miro",
                });

                match request_local_internal(&state, &pairing_id, export_payload, Some(25_000)).await {
                    Ok(export_res) => {
                        let data_url = export_res
                            .get("data")
                            .and_then(|d| d.get("dataUrl"))
                            .and_then(|v| v.as_str())
                            .or_else(|| export_res.get("dataUrl").and_then(|v| v.as_str()))
                            .unwrap_or("")
                            .to_string();
                        let resolved_name = export_res
                            .get("data")
                            .and_then(|d| d.get("name"))
                            .and_then(|v| v.as_str())
                            .or_else(|| export_res.get("name").and_then(|v| v.as_str()))
                            .or(item.node_name.as_deref())
                            .unwrap_or("")
                            .to_string();
                        let export_err = export_res.get("error").and_then(|v| v.as_str());

                        if export_err.is_some() || data_url.is_empty() {
                            results.push(serde_json::json!({
                                "ok": false,
                                "nodeId": item.node_id,
                                "fileKey": item.file_key,
                                "error": export_err.unwrap_or("Frame not found in open Figma file"),
                            }));
                            continue;
                        }

                        let create_req = MiroCreateImageRequest {
                            board_id: board_id.clone(),
                            title: item.title.clone().unwrap_or_else(|| resolved_name.clone()),
                            data_url,
                            format: fmt.to_string(),
                            x: item.x,
                            y: item.y,
                        };

                        match perform_miro_image_create(&state, &miro_token, &create_req).await {
                            Ok(created) => {
                                let created_id = created
                                    .get("id")
                                    .and_then(|v| v.as_str())
                                    .unwrap_or("")
                                    .to_string();
                                results.push(serde_json::json!({
                                    "ok": true,
                                    "itemId": created_id,
                                    "nodeId": item.node_id,
                                    "fileKey": item.file_key,
                                    "name": resolved_name,
                                    "local": true,
                                }));
                            }
                            Err((_, msg)) => {
                                results.push(serde_json::json!({
                                    "ok": false,
                                    "nodeId": item.node_id,
                                    "fileKey": item.file_key,
                                    "error": msg,
                                }));
                            }
                        }
                    }
                    Err(err) => {
                        results.push(serde_json::json!({
                            "ok": false,
                            "nodeId": item.node_id,
                            "fileKey": item.file_key,
                            "error": err,
                        }));
                    }
                }
            }

            send_resp(serde_json::json!({
                "ok": true,
                "data": { "results": results },
            }));
        }
        _ => {}
    }
}

/// Spawns the native Rust Ably Realtime WebSocket supervisor task.
/// Runs inside Tokio completely outside WKWebView, so macOS background tab throttling
/// and window hiding to the tray never pause heartbeats or drop selection/hotkey events.
pub fn spawn_ably_control_supervisor(
    state: AppState,
    mut desired_rx: watch::Receiver<CloudControlDesired>,
    mut event_rx: mpsc::UnboundedReceiver<CloudOutboundEvent>,
) {
    tokio::spawn(async move {
        let http_client = reqwest::Client::new();
        let mut backoff_secs: u64 = 2;

        loop {
            let desired = desired_rx.borrow().clone();
            let active_pairing = if desired.enabled && !desired.has_local_target {
                desired.pairing_id.clone()
            } else {
                None
            };

            let Some(pairing_id) = active_pairing else {
                state.set_cloud_miro_connected(false).await;
                // Drain queued events while idle so stale selections aren't sent later
                while event_rx.try_recv().is_ok() {}
                if desired_rx.changed().await.is_err() {
                    break;
                }
                backoff_secs = 2;
                continue;
            };

            let channel_name = format!("figma:{}", pairing_id);

            let token = match fetch_ably_access_token(&http_client, &desired.api_base, &pairing_id).await {
                Ok(t) => t,
                Err(err) => {
                    state
                        .log(
                            "CloudBridge",
                            format!("{} — retrying in {}s...", err, backoff_secs),
                        )
                        .await;
                    tokio::select! {
                        _ = tokio::time::sleep(Duration::from_secs(backoff_secs)) => {}
                        res = desired_rx.changed() => {
                            if res.is_err() { break; }
                            backoff_secs = 2;
                            continue;
                        }
                    }
                    backoff_secs = (backoff_secs * 2).min(15);
                    continue;
                }
            };

            let mut ws_url = match reqwest::Url::parse("wss://realtime.ably.io/") {
                Ok(u) => u,
                Err(_) => break,
            };
            ws_url
                .query_pairs_mut()
                .append_pair("accessToken", &token)
                .append_pair("format", "json")
                .append_pair("v", "6");

            let ws_stream = match connect_async(ws_url.as_str()).await {
                Ok((stream, _)) => stream,
                Err(err) => {
                    state
                        .log(
                            "CloudBridge",
                            format!("Ably WS connect failed ({}) — retrying in {}s...", err, backoff_secs),
                        )
                        .await;
                    tokio::select! {
                        _ = tokio::time::sleep(Duration::from_secs(backoff_secs)) => {}
                        res = desired_rx.changed() => {
                            if res.is_err() { break; }
                            backoff_secs = 2;
                            continue;
                        }
                    }
                    backoff_secs = (backoff_secs * 2).min(15);
                    continue;
                }
            };

            let (mut ws_sink, mut ws_source) = ws_stream.split();
            let (ws_tx, mut ws_rx) = mpsc::unbounded_channel::<(String, serde_json::Value)>();
            let mut heartbeat = tokio::time::interval(Duration::from_secs(HEARTBEAT_INTERVAL_SECS));
            heartbeat.tick().await; // consume immediate first tick

            let mut attached = false;
            let mut msg_serial: u64 = 0;
            let mut last_selection_at: Option<Instant> = None;
            let mut pending_selection: Option<serde_json::Value> = None;
            let mut selection_flush = tokio::time::interval(Duration::from_millis(200));

            let disconnect_reason: String = loop {
                tokio::select! {
                    changed = desired_rx.changed() => {
                        if changed.is_err() {
                            let _ = ws_sink.send(Message::Close(None)).await;
                            return;
                        }
                        let next = desired_rx.borrow().clone();
                        if !next.enabled || next.has_local_target || next.pairing_id.as_deref() != Some(pairing_id.as_str()) {
                            let _ = ws_sink.send(Message::Close(None)).await;
                            break "configuration or pairing changed".to_string();
                        }
                    }

                    _ = heartbeat.tick() => {
                        if ws_sink.send(Message::Text(r#"{"action":0}"#.to_string())).await.is_err() {
                            break "heartbeat send failed".to_string();
                        }
                    }

                    _ = selection_flush.tick() => {
                        if attached {
                            if let Some(payload) = pending_selection.take() {
                                let ready = last_selection_at
                                    .map(|t| t.elapsed().as_millis() >= SELECTION_THROTTLE_MS)
                                    .unwrap_or(true);
                                if ready {
                                    last_selection_at = Some(Instant::now());
                                    let frame = build_ably_publish_frame(&channel_name, "selection", payload, msg_serial);
                                    msg_serial += 1;
                                    if ws_sink.send(Message::Text(frame)).await.is_err() {
                                        break "selection publish failed".to_string();
                                    }
                                } else {
                                    pending_selection = Some(payload);
                                }
                            }
                        }
                    }

                    Some((out_name, out_data)) = ws_rx.recv() => {
                        let frame = build_ably_publish_frame(&channel_name, &out_name, out_data, msg_serial);
                        msg_serial += 1;
                        if ws_sink.send(Message::Text(frame)).await.is_err() {
                            break "response send failed".to_string();
                        }
                    }

                    Some(ev) = event_rx.recv() => {
                        if !attached {
                            if let CloudOutboundEvent::Selection(payload) = ev {
                                pending_selection = Some(payload);
                            }
                            continue;
                        }
                        match ev {
                            CloudOutboundEvent::Hotkey(payload) => {
                                let frame = build_ably_publish_frame(&channel_name, "hotkey", payload, msg_serial);
                                msg_serial += 1;
                                if ws_sink.send(Message::Text(frame)).await.is_err() {
                                    break "hotkey publish failed".to_string();
                                }
                            }
                            CloudOutboundEvent::Selection(payload) => {
                                let ready = last_selection_at
                                    .map(|t| t.elapsed().as_millis() >= SELECTION_THROTTLE_MS)
                                    .unwrap_or(true);
                                if ready {
                                    last_selection_at = Some(Instant::now());
                                    pending_selection = None;
                                    let frame = build_ably_publish_frame(&channel_name, "selection", payload, msg_serial);
                                    msg_serial += 1;
                                    if ws_sink.send(Message::Text(frame)).await.is_err() {
                                        break "selection publish failed".to_string();
                                    }
                                } else {
                                    pending_selection = Some(payload);
                                }
                            }
                        }
                    }

                    incoming = ws_source.next() => {
                        match incoming {
                            Some(Ok(Message::Text(text))) => {
                                if let Ok(msg) = serde_json::from_str::<serde_json::Value>(&text) {
                                    let action = msg.get("action").and_then(|v| v.as_i64()).unwrap_or(-1);
                                    match action {
                                        0 => {
                                            // Ably HEARTBEAT
                                            let _ = ws_sink.send(Message::Text(r#"{"action":0}"#.to_string())).await;
                                        }
                                        4 => {
                                            // Ably CONNECTED -> ATTACH channel
                                            backoff_secs = 2;
                                            let attach = serde_json::json!({
                                                "action": 10,
                                                "channel": channel_name,
                                            })
                                            .to_string();
                                            if ws_sink.send(Message::Text(attach)).await.is_err() {
                                                break "attach send failed".to_string();
                                            }
                                        }
                                        11 => {
                                            // Ably ATTACHED -> enter PRESENCE
                                            attached = true;
                                            let presence_data = serde_json::json!({
                                                "ready": true,
                                                "bridge": true,
                                                "nativeRust": true,
                                                "version": env!("CARGO_PKG_VERSION"),
                                            })
                                            .to_string();
                                            let presence = serde_json::json!({
                                                "action": 14,
                                                "msgSerial": msg_serial,
                                                "channel": channel_name,
                                                "presence": [
                                                    {
                                                        "action": 2,
                                                        "data": presence_data,
                                                        "encoding": "json",
                                                    }
                                                ]
                                            })
                                            .to_string();
                                            msg_serial += 1;
                                            let _ = ws_sink.send(Message::Text(presence)).await;
                                            state
                                                .log(
                                                    "CloudBridge",
                                                    format!("Connected to Ably control channel ({}) [Native Rust] — background-safe.", channel_name),
                                                )
                                                .await;
                                        }
                                        15 => {
                                            // Ably MESSAGE
                                            if let Some(messages) = msg.get("messages").and_then(|v| v.as_array()) {
                                                for m in messages {
                                                    let name = m.get("name").and_then(|v| v.as_str()).unwrap_or("");
                                                    if name != "bridge-cmd" {
                                                        continue;
                                                    }
                                                    let raw_data = match m.get("data") {
                                                        Some(serde_json::Value::String(s)) => {
                                                            serde_json::from_str::<serde_json::Value>(s).ok()
                                                        }
                                                        Some(v) => Some(v.clone()),
                                                        None => None,
                                                    };
                                                    if let Some(data_val) = raw_data {
                                                        if let Ok(cmd) = serde_json::from_value::<BridgeCommandPayload>(data_val) {
                                                            let st = state.clone();
                                                            let pid = pairing_id.clone();
                                                            let ch = channel_name.clone();
                                                            let tx = ws_tx.clone();
                                                            tokio::spawn(async move {
                                                                handle_bridge_command(st, pid, ch, cmd, tx).await;
                                                            });
                                                        }
                                                    }
                                                }
                                            }
                                        }
                                        6 | 8 | 9 | 13 => {
                                            // DISCONNECTED (6), CLOSED (8), ERROR (9), DETACHED (13)
                                            let err_msg = msg
                                                .get("error")
                                                .and_then(|e| e.get("message"))
                                                .and_then(|v| v.as_str())
                                                .unwrap_or("server disconnect");
                                            break format!("Ably action {} ({})", action, err_msg);
                                        }
                                        _ => {}
                                    }
                                }
                            }
                            Some(Ok(Message::Ping(payload))) => {
                                let _ = ws_sink.send(Message::Pong(payload)).await;
                            }
                            Some(Ok(Message::Close(_))) => {
                                break "Ably WS closed by server".to_string();
                            }
                            Some(Err(err)) => {
                                break format!("Ably WS read error: {}", err);
                            }
                            None => {
                                break "Ably WS stream ended".to_string();
                            }
                            _ => {}
                        }
                    }
                }
            };

            state.set_cloud_miro_connected(false).await;
            let still_wanted = {
                let d = desired_rx.borrow();
                d.enabled && !d.has_local_target && d.pairing_id.as_deref() == Some(pairing_id.as_str())
            };
            if still_wanted {
                state
                    .log(
                        "CloudBridge",
                        format!("Disconnected ({}) — reconnecting in {}s...", disconnect_reason, backoff_secs),
                    )
                    .await;
                tokio::select! {
                    _ = tokio::time::sleep(Duration::from_secs(backoff_secs)) => {}
                    res = desired_rx.changed() => {
                        if res.is_err() { break; }
                        backoff_secs = 2;
                        continue;
                    }
                }
                backoff_secs = (backoff_secs * 2).min(15);
            } else {
                state
                    .log(
                        "CloudBridge",
                        format!("Closed Ably control channel ({}): {}", channel_name, disconnect_reason),
                    )
                    .await;
                backoff_secs = 2;
            }
        }
    });
}

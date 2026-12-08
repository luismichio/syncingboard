/**
 * Settings UI bridge for SyncingBridge's Native Rust Ably Control Channel.
 *
 * The Ably Realtime WebSocket runs natively inside Rust (`src-tauri/src/ably_client.rs`)
 * on Tokio, and settings persist in `app_config_dir()/cloud-settings.json` so tray-only
 * macOS launches work immediately without waiting for WKWebView.
 */

import { invoke } from '@tauri-apps/api/core';

interface CloudSettingsConfig {
  enabled: boolean;
  apiBase: string;
}

export function initAblyCloudBridge(): void {
  const cloudToggle = document.getElementById('toggle-cloud-control') as HTMLInputElement | null;
  if (!cloudToggle) return;

  // Hydrate toggle from Rust's persisted cloud-settings.json
  void invoke<CloudSettingsConfig>('get_cloud_control_config')
    .then((cfg) => {
      cloudToggle.checked = cfg.enabled;
    })
    .catch(() => {});

  cloudToggle.addEventListener('change', () => {
    void invoke('set_cloud_control_config', {
      enabled: cloudToggle.checked,
      apiBase: null,
    }).catch(() => {});
  });
}

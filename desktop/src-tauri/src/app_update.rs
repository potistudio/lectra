//! Update check. The JS updater API cannot choose the endpoint, so the check runs here and hands
//! back the same metadata the plugin's own command does; download and install stay in the plugin.

use serde::Serialize;
use tauri::{Manager, ResourceId, Url, Webview};
use tauri_plugin_updater::UpdaterExt;

/// Holds the `latest.json` of the newest release, prereleases included (see `release.yml`).
const DEV_ENDPOINT: &str = "https://github.com/tomakura/lectra/releases/download/channel-dev/latest.json";

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct UpdateMetadata {
    rid: ResourceId,
    current_version: String,
    version: String,
    body: Option<String>,
    raw_json: serde_json::Value,
}

/// `dev` also offers development (prerelease) versions.
#[tauri::command]
pub(crate) async fn check_app_update(webview: Webview, dev: bool) -> Result<Option<UpdateMetadata>, String> {
    let mut builder = webview.updater_builder();
    if dev {
        let url = Url::parse(DEV_ENDPOINT).map_err(|e| e.to_string())?;
        builder = builder.endpoints(vec![url]).map_err(|e| e.to_string())?;
    }
    let update = builder.build().map_err(|e| e.to_string())?.check().await.map_err(|e| e.to_string())?;
    Ok(update.map(|update| UpdateMetadata {
        current_version: update.current_version.clone(),
        version: update.version.clone(),
        body: update.body.clone(),
        raw_json: update.raw_json.clone(),
        rid: webview.resources_table().add(update),
    }))
}

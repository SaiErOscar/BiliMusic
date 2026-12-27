//! MV 导出（参考 electron/mvExport.ts、spectrum.ts、encoders.ts）
use serde_json::Value;
use tauri::AppHandle;

use crate::state::Core;

pub async fn handle(_app: &AppHandle, _core: &Core, _channel: &str, _args: &[Value]) -> Option<Result<Value, String>> {
    None
}


// Prevents additional console window on Windows in release, DO NOT REMOVE!!
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    if std::env::args().any(|a| a == "--mcp-proxy") {
        bilimusic_lib::run_mcp_proxy();
        return;
    }
    bilimusic_lib::run()
}

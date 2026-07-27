use serde::Serialize;
use std::path::Path;
use walkdir::WalkDir;
use std::fs;
use std::fs::OpenOptions;
use std::io::Write;
use std::time::UNIX_EPOCH;
use tauri::{ipc::Response, AppHandle, Manager};

#[tauri::command]
fn load_app_storage(app: AppHandle) -> Result<Option<String>, String> {
    let storage_path = app
        .path()
        .app_data_dir()
        .map_err(|error| format!("앱 데이터 경로를 확인하지 못했습니다: {}", error))?
        .join("bookshelf-storage.json");

    if !storage_path.exists() {
        return Ok(None);
    }

    fs::read_to_string(storage_path)
        .map(Some)
        .map_err(|error| format!("앱 설정을 읽지 못했습니다: {}", error))
}

#[tauri::command]
fn save_app_storage(app: AppHandle, content: String) -> Result<(), String> {
    let data_dir = app
        .path()
        .app_data_dir()
        .map_err(|error| format!("앱 데이터 경로를 확인하지 못했습니다: {}", error))?;
    fs::create_dir_all(&data_dir)
        .map_err(|error| format!("앱 데이터 폴더를 만들지 못했습니다: {}", error))?;
    fs::write(data_dir.join("bookshelf-storage.json"), content)
        .map_err(|error| format!("앱 설정을 저장하지 못했습니다: {}", error))
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ScannedBook {
    id: String,
    title: String,

    #[serde(rename = "type")]
    file_type: String,

    path: String,
    updated_at: u64,
}

#[tauri::command]
fn scan_books(directory: String) -> Result<Vec<ScannedBook>, String> {
    let root = Path::new(&directory);

    if !root.exists() {
        return Err(format!("폴더가 존재하지 않습니다: {}", directory));
    }

    if !root.is_dir() {
        return Err(format!("폴더 경로가 아닙니다: {}", directory));
    }

    let mut books: Vec<ScannedBook> = WalkDir::new(root)
        .follow_links(false)
        .into_iter()
        .filter_map(Result::ok)
        .filter(|entry| entry.file_type().is_file())
        .filter_map(|entry| {
            let path = entry.path();

            let extension = path
                .extension()?
                .to_string_lossy()
                .to_lowercase();

            if extension != "pdf" && extension != "txt" && extension != "md" {
                return None;
            }

            let title = path
                .file_stem()?
                .to_string_lossy()
                .to_string();

            let full_path = path.to_string_lossy().to_string();
            let metadata = entry.metadata().ok()?;
            let created_at = metadata
                .created()
                .ok()
                .and_then(|value| value.duration_since(UNIX_EPOCH).ok())
                .map(|value| value.as_millis() as u64)
                .unwrap_or(0);
            let modified_at = metadata
                .modified()
                .ok()
                .and_then(|value| value.duration_since(UNIX_EPOCH).ok())
                .map(|value| value.as_millis() as u64)
                .unwrap_or(0);

            Some(ScannedBook {
                id: full_path.clone(),
                title,
                file_type: extension.to_uppercase(),
                path: full_path,
                updated_at: created_at.max(modified_at),
            })
        })
        .collect();

    books.sort_by(|a, b| {
        a.title
            .to_lowercase()
            .cmp(&b.title.to_lowercase())
    });

    Ok(books)
}

#[tauri::command]
fn read_document(path: String) -> Result<Response, String> {
    let document_path = Path::new(&path);

    if !document_path.exists() {
        return Err(format!("파일이 존재하지 않습니다: {}", path));
    }

    if !document_path.is_file() {
        return Err(format!("파일 경로가 아닙니다: {}", path));
    }

    let extension = document_path
        .extension()
        .and_then(|value| value.to_str())
        .unwrap_or("")
        .to_lowercase();

    if extension != "pdf" && extension != "txt" && extension != "md" {
        return Err("PDF, TXT, MD 파일만 열 수 있습니다.".to_string());
    }

    let data = fs::read(document_path)
        .map_err(|error| format!("파일을 읽지 못했습니다: {}", error))?;

    Ok(Response::new(data))
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct FolderOption {
    name: String,
    path: String,
}

#[tauri::command]
fn write_text_document(path: String, content: String) -> Result<(), String> {
    let document_path = Path::new(&path);

    if !document_path.exists() || !document_path.is_file() {
        return Err(format!("TXT 파일을 찾을 수 없습니다: {}", path));
    }

    let extension = document_path
        .extension()
        .and_then(|value| value.to_str())
        .unwrap_or("")
        .to_lowercase();

    if extension != "txt" && extension != "md" {
        return Err("TXT와 MD 파일만 편집할 수 있습니다.".to_string());
    }

    fs::write(document_path, content.as_bytes())
        .map_err(|error| format!("TXT 파일을 저장하지 못했습니다: {}", error))
}

#[tauri::command]
fn read_asset(path: String) -> Result<Response, String> {
    let asset_path = Path::new(&path);
    if !asset_path.exists() || !asset_path.is_file() {
        return Err(format!("이미지 파일을 찾을 수 없습니다: {}", path));
    }
    let data = fs::read(asset_path)
        .map_err(|error| format!("이미지를 읽지 못했습니다: {}", error))?;
    Ok(Response::new(data))
}

#[tauri::command]
fn save_pasted_image(
    document_path: String,
    extension: String,
    data: Vec<u8>,
) -> Result<String, String> {
    let document = Path::new(&document_path);
    let document_extension = document
        .extension()
        .and_then(|value| value.to_str())
        .unwrap_or("")
        .to_lowercase();
    if document_extension != "txt" && document_extension != "md" {
        return Err("TXT와 MD 문서에만 이미지를 붙여넣을 수 있습니다.".to_string());
    }

    let safe_extension = match extension.to_lowercase().as_str() {
        "jpg" | "jpeg" => "jpg",
        "gif" => "gif",
        "webp" => "webp",
        _ => "png",
    };
    let stem = document
        .file_stem()
        .and_then(|value| value.to_str())
        .ok_or_else(|| "문서 이름을 확인할 수 없습니다.".to_string())?;
    let parent = document
        .parent()
        .ok_or_else(|| "문서 폴더를 확인할 수 없습니다.".to_string())?;
    let assets_name = format!("{}.assets", stem);
    let assets_path = parent.join(&assets_name);
    fs::create_dir_all(&assets_path)
        .map_err(|error| format!("이미지 폴더를 만들지 못했습니다: {}", error))?;

    let timestamp = std::time::SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|value| value.as_millis())
        .unwrap_or(0);
    let file_name = format!("image-{}.{}", timestamp, safe_extension);
    let image_path = assets_path.join(&file_name);
    fs::write(&image_path, data)
        .map_err(|error| format!("이미지를 저장하지 못했습니다: {}", error))?;

    Ok(format!("{}/{}", assets_name, file_name))
}

#[tauri::command]
fn create_text_document(directory: String, file_name: String) -> Result<String, String> {
    let root = Path::new(&directory);

    if !root.exists() || !root.is_dir() {
        return Err(format!("책장 디렉터리를 찾을 수 없습니다: {}", directory));
    }

    let trimmed_name = file_name.trim();
    if trimmed_name.is_empty() {
        return Err("파일명을 입력해 주세요.".to_string());
    }

    if trimmed_name.contains(['/', '\\', ':', '*', '?', '"', '<', '>', '|']) {
        return Err("파일명에 사용할 수 없는 문자가 있습니다.".to_string());
    }

    let final_name = if trimmed_name.to_lowercase().ends_with(".txt") {
        trimmed_name.to_string()
    } else {
        format!("{}.txt", trimmed_name)
    };
    let document_path = root.join(final_name);

    let mut file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&document_path)
        .map_err(|error| {
            if error.kind() == std::io::ErrorKind::AlreadyExists {
                "같은 이름의 TXT 파일이 이미 있습니다.".to_string()
            } else {
                format!("TXT 파일을 만들지 못했습니다: {}", error)
            }
        })?;

    file.write_all(&[])
        .map_err(|error| format!("TXT 파일을 초기화하지 못했습니다: {}", error))?;

    Ok(document_path.to_string_lossy().to_string())
}

#[tauri::command]
fn list_folders(directory: String) -> Result<Vec<FolderOption>, String> {
    let root = Path::new(&directory);
    if !root.exists() || !root.is_dir() {
        return Err(format!("책장 디렉터리를 찾을 수 없습니다: {}", directory));
    }

    let mut folders: Vec<FolderOption> = WalkDir::new(root)
        .min_depth(1)
        .follow_links(false)
        .into_iter()
        .filter_map(Result::ok)
        .filter(|entry| entry.file_type().is_dir())
        .map(|entry| {
            let path = entry.path();
            let name = path
                .strip_prefix(root)
                .unwrap_or(path)
                .to_string_lossy()
                .to_string();
            FolderOption {
                name,
                path: path.to_string_lossy().to_string(),
            }
        })
        .collect();

    folders.sort_by(|a, b| a.name.to_lowercase().cmp(&b.name.to_lowercase()));
    Ok(folders)
}

#[tauri::command]
fn create_folder(directory: String, folder_name: String) -> Result<String, String> {
    let root = Path::new(&directory);
    if !root.exists() || !root.is_dir() {
        return Err(format!("책장 디렉터리를 찾을 수 없습니다: {}", directory));
    }

    let name = folder_name.trim();
    if name.is_empty() {
        return Err("폴더명을 입력해 주세요.".to_string());
    }
    if name.contains(['/', '\\', ':', '*', '?', '"', '<', '>', '|']) {
        return Err("폴더명에 사용할 수 없는 문자가 있습니다.".to_string());
    }

    let folder_path = root.join(name);
    fs::create_dir(&folder_path).map_err(|error| {
        if error.kind() == std::io::ErrorKind::AlreadyExists {
            "같은 이름의 폴더가 이미 있습니다.".to_string()
        } else {
            format!("폴더를 만들지 못했습니다: {}", error)
        }
    })?;

    Ok(folder_path.to_string_lossy().to_string())
}

#[tauri::command]
fn rename_library_directory(path: String, folder_name: String) -> Result<String, String> {
    let current_path = Path::new(&path);
    if !current_path.exists() || !current_path.is_dir() {
        return Err(format!("책장 폴더를 찾을 수 없습니다: {}", path));
    }

    let name = folder_name.trim();
    if name.is_empty() {
        return Err("폴더명을 입력해 주세요.".to_string());
    }
    if name.contains(['/', '\\', ':', '*', '?', '"', '<', '>', '|']) {
        return Err("폴더명에 사용할 수 없는 문자가 있습니다.".to_string());
    }

    let parent = current_path
        .parent()
        .ok_or_else(|| "상위 폴더를 확인할 수 없습니다.".to_string())?;
    let new_path = parent.join(name);
    if new_path == current_path {
        return Ok(path);
    }
    if new_path.exists() {
        return Err("같은 이름의 폴더가 이미 있습니다.".to_string());
    }

    fs::rename(current_path, &new_path)
        .map_err(|error| format!("책장 폴더명을 변경하지 못했습니다: {}", error))?;
    Ok(new_path.to_string_lossy().to_string())
}

#[tauri::command]
fn move_document(
    path: String,
    source_library_directory: String,
    target_library_directory: String,
    target_directory: String,
) -> Result<String, String> {
    let source = Path::new(&path);
    let source_root = Path::new(&source_library_directory)
        .canonicalize()
        .map_err(|error| format!("현재 책장 경로를 확인하지 못했습니다: {}", error))?;
    let target_root = Path::new(&target_library_directory)
        .canonicalize()
        .map_err(|error| format!("대상 책장 경로를 확인하지 못했습니다: {}", error))?;
    let target = Path::new(&target_directory)
        .canonicalize()
        .map_err(|error| format!("이동할 폴더를 확인하지 못했습니다: {}", error))?;
    let canonical_source = source
        .canonicalize()
        .map_err(|error| format!("파일 경로를 확인하지 못했습니다: {}", error))?;

    if !canonical_source.starts_with(&source_root) || !target.starts_with(&target_root) {
        return Err("등록된 책장 밖으로 파일을 이동할 수 없습니다.".to_string());
    }
    if !target.is_dir() {
        return Err("이동할 위치가 폴더가 아닙니다.".to_string());
    }

    let file_name = source
        .file_name()
        .ok_or_else(|| "파일명을 확인할 수 없습니다.".to_string())?;
    let destination = target.join(file_name);
    if destination.exists() {
        return Err("이동할 폴더에 같은 이름의 파일이 이미 있습니다.".to_string());
    }

    fs::rename(&canonical_source, &destination)
        .map_err(|error| format!("파일을 이동하지 못했습니다: {}", error))?;
    Ok(destination.to_string_lossy().to_string())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .invoke_handler(tauri::generate_handler![
        scan_books,
        read_document,
        write_text_document,
        read_asset,
        save_pasted_image,
        create_text_document,
        list_folders,
        create_folder,
        rename_library_directory,
        move_document,
        load_app_storage,
        save_app_storage
    ])
        .run(tauri::generate_context!())
        .expect("error while running Tauri application");
}

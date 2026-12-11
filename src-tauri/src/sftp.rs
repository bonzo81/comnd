use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};

use russh_sftp::client::{error::Error as SftpError, SftpSession};
use russh_sftp::protocol::{FileType, OpenFlags, StatusCode};
use serde::{Deserialize, Serialize};
use tauri::{Emitter, State};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::sync::watch;

use crate::state::AppState;

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum TransferDirection {
    Upload,
    Download,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TransferRequest {
    transfer_id: String,
    session_id: u64,
    direction: TransferDirection,
    local_path: String,
    remote_path: String,
    overwrite: bool,
}

#[derive(Clone, Serialize)]
struct TransferProgress {
    transfer_id: String,
    session_id: u64,
    transferred: u64,
    total: u64,
}

type Transfers = HashMap<String, (u64, watch::Sender<bool>)>;

fn transfers() -> &'static Mutex<Transfers> {
    static TRANSFERS: OnceLock<Mutex<Transfers>> = OnceLock::new();
    TRANSFERS.get_or_init(|| Mutex::new(HashMap::new()))
}

struct TransferGuard(String);

impl Drop for TransferGuard {
    fn drop(&mut self) {
        if let Ok(mut active) = transfers().lock() {
            active.remove(&self.0);
        } else {
            log::error!("Could not remove finished SFTP transfer from registry");
        }
    }
}

pub fn cancel_session_transfers(session_id: u64) {
    match transfers().lock() {
        Ok(active) => {
            for (owner, cancel) in active.values() {
                if *owner == session_id {
                    let _ = cancel.send(true);
                }
            }
        }
        Err(error) => log::error!("Could not cancel SFTP transfers: {error}"),
    }
}

#[tauri::command]
pub async fn sftp_cancel(
    transfer_id: String,
    wait_for_registration: Option<bool>,
) -> Result<(), String> {
    let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(15);
    loop {
        {
            let active = transfers().lock().map_err(|error| error.to_string())?;
            if let Some((_, cancel)) = active.get(&transfer_id) {
                return cancel
                    .send(true)
                    .map_err(|_| "The transfer is no longer running".to_string());
            }
        }
        if !wait_for_registration.unwrap_or(false) || tokio::time::Instant::now() >= deadline {
            return Err("The transfer is no longer running".to_string());
        }
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    }
}

async fn remote_exists(sftp: &SftpSession, path: &str) -> Result<bool, String> {
    match sftp.symlink_metadata(path.to_string()).await {
        Ok(_) => Ok(true),
        Err(SftpError::Status(status)) if status.status_code == StatusCode::NoSuchFile => Ok(false),
        Err(error) => Err(format!("Could not check the remote destination: {error}")),
    }
}

#[tauri::command]
pub async fn sftp_destination_exists(
    session_id: u64,
    direction: TransferDirection,
    local_path: String,
    remote_path: String,
    state: State<'_, AppState>,
) -> Result<bool, String> {
    match direction {
        TransferDirection::Download => match tokio::fs::symlink_metadata(&local_path).await {
            Ok(_) => Ok(true),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(false),
            Err(error) => Err(format!("Could not check the local destination: {error}")),
        },
        TransferDirection::Upload => {
            let session = state
                .ssh
                .lock()
                .await
                .get_session(session_id)
                .ok_or_else(|| "The SSH session is no longer connected".to_string())?;
            let sftp = session.open_sftp().await?;
            remote_exists(&sftp, &remote_path).await
        }
    }
}

async fn copy_stream<R: AsyncRead + Unpin, W: AsyncWrite + Unpin>(
    source: &mut R,
    target: &mut W,
    cancel: &mut watch::Receiver<bool>,
    mut progress: impl FnMut(u64),
) -> Result<(), String> {
    let mut buffer = vec![0; 64 * 1024];
    let mut transferred = 0u64;
    let mut reported = 0u64;
    let mut last_report = std::time::Instant::now();
    loop {
        if *cancel.borrow() {
            return Err("Transfer cancelled".to_string());
        }
        let count = tokio::select! {
            changed = cancel.changed() => {
                changed.map_err(|_| "Transfer cancellation channel closed".to_string())?;
                return Err("Transfer cancelled".to_string());
            }
            result = source.read(&mut buffer) => result.map_err(|error| format!("Could not read file: {error}"))?,
        };
        if count == 0 {
            if transferred != reported {
                progress(transferred);
            }
            return Ok(());
        }
        tokio::select! {
            changed = cancel.changed() => {
                changed.map_err(|_| "Transfer cancellation channel closed".to_string())?;
                return Err("Transfer cancelled".to_string());
            }
            result = target.write_all(&buffer[..count]) => result.map_err(|error| format!("Could not write file: {error}"))?,
        }
        transferred += count as u64;
        if last_report.elapsed() >= std::time::Duration::from_millis(100) {
            progress(transferred);
            reported = transferred;
            last_report = std::time::Instant::now();
        }
    }
}

fn local_temporary_path(destination: &Path) -> Result<PathBuf, String> {
    let parent = destination
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .ok_or_else(|| "The destination has no parent directory".to_string())?;
    Ok(parent.join(format!(".comnd-{}.part", uuid::Uuid::new_v4())))
}

async fn install_local(
    temp: &Path,
    destination: &Path,
    overwrite: bool,
    cancel: &mut watch::Receiver<bool>,
) -> Result<(), String> {
    if *cancel.borrow() {
        return Err("Transfer cancelled".to_string());
    }
    if overwrite {
        #[cfg(unix)]
        match tokio::fs::symlink_metadata(destination).await {
            Ok(metadata) => {
                use std::os::unix::fs::PermissionsExt;
                let mode = metadata.permissions().mode() & 0o600;
                tokio::fs::set_permissions(temp, std::fs::Permissions::from_mode(mode))
                    .await
                    .map_err(|error| format!("Could not protect the local replacement: {error}"))?;
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => {
                return Err(format!(
                    "Could not inspect local replacement permissions: {error}"
                ))
            }
        }
        tokio::fs::rename(temp, destination)
            .await
            .map_err(|error| format!("Could not replace the local destination: {error}"))
    } else {
        if tokio::fs::hard_link(temp, destination).await.is_err() {
            install_local_copy(temp, destination, cancel).await?;
        }
        tokio::fs::remove_file(temp).await.map_err(|error| {
            format!(
                "File saved, but could not remove temporary file {}: {error}",
                temp.display()
            )
        })
    }
}

async fn create_private_file(path: &Path) -> Result<tokio::fs::File, String> {
    let mut options = tokio::fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    options.mode(0o600);
    options
        .open(path)
        .await
        .map_err(|error| format!("Could not create local file {}: {error}", path.display()))
}

async fn install_local_copy(
    temp: &Path,
    destination: &Path,
    cancel: &mut watch::Receiver<bool>,
) -> Result<(), String> {
    let mut source = tokio::fs::File::open(temp)
        .await
        .map_err(|error| format!("Could not open the completed download: {error}"))?;
    let mut target = create_private_file(destination).await?;
    let result = async {
        copy_stream(&mut source, &mut target, cancel, |_| {}).await?;
        target
            .shutdown()
            .await
            .map_err(|error| format!("Could not finish the local download: {error}"))?;
        if *cancel.borrow() {
            return Err("Transfer cancelled".to_string());
        }
        Ok(())
    }
    .await;
    drop(target);
    match result {
        Ok(()) => Ok(()),
        Err(error) => Err(cleanup_local(destination, error).await),
    }
}

async fn cleanup_local(temp: &Path, error: String) -> String {
    match tokio::fs::remove_file(temp).await {
        Ok(()) => error,
        Err(cleanup) if cleanup.kind() == std::io::ErrorKind::NotFound => error,
        Err(cleanup) => format!(
            "{error}; could not remove temporary file {}: {cleanup}",
            temp.display()
        ),
    }
}

async fn cleanup_remote(sftp: &SftpSession, temp: &str, error: String) -> String {
    match tokio::time::timeout(
        std::time::Duration::from_secs(5),
        sftp.remove_file(temp.to_string()),
    )
    .await
    {
        Ok(Ok(())) => error,
        Ok(Err(cleanup)) => {
            format!("{error}; could not remove remote temporary file {temp}: {cleanup}")
        }
        Err(_) => format!("{error}; timed out removing remote temporary file {temp}"),
    }
}

#[tauri::command]
pub async fn sftp_transfer(
    request: TransferRequest,
    app: tauri::AppHandle,
    state: State<'_, AppState>,
) -> Result<(), String> {
    let TransferRequest {
        transfer_id,
        session_id,
        direction,
        local_path,
        remote_path,
        overwrite,
    } = request;
    uuid::Uuid::parse_str(&transfer_id).map_err(|_| "Invalid transfer ID".to_string())?;
    let (parent, name) = remote_path
        .rsplit_once('/')
        .ok_or_else(|| "Invalid remote file path".to_string())?;
    if name.is_empty() || name == "." || name == ".." || name.contains(['\\', '\0']) {
        return Err("Invalid remote file name".to_string());
    }
    let temp_remote = format!("{parent}/.comnd-{}.part", uuid::Uuid::new_v4());
    let local = PathBuf::from(local_path);
    if !local.is_absolute() {
        return Err("The local file path must be absolute".to_string());
    }
    let (sender, mut cancel) = watch::channel(false);
    let session = {
        let manager = state.ssh.lock().await;
        let session = manager
            .get_session(session_id)
            .ok_or_else(|| "The SSH session is no longer connected".to_string())?;
        let mut active = transfers().lock().map_err(|error| error.to_string())?;
        if active.contains_key(&transfer_id) {
            return Err("Transfer ID is already in use".to_string());
        }
        active.insert(transfer_id.clone(), (session_id, sender));
        session
    };
    let _guard = TransferGuard(transfer_id.clone());
    if let Err(error) = app.emit(
        "sftp-progress",
        TransferProgress {
            transfer_id: transfer_id.clone(),
            session_id,
            transferred: 0,
            total: 0,
        },
    ) {
        log::warn!("Could not emit SFTP transfer progress: {error}");
    }
    let sftp = tokio::select! {
        changed = cancel.changed() => {
            changed.map_err(|_| "Transfer cancellation channel closed".to_string())?;
            return Err("Transfer cancelled".to_string());
        }
        result = session.open_sftp() => result?,
    };
    if *cancel.borrow() {
        return Err("Transfer cancelled".to_string());
    }

    match direction {
        TransferDirection::Upload => {
            let metadata = tokio::fs::symlink_metadata(&local)
                .await
                .map_err(|error| format!("Could not inspect local file: {error}"))?;
            if !metadata.file_type().is_file() {
                return Err("The local source must be a regular file".to_string());
            }
            if !overwrite && remote_exists(&sftp, &remote_path).await? {
                return Err("The remote destination already exists".to_string());
            }
            let mut source = tokio::fs::File::open(&local)
                .await
                .map_err(|error| format!("Could not open local file: {error}"))?;
            let mut target = sftp
                .open_with_flags(
                    temp_remote.clone(),
                    OpenFlags::CREATE | OpenFlags::EXCLUDE | OpenFlags::WRITE,
                )
                .await
                .map_err(|error| {
                    format!("Could not create remote temporary file {temp_remote}: {error}; check this path if the server did not respond")
                })?;
            let emit = |transferred| {
                if let Err(error) = app.emit(
                    "sftp-progress",
                    TransferProgress {
                        transfer_id: transfer_id.clone(),
                        session_id,
                        transferred,
                        total: metadata.len(),
                    },
                ) {
                    log::warn!("Could not emit SFTP transfer progress: {error}");
                }
            };
            emit(0);
            let result = async {
                copy_stream(&mut source, &mut target, &mut cancel, emit).await?;
                target
                    .shutdown()
                    .await
                    .map_err(|error| format!("Could not finish remote file: {error}"))?;
                if *cancel.borrow() {
                    return Err("Transfer cancelled".to_string());
                }
                if overwrite {
                    match sftp
                        .posix_rename(temp_remote.clone(), remote_path.clone())
                        .await
                    {
                        Ok(true) => Ok(()),
                        Ok(false) => Err(
                            "The server does not support safe replacement of an existing file"
                                .to_string(),
                        ),
                        Err(error) => {
                            Err(format!("Could not replace the remote destination: {error}"))
                        }
                    }
                } else {
                    sftp.rename(temp_remote.clone(), remote_path.clone())
                        .await
                        .map_err(|error| {
                            format!("Could not create the remote destination: {error}")
                        })
                }
            }
            .await;
            drop(target);
            match result {
                Ok(()) => Ok(()),
                Err(error) => Err(cleanup_remote(&sftp, &temp_remote, error).await),
            }
        }
        TransferDirection::Download => {
            let metadata = sftp
                .symlink_metadata(remote_path.clone())
                .await
                .map_err(|error| format!("Could not inspect remote file: {error}"))?;
            if metadata.file_type() != FileType::File {
                return Err("The remote source must be a regular file".to_string());
            }
            if !overwrite {
                match tokio::fs::symlink_metadata(&local).await {
                    Ok(_) => return Err("The local destination already exists".to_string()),
                    Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                    Err(error) => {
                        return Err(format!("Could not check the local destination: {error}"))
                    }
                }
            }
            let mut source = sftp
                .open(remote_path)
                .await
                .map_err(|error| format!("Could not open remote file: {error}"))?;
            let temp = local_temporary_path(&local)?;
            let mut target = create_private_file(&temp).await?;
            let emit = |transferred| {
                if let Err(error) = app.emit(
                    "sftp-progress",
                    TransferProgress {
                        transfer_id: transfer_id.clone(),
                        session_id,
                        transferred,
                        total: metadata.size.unwrap_or(0),
                    },
                ) {
                    log::warn!("Could not emit SFTP transfer progress: {error}");
                }
            };
            emit(0);
            let result = async {
                copy_stream(&mut source, &mut target, &mut cancel, emit).await?;
                target
                    .shutdown()
                    .await
                    .map_err(|error| format!("Could not finish local file: {error}"))?;
                if *cancel.borrow() {
                    return Err("Transfer cancelled".to_string());
                }
                Ok(())
            }
            .await;
            drop(target);
            let result = match result {
                Ok(()) => install_local(&temp, &local, overwrite, &mut cancel).await,
                Err(error) => Err(error),
            };
            match result {
                Ok(()) => Ok(()),
                Err(error) => Err(cleanup_local(&temp, error).await),
            }
        }
    }
}

#[derive(Serialize)]
pub struct FileEntry {
    name: String,
    kind: &'static str,
    size: Option<u64>,
}

#[derive(Serialize)]
pub struct Directory {
    path: String,
    entries: Vec<FileEntry>,
}

#[derive(Serialize)]
#[serde(rename_all = "lowercase")]
pub enum FolderDestination {
    Missing,
    Directory,
    Other,
}

fn local_folder_kind(path: &Path) -> Result<FolderDestination, String> {
    match std::fs::symlink_metadata(path) {
        Ok(metadata) if metadata.file_type().is_dir() => Ok(FolderDestination::Directory),
        Ok(_) => Ok(FolderDestination::Other),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            Ok(FolderDestination::Missing)
        }
        Err(error) => Err(format!(
            "Could not inspect local folder {}: {error}",
            path.display()
        )),
    }
}

#[tauri::command]
pub async fn sftp_local_list(path: String) -> Result<Vec<FileEntry>, String> {
    let path = PathBuf::from(path);
    if !path.is_absolute() || !matches!(local_folder_kind(&path)?, FolderDestination::Directory) {
        return Err("The local source must be a regular folder".to_string());
    }
    let mut entries = Vec::new();
    let mut dir = tokio::fs::read_dir(&path)
        .await
        .map_err(|error| format!("Could not read local folder {}: {error}", path.display()))?;
    while let Some(entry) = dir
        .next_entry()
        .await
        .map_err(|error| format!("Could not read local folder {}: {error}", path.display()))?
    {
        let name = entry
            .file_name()
            .into_string()
            .map_err(|_| format!("A file name in {} is not valid UTF-8", path.display()))?;
        if name.is_empty() || name == "." || name == ".." || name.contains(['/', '\\', '\0']) {
            return Err(format!(
                "The local folder contains an invalid file name: {name:?}"
            ));
        }
        let metadata = tokio::fs::symlink_metadata(entry.path())
            .await
            .map_err(|error| format!("Could not inspect {}: {error}", entry.path().display()))?;
        let kind = if metadata.file_type().is_symlink() {
            "symlink"
        } else if metadata.is_dir() {
            "directory"
        } else if metadata.is_file() {
            "file"
        } else {
            "other"
        };
        entries.push(FileEntry {
            name,
            kind,
            size: if kind == "file" {
                Some(metadata.len())
            } else {
                None
            },
        });
    }
    entries.sort_by(|a, b| a.name.cmp(&b.name));
    Ok(entries)
}

#[tauri::command]
pub async fn sftp_folder_destination(
    session_id: u64,
    direction: TransferDirection,
    local_path: String,
    remote_path: String,
    create: bool,
    state: State<'_, AppState>,
) -> Result<FolderDestination, String> {
    let local = PathBuf::from(local_path);
    if !local.is_absolute() || !remote_path.starts_with('/') {
        return Err("Folder paths must be absolute".to_string());
    }
    match direction {
        TransferDirection::Download => {
            let kind = local_folder_kind(&local)?;
            if create && matches!(kind, FolderDestination::Missing) {
                tokio::fs::create_dir(&local).await.map_err(|error| {
                    format!("Could not create local folder {}: {error}", local.display())
                })?;
            }
            Ok(kind)
        }
        TransferDirection::Upload => {
            let session = state
                .ssh
                .lock()
                .await
                .get_session(session_id)
                .ok_or_else(|| "The SSH session is no longer connected".to_string())?;
            let sftp = session.open_sftp().await?;
            let kind = match sftp.symlink_metadata(remote_path.clone()).await {
                Ok(metadata) if metadata.file_type() == FileType::Dir => {
                    FolderDestination::Directory
                }
                Ok(_) => FolderDestination::Other,
                Err(SftpError::Status(status)) if status.status_code == StatusCode::NoSuchFile => {
                    FolderDestination::Missing
                }
                Err(error) => {
                    return Err(format!(
                        "Could not inspect remote folder {remote_path}: {error}"
                    ))
                }
            };
            if create && matches!(kind, FolderDestination::Missing) {
                sftp.create_dir(remote_path.clone())
                    .await
                    .map_err(|error| {
                        format!("Could not create remote folder {remote_path}: {error}")
                    })?;
            }
            Ok(kind)
        }
    }
}

#[tauri::command]
pub async fn sftp_list(
    session_id: u64,
    path: Option<String>,
    state: State<'_, AppState>,
) -> Result<Directory, String> {
    let session = {
        let manager = state.ssh.lock().await;
        manager
            .get_session(session_id)
            .ok_or_else(|| "The SSH session is no longer connected".to_string())?
    };
    let sftp = session.open_sftp().await?;
    let path = sftp
        .canonicalize(path.unwrap_or_else(|| ".".to_string()))
        .await
        .map_err(|error| format!("Could not open remote directory: {error}"))?;
    list_remote_directory(&sftp, path).await
}

#[tauri::command]
pub async fn sftp_list_folder(
    session_id: u64,
    path: String,
    state: State<'_, AppState>,
) -> Result<Directory, String> {
    let session = state
        .ssh
        .lock()
        .await
        .get_session(session_id)
        .ok_or_else(|| "The SSH session is no longer connected".to_string())?;
    let sftp = session.open_sftp().await?;
    let metadata = sftp
        .symlink_metadata(path.clone())
        .await
        .map_err(|error| format!("Could not inspect remote folder {path}: {error}"))?;
    if metadata.file_type() != FileType::Dir {
        return Err(format!("The remote source is not a regular folder: {path}"));
    }
    list_remote_directory(&sftp, path).await
}

async fn list_remote_directory(sftp: &SftpSession, path: String) -> Result<Directory, String> {
    let directory = sftp
        .read_dir(path.clone())
        .await
        .map_err(|error| format!("Could not list remote directory: {error}"))?;
    let mut entries = Vec::new();
    for entry in directory {
        let name = entry.file_name();
        if name == "." || name == ".." {
            continue;
        }
        if name.is_empty() || name.contains(['/', '\\', '\0']) {
            return Err("The remote server returned an invalid file name".to_string());
        }
        let kind = match entry.file_type() {
            russh_sftp::protocol::FileType::Dir => "directory",
            russh_sftp::protocol::FileType::File => "file",
            russh_sftp::protocol::FileType::Symlink => "symlink",
            _ => "other",
        };
        entries.push(FileEntry {
            name,
            kind,
            size: entry.metadata().size,
        });
    }
    entries.sort_by(|a, b| (a.kind != "directory", &a.name).cmp(&(b.kind != "directory", &b.name)));
    sftp.close()
        .await
        .map_err(|error| format!("Could not close the SFTP channel: {error}"))?;
    Ok(Directory { path, entries })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::fixtures::TempDir;

    #[tokio::test]
    async fn copy_install_supports_destinations_without_hard_links() {
        let dir = TempDir::new("sftp-copy-install");
        let source = dir.join("completed");
        let destination = dir.join("destination");
        tokio::fs::write(&source, b"new").await.unwrap();
        let (_sender, mut cancel) = watch::channel(false);
        install_local_copy(&source, &destination, &mut cancel)
            .await
            .unwrap();
        assert_eq!(tokio::fs::read(&destination).await.unwrap(), b"new");
        tokio::fs::write(&source, b"replacement").await.unwrap();
        assert!(install_local_copy(&source, &destination, &mut cancel)
            .await
            .is_err());
        assert_eq!(tokio::fs::read(&destination).await.unwrap(), b"new");
    }

    #[tokio::test]
    async fn cancelled_copy_install_removes_only_its_incomplete_destination() {
        let dir = TempDir::new("sftp-cancel-copy-install");
        let source = dir.join("completed");
        let destination = dir.join("destination");
        tokio::fs::write(&source, b"download").await.unwrap();
        let (sender, mut cancel) = watch::channel(false);
        sender.send(true).unwrap();
        assert!(*cancel.borrow_and_update());
        assert_eq!(
            install_local_copy(&source, &destination, &mut cancel).await,
            Err("Transfer cancelled".to_string())
        );
        assert!(!destination.exists());
        assert_eq!(tokio::fs::read(&source).await.unwrap(), b"download");
        tokio::fs::write(&destination, b"existing").await.unwrap();
        assert!(install_local_copy(&source, &destination, &mut cancel)
            .await
            .is_err());
        assert_eq!(tokio::fs::read(&destination).await.unwrap(), b"existing");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn downloads_are_private_and_retain_restrictive_replacement_permissions() {
        use std::os::unix::fs::PermissionsExt;
        let dir = TempDir::new("sftp-private-download");
        let temp = dir.join("partial");
        let destination = dir.join("destination");
        let mut file = create_private_file(&temp).await.unwrap();
        file.write_all(b"private").await.unwrap();
        drop(file);
        assert_eq!(
            std::fs::metadata(&temp).unwrap().permissions().mode() & 0o777,
            0o600
        );
        tokio::fs::write(&destination, b"old").await.unwrap();
        std::fs::set_permissions(&destination, std::fs::Permissions::from_mode(0o400)).unwrap();
        let (_sender, mut cancel) = watch::channel(false);
        install_local(&temp, &destination, true, &mut cancel)
            .await
            .unwrap();
        assert_eq!(
            std::fs::metadata(&destination)
                .unwrap()
                .permissions()
                .mode()
                & 0o777,
            0o400
        );
    }

    #[tokio::test]
    async fn cancellation_can_arrive_before_transfer_registration() {
        let id = uuid::Uuid::new_v4().to_string();
        let cancel_id = id.clone();
        let cancel_task = tokio::spawn(async move { sftp_cancel(cancel_id, Some(true)).await });
        tokio::time::sleep(std::time::Duration::from_millis(40)).await;
        let (sender, receiver) = watch::channel(false);
        transfers().lock().unwrap().insert(id.clone(), (1, sender));
        let _guard = TransferGuard(id);
        cancel_task.await.unwrap().unwrap();
        assert!(*receiver.borrow());
    }

    #[tokio::test]
    async fn local_folder_listing_identifies_entries_without_following_links() {
        let dir = TempDir::new("sftp-folder-list");
        tokio::fs::create_dir(dir.join("nested")).await.unwrap();
        tokio::fs::write(dir.join("file"), b"content")
            .await
            .unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink(dir.join("nested"), dir.join("link")).unwrap();

        let entries = sftp_local_list(dir.as_ref().to_string_lossy().into_owned())
            .await
            .unwrap();
        assert!(entries
            .iter()
            .any(|entry| entry.name == "file" && entry.kind == "file"));
        assert!(entries
            .iter()
            .any(|entry| entry.name == "nested" && entry.kind == "directory"));
        #[cfg(unix)]
        assert!(entries
            .iter()
            .any(|entry| entry.name == "link" && entry.kind == "symlink"));
        assert!(matches!(
            local_folder_kind(&dir.join("file")).unwrap(),
            FolderDestination::Other
        ));
    }

    #[tokio::test]
    async fn local_install_never_overwrites_without_approval() {
        let dir = TempDir::new("sftp-install");
        let destination = dir.join("destination");
        let temp = dir.join("partial");
        tokio::fs::write(&destination, b"existing").await.unwrap();
        tokio::fs::write(&temp, b"new").await.unwrap();

        let (_sender, mut cancel) = watch::channel(false);
        assert!(install_local(&temp, &destination, false, &mut cancel)
            .await
            .is_err());
        assert_eq!(tokio::fs::read(&destination).await.unwrap(), b"existing");
        assert_eq!(tokio::fs::read(&temp).await.unwrap(), b"new");
        install_local(&temp, &destination, true, &mut cancel)
            .await
            .unwrap();
        assert_eq!(tokio::fs::read(&destination).await.unwrap(), b"new");
        assert!(!temp.exists());
    }

    #[tokio::test]
    async fn streaming_honours_cancellation_and_reports_progress() {
        let (sender, mut cancel) = watch::channel(false);
        let mut source = &b"hello"[..];
        let mut target = Vec::new();
        let mut seen = Vec::new();
        copy_stream(&mut source, &mut target, &mut cancel, |bytes| {
            seen.push(bytes)
        })
        .await
        .unwrap();
        assert_eq!(target, b"hello");
        assert_eq!(seen, [5]);

        sender.send(true).unwrap();
        let mut source = &b"other"[..];
        let mut target = Vec::new();
        assert_eq!(
            copy_stream(&mut source, &mut target, &mut cancel, |_| {}).await,
            Err("Transfer cancelled".to_string())
        );
        assert!(target.is_empty());
    }

    #[tokio::test]
    async fn streaming_cancels_while_a_write_is_pending() {
        let (sender, mut cancel) = watch::channel(false);
        let (mut target, mut reader) = tokio::io::duplex(1);
        let copy = tokio::spawn(async move {
            let mut source = &b"hello"[..];
            copy_stream(&mut source, &mut target, &mut cancel, |_| {}).await
        });
        let mut first = [0];
        reader.read_exact(&mut first).await.unwrap();
        assert_eq!(first, [b'h']);
        sender.send(true).unwrap();
        let result = tokio::time::timeout(std::time::Duration::from_secs(5), copy)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(result, Err("Transfer cancelled".to_string()));
    }
}

//! Export: write the app data dir to a backup zip.

use std::path::Path;

use crate::paths::app_data_dir;

use super::BACKUP_ENTRIES;

/// Export app data to a zip file at `dest`. Excludes the `logs/` directory
/// (ephemeral, potentially large, contains hostnames/usernames).
pub fn export_data(dest: &Path) -> Result<(), String> {
    let data_dir = app_data_dir()?;
    let file =
        std::fs::File::create(dest).map_err(|e| format!("Failed to create export file: {}", e))?;
    let mut zip = zip::ZipWriter::new(file);
    let options: zip::write::SimpleFileOptions =
        zip::write::FileOptions::default().compression_method(zip::CompressionMethod::Deflated);

    for &name in BACKUP_ENTRIES {
        let path = data_dir.join(name);
        if !path.exists() {
            continue;
        }
        add_to_zip(&mut zip, &path, name, options)?;
    }

    zip.finish()
        .map_err(|e| format!("Failed to finalize zip: {}", e))?;
    log::info!("Exported app data to {}", dest.display());
    Ok(())
}

/// Recursively add a file or directory to a zip archive.
fn add_to_zip(
    zip: &mut zip::ZipWriter<std::fs::File>,
    path: &Path,
    archive_name: &str,
    options: zip::write::SimpleFileOptions,
) -> Result<(), String> {
    if path.is_dir() {
        // Add the directory entry itself
        zip.add_directory(archive_name, options)
            .map_err(|e| format!("Failed to add dir {} to zip: {}", archive_name, e))?;
        // Recurse into children
        let entries = std::fs::read_dir(path)
            .map_err(|e| format!("Failed to read dir {}: {}", path.display(), e))?;
        for entry in entries {
            let entry = entry.map_err(|e| format!("Failed to read dir entry: {}", e))?;
            let child_path = entry.path();
            let child_name = format!("{}/{}", archive_name, entry.file_name().to_string_lossy());
            add_to_zip(zip, &child_path, &child_name, options)?;
        }
    } else if path.is_file() {
        zip.start_file(archive_name, options)
            .map_err(|e| format!("Failed to start zip entry {}: {}", archive_name, e))?;
        let mut file = std::fs::File::open(path)
            .map_err(|e| format!("Failed to open {}: {}", path.display(), e))?;
        std::io::copy(&mut file, zip)
            .map_err(|e| format!("Failed to write {} to zip: {}", archive_name, e))?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    use crate::fixtures::TempDir;

    #[test]
    fn test_add_to_zip_writes_file_and_directory_entries() {
        let dir = TempDir::new("archive-export");
        let src = dir.join("knowledge-base");
        std::fs::create_dir_all(src.join("linux-bash")).unwrap();
        std::fs::write(src.join("linux-bash").join("net.yaml"), "commands: []\n").unwrap();

        let zip_path = dir.join("out.zip");
        let file = std::fs::File::create(&zip_path).unwrap();
        let mut zip = zip::ZipWriter::new(file);
        let options: zip::write::SimpleFileOptions =
            zip::write::FileOptions::default().compression_method(zip::CompressionMethod::Deflated);
        add_to_zip(&mut zip, &src, "knowledge-base", options).unwrap();
        zip.finish().unwrap();

        let file = std::fs::File::open(&zip_path).unwrap();
        let mut archive = zip::ZipArchive::new(file).unwrap();
        let mut names: Vec<String> = (0..archive.len())
            .map(|i| archive.by_index(i).unwrap().name().unwrap().to_string())
            .collect();
        names.sort();
        assert_eq!(
            names,
            vec![
                "knowledge-base/".to_string(),
                "knowledge-base/linux-bash/".to_string(),
                "knowledge-base/linux-bash/net.yaml".to_string(),
            ]
        );
    }
}

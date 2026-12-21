//! Token validation (docs/plans/plan-kb-token-engine.md § 1.1).
//!
//! Validator returns a list of human-readable issues per command; the loader
//! logs warnings and surfaces them to the UI via the `validate_kb` Tauri
//! command (Phase 5).

use serde::Serialize;
use std::collections::HashMap;

use super::schema::{Command, CommandOrder, CommandToken, VarSource, VarType};

/// A validation issue for a single command.
#[derive(Debug, Clone, Serialize)]
pub(crate) struct KbValidationIssue {
    pub command: String,
    pub severity: String, // "error" | "warning"
    pub message: String,
}

/// Validate a single command's `tokens` list.
/// Errors are correctness problems that would break matching; warnings are
/// suspicious-but-harmless configurations.
pub(crate) fn validate_command(cmd: &Command) -> Vec<KbValidationIssue> {
    let mut issues = Vec::new();
    let name = &cmd.name;

    // Duplicate (name, mode) within a platform is caught at the platform
    // level (validate_platform), not here — we only inspect one command.

    if cmd.tokens.is_empty() {
        // Legacy command — no tokens to validate.
        return issues;
    }

    for (i, tok) in cmd.tokens.iter().enumerate() {
        match tok {
            CommandToken::Lit { lit, .. } => {
                if lit.trim().is_empty() {
                    issues.push(KbValidationIssue {
                        command: name.clone(),
                        severity: "error".into(),
                        message: format!("tokens[{}]: lit is empty", i),
                    });
                }
            }
            CommandToken::Choice { choice, .. } => {
                if choice.is_empty() {
                    issues.push(KbValidationIssue {
                        command: name.clone(),
                        severity: "error".into(),
                        message: format!("tokens[{}]: choice list is empty", i),
                    });
                }
                for c in choice {
                    if c.trim().is_empty() {
                        issues.push(KbValidationIssue {
                            command: name.clone(),
                            severity: "error".into(),
                            message: format!("tokens[{}]: choice element is empty", i),
                        });
                    }
                }
            }
            CommandToken::Var(v) => {
                if v.var.trim().is_empty() {
                    issues.push(KbValidationIssue {
                        command: name.clone(),
                        severity: "error".into(),
                        message: format!("tokens[{}]: var name is empty", i),
                    });
                }
                if matches!(v.r#type, VarType::Numeric) {
                    if let (Some(min), Some(max)) = (v.min, v.max) {
                        if min > max {
                            issues.push(KbValidationIssue {
                                command: name.clone(),
                                severity: "error".into(),
                                message: format!(
                                    "tokens[{}]: numeric var '{}' has min ({}) > max ({})",
                                    i, v.var, min, max
                                ),
                            });
                        }
                    }
                }
                if matches!(v.source, VarSource::Kb) && v.values.is_empty() {
                    issues.push(KbValidationIssue {
                        command: name.clone(),
                        severity: "error".into(),
                        message: format!(
                            "tokens[{}]: var '{}' source: kb requires non-empty values",
                            i, v.var
                        ),
                    });
                }
                if matches!(v.source, VarSource::Device) && !v.values.is_empty() {
                    issues.push(KbValidationIssue {
                        command: name.clone(),
                        severity: "warning".into(),
                        message: format!("tokens[{}]: var '{}' source: device should not carry values (static fallback is harmless)", i, v.var),
                    });
                }
            }
            CommandToken::Pipe(p) => {
                if !p.pipe {
                    issues.push(KbValidationIssue {
                        command: name.clone(),
                        severity: "error".into(),
                        message: format!("tokens[{}]: pipe token must set pipe: true", i),
                    });
                }
                for (j, f) in p.filters.iter().enumerate() {
                    if f.lit.trim().is_empty() {
                        issues.push(KbValidationIssue {
                            command: name.clone(),
                            severity: "error".into(),
                            message: format!("tokens[{}].filters[{}]: filter lit is empty", i, j),
                        });
                    }
                }
            }
        }
    }

    // Order-rule sanity: flags-anywhere / free need at least one optional token
    // to be meaningful.
    if matches!(cmd.order, CommandOrder::FlagsAnywhere | CommandOrder::Free) {
        let has_optional = cmd.tokens.iter().any(|t| match t {
            CommandToken::Lit { optional, .. } => *optional,
            CommandToken::Choice { optional, .. } => *optional,
            CommandToken::Var(v) => v.optional,
            CommandToken::Pipe(p) => p.optional,
        });
        if !has_optional {
            issues.push(KbValidationIssue {
                command: name.clone(),
                severity: "warning".into(),
                message: format!(
                    "order: {:?} but no optional tokens — order rule is meaningless",
                    cmd.order
                ),
            });
        }
    }

    // negatable on show commands is suspicious but not wrong.
    if cmd.negatable && cmd.name.starts_with("show ") {
        issues.push(KbValidationIssue {
            command: name.clone(),
            severity: "warning".into(),
            message: "negatable: true on a show command is unusual (some platforms allow `no show ...` quirks)".into(),
        });
    }

    issues
}

/// Validate all commands in a platform, including duplicate (name, mode) detection.
pub(super) fn validate_platform(commands: &[Command]) -> Vec<KbValidationIssue> {
    let mut issues = Vec::new();
    let mut seen: HashMap<(String, String), usize> = HashMap::new();
    for (idx, cmd) in commands.iter().enumerate() {
        let key = (cmd.name.to_lowercase(), cmd.mode.to_lowercase());
        if let Some(&prev_idx) = seen.get(&key) {
            issues.push(KbValidationIssue {
                command: cmd.name.clone(),
                severity: "warning".into(),
                message: format!(
                    "duplicate (name, mode) pair with command at index {}",
                    prev_idx
                ),
            });
        } else {
            seen.insert(key, idx);
        }
        issues.extend(validate_command(cmd));
    }
    issues
}

#[cfg(test)]
mod tests {
    use super::*;

    use crate::fixtures::{get_kb_path, mk_cmd};
    use crate::kb::schema::{PipeFilter, PipeToken, VarToken};
    use crate::kb::store::KbStore;
    use CommandToken::*;

    fn has_error(issues: &[KbValidationIssue], needle: &str) -> bool {
        issues
            .iter()
            .any(|i| i.severity == "error" && i.message.contains(needle))
    }

    fn has_warning(issues: &[KbValidationIssue], needle: &str) -> bool {
        issues
            .iter()
            .any(|i| i.severity == "warning" && i.message.contains(needle))
    }

    #[test]
    fn test_validator_pass_lit() {
        let cmd = mk_cmd(
            "show version",
            vec![Lit {
                lit: "show version".into(),
                optional: false,
            }],
        );
        let issues = validate_command(&cmd);
        assert!(issues.is_empty(), "expected no issues, got {:?}", issues);
    }

    #[test]
    fn test_validator_pass_choice() {
        let cmd = mk_cmd(
            "show interfaces",
            vec![
                Lit {
                    lit: "show interfaces".into(),
                    optional: false,
                },
                Choice {
                    choice: vec!["status".into(), "trunk".into()],
                    optional: true,
                    repeatable: false,
                    descriptions: Default::default(),
                },
            ],
        );
        let issues = validate_command(&cmd);
        assert!(issues.is_empty(), "expected no issues, got {:?}", issues);
    }

    #[test]
    fn test_validator_pass_var_numeric() {
        let cmd = mk_cmd(
            "vlan",
            vec![
                Lit {
                    lit: "vlan".into(),
                    optional: false,
                },
                Var(VarToken {
                    var: "vlan-id".into(),
                    description: None,
                    r#type: VarType::Numeric,
                    source: VarSource::None,
                    optional: false,
                    values: vec![],
                    min: Some(1),
                    max: Some(4094),
                }),
            ],
        );
        let issues = validate_command(&cmd);
        assert!(issues.is_empty(), "expected no issues, got {:?}", issues);
    }

    #[test]
    fn test_validator_pass_var_kb_source() {
        let cmd = mk_cmd(
            "interface",
            vec![
                Lit {
                    lit: "interface".into(),
                    optional: false,
                },
                Var(VarToken {
                    var: "iface".into(),
                    description: None,
                    r#type: VarType::Enumerable,
                    source: VarSource::Kb,
                    optional: false,
                    values: vec!["GigabitEthernet".into()],
                    min: None,
                    max: None,
                }),
            ],
        );
        let issues = validate_command(&cmd);
        assert!(issues.is_empty(), "expected no issues, got {:?}", issues);
    }

    #[test]
    fn test_validator_pass_pipe() {
        let cmd = mk_cmd(
            "show run",
            vec![
                Lit {
                    lit: "show running-config".into(),
                    optional: false,
                },
                Pipe(PipeToken {
                    pipe: true,
                    filters: vec![PipeFilter {
                        lit: "section".into(),
                        var: Some("regex".into()),
                        r#type: Some(VarType::Free),
                    }],
                    optional: true,
                    repeatable: true,
                }),
            ],
        );
        let issues = validate_command(&cmd);
        assert!(issues.is_empty(), "expected no issues, got {:?}", issues);
    }

    #[test]
    fn test_validator_fail_empty_lit() {
        let cmd = mk_cmd(
            "bad",
            vec![Lit {
                lit: "   ".into(),
                optional: false,
            }],
        );
        let issues = validate_command(&cmd);
        assert!(has_error(&issues, "lit is empty"));
    }

    #[test]
    fn test_validator_fail_empty_choice() {
        let cmd = mk_cmd(
            "bad",
            vec![Choice {
                choice: vec![],
                optional: false,
                repeatable: false,
                descriptions: Default::default(),
            }],
        );
        let issues = validate_command(&cmd);
        assert!(has_error(&issues, "choice list is empty"));
    }

    #[test]
    fn test_validator_fail_empty_choice_element() {
        let cmd = mk_cmd(
            "bad",
            vec![Choice {
                choice: vec!["".into()],
                optional: false,
                repeatable: false,
                descriptions: Default::default(),
            }],
        );
        let issues = validate_command(&cmd);
        assert!(has_error(&issues, "choice element is empty"));
    }

    #[test]
    fn test_validator_fail_empty_var_name() {
        let cmd = mk_cmd(
            "bad",
            vec![Var(VarToken {
                var: "  ".into(),
                description: None,
                r#type: VarType::Free,
                source: VarSource::None,
                optional: false,
                values: vec![],
                min: None,
                max: None,
            })],
        );
        let issues = validate_command(&cmd);
        assert!(has_error(&issues, "var name is empty"));
    }

    #[test]
    fn test_validator_fail_min_gt_max() {
        let cmd = mk_cmd(
            "bad",
            vec![Var(VarToken {
                var: "n".into(),
                description: None,
                r#type: VarType::Numeric,
                source: VarSource::None,
                optional: false,
                values: vec![],
                min: Some(10),
                max: Some(5),
            })],
        );
        let issues = validate_command(&cmd);
        assert!(has_error(&issues, "min (10) > max (5)"));
    }

    #[test]
    fn test_validator_fail_kb_source_no_values() {
        let cmd = mk_cmd(
            "bad",
            vec![Var(VarToken {
                var: "iface".into(),
                description: None,
                r#type: VarType::Enumerable,
                source: VarSource::Kb,
                optional: false,
                values: vec![],
                min: None,
                max: None,
            })],
        );
        let issues = validate_command(&cmd);
        assert!(has_error(&issues, "source: kb requires non-empty values"));
    }

    #[test]
    fn test_validator_warn_device_source_with_values() {
        let cmd = mk_cmd(
            "bad",
            vec![Var(VarToken {
                var: "iface".into(),
                description: None,
                r#type: VarType::Enumerable,
                source: VarSource::Device,
                optional: false,
                values: vec!["Gi0/1".into()],
                min: None,
                max: None,
            })],
        );
        let issues = validate_command(&cmd);
        assert!(has_warning(
            &issues,
            "source: device should not carry values"
        ));
    }

    #[test]
    fn test_validator_fail_pipe_not_true() {
        let cmd = mk_cmd(
            "bad",
            vec![Pipe(PipeToken {
                pipe: false,
                filters: vec![],
                optional: true,
                repeatable: false,
            })],
        );
        let issues = validate_command(&cmd);
        assert!(has_error(&issues, "pipe token must set pipe: true"));
    }

    #[test]
    fn test_validator_warn_order_no_optional() {
        let mut cmd = mk_cmd(
            "ping",
            vec![
                Lit {
                    lit: "ping".into(),
                    optional: false,
                },
                Var(VarToken {
                    var: "host".into(),
                    description: None,
                    r#type: VarType::Free,
                    source: VarSource::None,
                    optional: false,
                    values: vec![],
                    min: None,
                    max: None,
                }),
            ],
        );
        cmd.order = CommandOrder::FlagsAnywhere;
        let issues = validate_command(&cmd);
        assert!(has_warning(&issues, "order rule is meaningless"));
    }

    #[test]
    fn test_validator_warn_negatable_show() {
        let mut cmd = mk_cmd(
            "show interfaces",
            vec![Lit {
                lit: "show interfaces".into(),
                optional: false,
            }],
        );
        cmd.negatable = true;
        let issues = validate_command(&cmd);
        assert!(has_warning(&issues, "negatable: true on a show command"));
    }

    #[test]
    fn test_validator_legacy_command_no_issues() {
        let mut cmd = mk_cmd("legacy", vec![]);
        cmd.tokens = vec![];
        let issues = validate_command(&cmd);
        assert!(issues.is_empty());
    }

    #[test]
    fn test_validator_platform_duplicate_name_mode() {
        let a = mk_cmd(
            "network",
            vec![Lit {
                lit: "network".into(),
                optional: false,
            }],
        );
        let mut b = mk_cmd(
            "network",
            vec![Lit {
                lit: "network".into(),
                optional: false,
            }],
        );
        b.mode = "routing-config".to_string();
        let c = mk_cmd(
            "network",
            vec![Lit {
                lit: "network".into(),
                optional: false,
            }],
        );
        let issues = validate_platform(&[a, b, c]);
        // a and c share (network, privileged-exec) → duplicate warning
        assert!(has_warning(&issues, "duplicate (name, mode)"));
        // b differs in mode → no duplicate with a/c
        let dup_count = issues
            .iter()
            .filter(|i| i.message.contains("duplicate"))
            .count();
        assert_eq!(dup_count, 1);
    }

    #[test]
    fn test_validator_real_iosxe_networking_clean() {
        // The backfilled networking.yaml should have no validator errors.
        let kb_path = get_kb_path();
        let store = KbStore::load("cisco-iosxe", &kb_path).unwrap();
        let networking: Vec<Command> = store
            .commands
            .iter()
            .filter(|c| c.category == "networking")
            .cloned()
            .collect();
        let issues = validate_platform(&networking);
        let errors: Vec<_> = issues.iter().filter(|i| i.severity == "error").collect();
        assert!(
            errors.is_empty(),
            "networking.yaml validation errors: {:?}",
            errors
        );
    }

    #[test]
    fn test_validator_real_iosxe_routing_clean() {
        let kb_path = get_kb_path();
        let store = KbStore::load("cisco-iosxe", &kb_path).unwrap();
        let routing: Vec<Command> = store
            .commands
            .iter()
            .filter(|c| c.category == "routing")
            .cloned()
            .collect();
        let issues = validate_platform(&routing);
        let errors: Vec<_> = issues.iter().filter(|i| i.severity == "error").collect();
        assert!(
            errors.is_empty(),
            "routing.yaml validation errors: {:?}",
            errors
        );
    }
}

/// CI-only rules for the bundled catalog (issue #320): command names must be
/// unique per platform (case-insensitive, across modes and files) and every
/// `mode` must be declared by the platform index. Load-time validation stays in
/// `validate_platform`; this reads the YAML directly because `KbStore::load`
/// flattens and sorts commands, losing the file each came from.
#[cfg(test)]
mod bundled_catalog {
    use std::collections::{BTreeMap, BTreeSet};
    use std::path::{Path, PathBuf};

    use serde::Deserialize;

    use crate::fixtures::{get_kb_path, TempDir, INDEX_YAML};
    use crate::kb::schema::{Command, PlatformIndex};

    /// Every bundled platform dir carrying an `index.yaml` — the same criterion
    /// packaging and `PlatformRegistry::scan_root` use, so a newly added platform
    /// is checked without editing a list here.
    fn bundled_platforms(kb_path: &Path) -> Vec<String> {
        let entries = std::fs::read_dir(kb_path)
            .unwrap_or_else(|e| panic!("read {}: {}", kb_path.display(), e));
        let mut platforms = Vec::new();
        for entry in entries {
            let entry = entry.unwrap_or_else(|e| panic!("read {}: {}", kb_path.display(), e));
            let path = entry.path();
            if path.is_dir() && path.join("index.yaml").exists() {
                platforms.push(entry.file_name().to_string_lossy().to_string());
            }
        }
        platforms.sort();
        assert!(
            !platforms.is_empty(),
            "no bundled platforms found under {}",
            kb_path.display()
        );
        platforms
    }

    #[derive(Deserialize)]
    struct CommandFile {
        commands: Vec<Command>,
    }

    struct Entry {
        /// `commands/<file>.yaml` — forward slashes on every OS.
        file: String,
        cmd: Command,
    }

    fn read_platform(platform_dir: &Path) -> (PlatformIndex, Vec<Entry>) {
        let index_path = platform_dir.join("index.yaml");
        let index_text = std::fs::read_to_string(&index_path)
            .unwrap_or_else(|e| panic!("read {}: {}", index_path.display(), e));
        let index: PlatformIndex = yaml_serde::from_str(&index_text)
            .unwrap_or_else(|e| panic!("parse {}: {}", index_path.display(), e));

        let commands_dir = platform_dir.join("commands");
        let mut files: Vec<PathBuf> = std::fs::read_dir(&commands_dir)
            .unwrap_or_else(|e| panic!("read {}: {}", commands_dir.display(), e))
            .map(|entry| entry.expect("read commands dir entry").path())
            .filter(|path| path.extension().and_then(|e| e.to_str()) == Some("yaml"))
            .collect();
        files.sort();

        let mut entries = Vec::new();
        for path in files {
            let file = format!(
                "commands/{}",
                path.file_name()
                    .expect("yaml file has a name")
                    .to_string_lossy()
            );
            let text = std::fs::read_to_string(&path)
                .unwrap_or_else(|e| panic!("read {}: {}", path.display(), e));
            let parsed: CommandFile = yaml_serde::from_str(&text)
                .unwrap_or_else(|e| panic!("parse {}: {}", path.display(), e));
            entries.extend(parsed.commands.into_iter().map(|cmd| Entry {
                file: file.clone(),
                cmd,
            }));
        }
        (index, entries)
    }

    /// `prompt_patterns` keys ∪ `{default_mode}` ∪ every `prefix_commands.*.unlocks`.
    fn declared_modes(index: &PlatformIndex) -> BTreeSet<String> {
        let mut modes: BTreeSet<String> = index
            .prompt_patterns
            .keys()
            .map(|mode| mode.to_lowercase())
            .collect();
        modes.insert(index.default_mode.to_lowercase());
        for prefix in index.prefix_commands.values() {
            modes.extend(prefix.unlocks.iter().map(|mode| mode.to_lowercase()));
        }
        modes
    }

    fn check_catalog(platform: &str, index: &PlatformIndex, entries: &[Entry]) -> Vec<String> {
        let declared = declared_modes(index);
        let mut failures = Vec::new();
        let mut seen: BTreeMap<String, (&str, &str)> = BTreeMap::new();

        for entry in entries {
            let name = entry.cmd.name.as_str();
            if let Some((other_name, other_file)) = seen.get(&name.to_lowercase()) {
                failures.push(format!(
                    "platform '{}': {}: command '{}' duplicates command '{}' in {} \
                     (rule: duplicate command name)",
                    platform, entry.file, name, other_name, other_file
                ));
            } else {
                seen.insert(name.to_lowercase(), (name, entry.file.as_str()));
            }

            let mode = entry.cmd.mode.as_str();
            if !declared.contains(&mode.to_lowercase()) {
                failures.push(format!(
                    "platform '{}': {}: command '{}' declares mode '{}' which platform '{}' \
                     does not declare (rule: undeclared mode)",
                    platform, entry.file, name, mode, platform
                ));
            }
        }
        failures
    }

    fn check_platform(kb_path: &Path, platform: &str) -> Vec<String> {
        let (index, entries) = read_platform(&kb_path.join(platform));
        check_catalog(platform, &index, &entries)
    }

    fn write_platform(root: &Path, index_yaml: &str, files: &[(&str, &str)]) {
        let commands = root.join("test-plat/commands");
        std::fs::create_dir_all(&commands).unwrap();
        std::fs::write(root.join("test-plat/index.yaml"), index_yaml).unwrap();
        for (file, body) in files {
            std::fs::write(commands.join(file), body).unwrap();
        }
    }

    fn commands_yaml(items: &[(&str, &str)]) -> String {
        let mut yaml = String::from("commands:\n");
        for (name, mode) in items {
            yaml.push_str(&format!(
                "  - name: {name}\n    syntax: {name}\n    description: test\n    \
                 category: test\n    mode: {mode}\n"
            ));
        }
        yaml
    }

    #[test]
    fn bundled_catalog_has_unique_names_and_declared_modes() {
        let kb_path = get_kb_path();
        let platforms = bundled_platforms(&kb_path);
        // The five MVP platforms ship today; discovery keeps a sixth covered.
        assert!(platforms.len() >= 5, "bundled platforms: {platforms:?}");
        for platform in platforms {
            let failures = check_platform(&kb_path, &platform);
            assert!(
                failures.is_empty(),
                "bundled catalog rule failures:\n{}",
                failures.join("\n")
            );
        }
    }

    #[test]
    fn duplicate_name_ignoring_case_is_rejected() {
        let dir = TempDir::new("kb-dup-case");
        write_platform(
            dir.path(),
            INDEX_YAML,
            &[(
                "system.yaml",
                &commands_yaml(&[("show version", "default"), ("Show Version", "default")]),
            )],
        );

        let failures = check_platform(dir.path(), "test-plat");
        assert_eq!(failures.len(), 1, "failures: {failures:#?}");
        let msg = &failures[0];
        assert!(msg.contains("platform 'test-plat'"), "{msg}");
        assert!(msg.contains("commands/system.yaml"), "{msg}");
        assert!(msg.contains("'Show Version'"), "{msg}");
        assert!(msg.contains("'show version'"), "{msg}");
        assert!(msg.contains("rule: duplicate command name"), "{msg}");
    }

    #[test]
    fn duplicate_name_across_files_names_both_files() {
        let dir = TempDir::new("kb-dup-files");
        write_platform(
            dir.path(),
            INDEX_YAML,
            &[
                (
                    "system.yaml",
                    &commands_yaml(&[("show version", "default")]),
                ),
                (
                    "routing.yaml",
                    &commands_yaml(&[("show version", "default")]),
                ),
            ],
        );

        let failures = check_platform(dir.path(), "test-plat");
        assert_eq!(failures.len(), 1, "failures: {failures:#?}");
        let msg = &failures[0];
        assert!(msg.contains("platform 'test-plat'"), "{msg}");
        assert!(msg.contains("commands/routing.yaml"), "{msg}");
        assert!(msg.contains("commands/system.yaml"), "{msg}");
        assert!(msg.contains("'show version'"), "{msg}");
        assert!(msg.contains("rule: duplicate command name"), "{msg}");
    }

    #[test]
    fn duplicate_name_across_modes_is_rejected() {
        const TWO_MODE_INDEX: &str = "id: test-plat\nname: Test\ndescription: \"\"\n\
             reference_url: \"\"\nversions: []\nprompt_patterns:\n  privileged-exec: '^#'\n  \
             routing-config: '^x'\ndefault_mode: privileged-exec\n";
        let dir = TempDir::new("kb-dup-modes");
        write_platform(
            dir.path(),
            TWO_MODE_INDEX,
            &[(
                "routing.yaml",
                &commands_yaml(&[
                    ("network", "privileged-exec"),
                    ("network", "routing-config"),
                ]),
            )],
        );

        let failures = check_platform(dir.path(), "test-plat");
        assert_eq!(failures.len(), 1, "failures: {failures:#?}");
        let msg = &failures[0];
        assert!(msg.contains("platform 'test-plat'"), "{msg}");
        assert!(msg.contains("commands/routing.yaml"), "{msg}");
        assert!(msg.contains("'network'"), "{msg}");
        assert!(msg.contains("rule: duplicate command name"), "{msg}");
    }

    #[test]
    fn undeclared_mode_is_rejected() {
        let dir = TempDir::new("kb-mode-undeclared");
        write_platform(
            dir.path(),
            INDEX_YAML,
            &[(
                "tmsh-ltm.yaml",
                &commands_yaml(&[("list ltm virtual", "ltm")]),
            )],
        );

        let failures = check_platform(dir.path(), "test-plat");
        assert_eq!(failures.len(), 1, "failures: {failures:#?}");
        let msg = &failures[0];
        assert!(msg.contains("platform 'test-plat'"), "{msg}");
        assert!(msg.contains("commands/tmsh-ltm.yaml"), "{msg}");
        assert!(msg.contains("'list ltm virtual'"), "{msg}");
        assert!(msg.contains("'ltm'"), "{msg}");
        assert!(msg.contains("rule: undeclared mode"), "{msg}");
    }

    #[test]
    fn modes_match_case_insensitively_and_through_prefix_unlocks() {
        const PREFIX_INDEX: &str = "id: test-plat\nname: Test\ndescription: \"\"\n\
             reference_url: \"\"\nversions: []\nprompt_patterns: {}\ndefault_mode: shell\n\
             prefix_commands:\n  sudo:\n    unlocks: [root-mode]\n";
        let dir = TempDir::new("kb-mode-derivation");
        write_platform(
            dir.path(),
            PREFIX_INDEX,
            &[(
                "system.yaml",
                &commands_yaml(&[("pwd", "SHELL"), ("whoami", "root-mode")]),
            )],
        );

        let failures = check_platform(dir.path(), "test-plat");
        assert!(failures.is_empty(), "failures: {failures:#?}");
    }
}

/// CI-only provenance rules for the bundled catalog (ADR-035). Every bundled
/// command needs a `provenance` block with allow-listed source URLs, or a name in
/// the platform's shrink-only `legacy-unverified.txt`. The runtime ignores the
/// key, so this reads the YAML as raw values rather than through `Command`.
#[cfg(test)]
mod bundled_provenance {
    use std::collections::BTreeSet;
    use std::path::Path;

    use yaml_serde::Value;

    use crate::fixtures::{get_kb_path, TempDir};

    const METHODS: [&str; 2] = ["documentation", "device"];

    fn text<'a>(value: &'a Value, key: &str) -> Option<&'a str> {
        value
            .get(key)
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
    }

    fn host_allowed(url: &str, domains: &[String]) -> bool {
        let Some(rest) = url.strip_prefix("https://") else {
            return false;
        };
        let host = rest.split(['/', '?', '#']).next().unwrap_or("");
        let valid_chars = host
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '.');
        if host.is_empty()
            || !valid_chars
            || host.starts_with('.')
            || host.ends_with('.')
            || host.contains("..")
        {
            return false;
        }
        let host = host.to_lowercase();
        domains
            .iter()
            .any(|d| host == *d || host.ends_with(&format!(".{d}")))
    }

    fn valid_date(date: &str) -> bool {
        let bytes = date.as_bytes();
        bytes.len() == 10
            && bytes.iter().enumerate().all(|(i, b)| {
                if i == 4 || i == 7 {
                    *b == b'-'
                } else {
                    b.is_ascii_digit()
                }
            })
            && chrono::NaiveDate::parse_from_str(date, "%Y-%m-%d").is_ok()
    }

    fn valid_domain(domain: &str) -> bool {
        !domain.is_empty()
            && !domain.starts_with(['.', '-'])
            && !domain.ends_with(['.', '-'])
            && !domain.contains("..")
            && domain.contains('.')
            && domain
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '.')
    }

    fn check_provenance(prov: &Value, domains: &[String]) -> Vec<String> {
        let mut problems = Vec::new();
        match prov.get("sources").and_then(Value::as_sequence) {
            Some(sources) if !sources.is_empty() => {
                for source in sources {
                    match text(source, "url") {
                        Some(url) if host_allowed(url, domains) => {}
                        Some(url) => problems.push(format!(
                            "source url '{url}' is not https on an allowed source_domains host"
                        )),
                        None => problems.push("source is missing url".to_string()),
                    }
                    if text(source, "doc_version").is_none() {
                        problems.push("source is missing doc_version".to_string());
                    }
                }
            }
            _ => problems.push("provenance.sources needs at least one entry".to_string()),
        }
        match prov.get("verified_on") {
            Some(v) => {
                let method = text(v, "method");
                if !method.is_some_and(|m| METHODS.contains(&m)) {
                    problems.push("verified_on.method must be documentation or device".to_string());
                }
                if method == Some("device") && text(v, "device").is_none() {
                    problems
                        .push("verified_on.device is required when method is device".to_string());
                }
                if text(v, "version").is_none() {
                    problems.push("verified_on.version is missing".to_string());
                }
                if !text(v, "date").is_some_and(valid_date) {
                    problems.push("verified_on.date must be YYYY-MM-DD".to_string());
                }
            }
            None => problems.push("provenance.verified_on is missing".to_string()),
        }
        problems
    }

    fn read_yaml(path: &Path) -> Value {
        let text = std::fs::read_to_string(path)
            .unwrap_or_else(|e| panic!("read {}: {}", path.display(), e));
        yaml_serde::from_str(&text).unwrap_or_else(|e| panic!("parse {}: {}", path.display(), e))
    }

    fn check_platform(kb_path: &Path, platform: &str) -> Vec<String> {
        let dir = kb_path.join(platform);
        let index = read_yaml(&dir.join("index.yaml"));
        let mut failures = Vec::new();
        let mut domains: Vec<String> = Vec::new();
        let entries = index.get("source_domains").and_then(Value::as_sequence);
        for entry in entries.into_iter().flatten() {
            match entry.as_str().map(|d| d.trim().to_lowercase()) {
                Some(d) if valid_domain(&d) => domains.push(d),
                _ => failures.push(format!(
                    "platform '{platform}': invalid source_domains entry {entry:?}"
                )),
            }
        }
        if domains.is_empty() {
            failures.push(format!(
                "platform '{platform}': index.yaml needs a non-empty source_domains list"
            ));
        }

        let legacy: BTreeSet<String> = std::fs::read_to_string(dir.join("legacy-unverified.txt"))
            .unwrap_or_default()
            .lines()
            .map(|l| l.trim().to_lowercase())
            .filter(|l| !l.is_empty())
            .collect();

        let mut files: Vec<_> = std::fs::read_dir(dir.join("commands"))
            .unwrap_or_else(|e| panic!("read commands dir for {platform}: {e}"))
            .map(|entry| entry.expect("read commands dir entry").path())
            .filter(|p| p.extension().and_then(|e| e.to_str()) == Some("yaml"))
            .collect();
        files.sort();

        let mut seen = BTreeSet::new();
        for path in files {
            let file = path.file_name().unwrap().to_string_lossy().to_string();
            let parsed = read_yaml(&path);
            let commands = parsed
                .get("commands")
                .and_then(Value::as_sequence)
                .cloned()
                .unwrap_or_default();
            for cmd in commands {
                let Some(name) = text(&cmd, "name") else {
                    continue;
                };
                let key = name.to_lowercase();
                seen.insert(key.clone());
                let is_legacy = legacy.contains(&key);
                match (cmd.get("provenance"), is_legacy) {
                    (None, false) => failures.push(format!(
                        "platform '{platform}': commands/{file}: '{name}' has no provenance and is \
                         not in legacy-unverified.txt (rule: missing provenance)"
                    )),
                    (None, true) => {}
                    (Some(prov), is_legacy) => {
                        if is_legacy {
                            failures.push(format!(
                                "platform '{platform}': commands/{file}: '{name}' has provenance \
                                 but is still in legacy-unverified.txt (rule: legacy ratchet)"
                            ));
                        }
                        for problem in check_provenance(prov, &domains) {
                            failures.push(format!(
                                "platform '{platform}': commands/{file}: '{name}': {problem} \
                                 (rule: invalid provenance)"
                            ));
                        }
                    }
                }
            }
        }
        for name in legacy.difference(&seen) {
            failures.push(format!(
                "platform '{platform}': legacy-unverified.txt lists '{name}' which is not a \
                 bundled command (rule: stale legacy entry)"
            ));
        }
        failures
    }

    fn write_platform(root: &Path, domains: &str, commands: &str, legacy: Option<&str>) {
        let dir = root.join("test-plat");
        std::fs::create_dir_all(dir.join("commands")).unwrap();
        std::fs::write(
            dir.join("index.yaml"),
            format!(
                "id: test-plat\nname: Test\ndescription: \"\"\nreference_url: \"\"\n\
                 source_domains: {domains}\nversions: []\nprompt_patterns: {{}}\n\
                 default_mode: default\n"
            ),
        )
        .unwrap();
        std::fs::write(dir.join("commands/a.yaml"), commands).unwrap();
        if let Some(legacy) = legacy {
            std::fs::write(dir.join("legacy-unverified.txt"), legacy).unwrap();
        }
    }

    fn command_with(prov: &str) -> String {
        format!(
            "commands:\n  - name: show x\n    syntax: show x\n    description: d\n    \
             category: c\n    mode: default\n{prov}"
        )
    }

    const GOOD_PROV: &str = "    provenance:\n      sources:\n        - url: \
        \"https://www.example.com/doc.html\"\n          doc_version: \"v1\"\n      verified_on:\n        \
        method: documentation\n        version: \"1.0\"\n        date: 2026-12-20\n";

    #[test]
    fn bundled_catalog_provenance_is_complete_and_allow_listed() {
        let kb_path = get_kb_path();
        let mut platforms = 0;
        for entry in std::fs::read_dir(&kb_path).unwrap() {
            let path = entry.unwrap().path();
            if path.join("index.yaml").exists() {
                platforms += 1;
                let name = path.file_name().unwrap().to_string_lossy().to_string();
                let failures = check_platform(&kb_path, &name);
                assert!(
                    failures.is_empty(),
                    "bundled provenance failures:\n{}",
                    failures.join("\n")
                );
            }
        }
        assert!(platforms >= 5, "bundled platforms found: {platforms}");
    }

    #[test]
    fn valid_provenance_passes() {
        let dir = TempDir::new("kb-prov-ok");
        write_platform(dir.path(), "[example.com]", &command_with(GOOD_PROV), None);
        assert_eq!(
            check_platform(dir.path(), "test-plat"),
            Vec::<String>::new()
        );
    }

    #[test]
    fn command_without_provenance_or_legacy_entry_is_rejected() {
        let dir = TempDir::new("kb-prov-missing");
        write_platform(dir.path(), "[example.com]", &command_with(""), None);
        let failures = check_platform(dir.path(), "test-plat");
        assert_eq!(failures.len(), 1, "{failures:#?}");
        assert!(
            failures[0].contains("rule: missing provenance"),
            "{failures:#?}"
        );
    }

    #[test]
    fn legacy_entry_without_provenance_passes() {
        let dir = TempDir::new("kb-prov-legacy");
        write_platform(
            dir.path(),
            "[example.com]",
            &command_with(""),
            Some("Show X\n"),
        );
        assert_eq!(
            check_platform(dir.path(), "test-plat"),
            Vec::<String>::new()
        );
    }

    #[test]
    fn legacy_ratchet_rejects_sourced_and_stale_entries() {
        let dir = TempDir::new("kb-prov-ratchet");
        write_platform(
            dir.path(),
            "[example.com]",
            &command_with(GOOD_PROV),
            Some("show x\nshow gone\n"),
        );
        let failures = check_platform(dir.path(), "test-plat");
        assert_eq!(failures.len(), 2, "{failures:#?}");
        assert!(failures.iter().any(|f| f.contains("rule: legacy ratchet")));
        assert!(failures
            .iter()
            .any(|f| f.contains("rule: stale legacy entry")));
    }

    #[test]
    fn disallowed_or_non_https_source_is_rejected() {
        for bad in [
            "https://evil.test/doc",
            "http://www.example.com/doc",
            "https://example.com.evil.test/doc",
            "https://example.com@evil.test/doc",
            "https://evil.test\\\\.example.com/doc",
        ] {
            let prov = GOOD_PROV.replace("https://www.example.com/doc.html", bad);
            let dir = TempDir::new("kb-prov-domain");
            write_platform(dir.path(), "[example.com]", &command_with(&prov), None);
            let failures = check_platform(dir.path(), "test-plat");
            assert_eq!(failures.len(), 1, "{bad}: {failures:#?}");
            assert!(failures[0].contains("rule: invalid provenance"), "{bad}");
        }
    }

    #[test]
    fn device_method_needs_device_and_dates_must_be_valid() {
        let prov = GOOD_PROV
            .replace("method: documentation", "method: device")
            .replace("2026-12-20", "2026-13-40");
        let dir = TempDir::new("kb-prov-verified");
        write_platform(dir.path(), "[example.com]", &command_with(&prov), None);
        let failures = check_platform(dir.path(), "test-plat");
        assert_eq!(failures.len(), 2, "{failures:#?}");
        assert!(failures.iter().any(|f| f.contains("verified_on.device")));
        assert!(failures.iter().any(|f| f.contains("YYYY-MM-DD")));
    }

    #[test]
    fn impossible_calendar_dates_are_rejected() {
        for bad in ["2026-02-31", "2025-02-29", "2026- 2-03"] {
            let prov = GOOD_PROV.replace("2026-12-20", bad);
            let dir = TempDir::new("kb-prov-date");
            write_platform(dir.path(), "[example.com]", &command_with(&prov), None);
            let failures = check_platform(dir.path(), "test-plat");
            assert!(failures.iter().any(|f| f.contains("YYYY-MM-DD")), "{bad}");
        }
        let prov = GOOD_PROV.replace("2026-12-20", "2028-02-29");
        let dir = TempDir::new("kb-prov-leap");
        write_platform(dir.path(), "[example.com]", &command_with(&prov), None);
        assert!(check_platform(dir.path(), "test-plat").is_empty());
    }

    #[test]
    fn malformed_source_domains_entries_are_rejected() {
        for domains in ["[\"\"]", "[example.com, 42]", "[\"example.com.\"]"] {
            let dir = TempDir::new("kb-prov-baddomain");
            write_platform(dir.path(), domains, &command_with(GOOD_PROV), None);
            let failures = check_platform(dir.path(), "test-plat");
            assert!(
                failures
                    .iter()
                    .any(|f| f.contains("invalid source_domains")),
                "{domains}: {failures:#?}"
            );
        }
    }

    #[test]
    fn platform_without_source_domains_is_rejected() {
        let dir = TempDir::new("kb-prov-nodomains");
        write_platform(dir.path(), "[]", &command_with(GOOD_PROV), None);
        let failures = check_platform(dir.path(), "test-plat");
        assert!(
            failures.iter().any(|f| f.contains("source_domains")),
            "{failures:#?}"
        );
    }
}

/**
 * Legacy SSH algorithm opt-in (issue #255, ADR 026).
 *
 * One fieldset shared by the host form and the NetBox Configure dialog: a
 * master switch over the four stored flags. Checking the master checks all
 * four; unchecking a sub-toggle narrows the set; all four false is "off".
 * Nothing here stores a fifth master boolean — the master mirrors the flags.
 */

import type { LegacySshAlgorithms } from "./tauri-api";

export const LEGACY_SSH_KEYS = ["kex", "group1", "mac", "cipher"] as const;

export type LegacySshKey = (typeof LEGACY_SSH_KEYS)[number];

const DETAILS: Record<LegacySshKey, { label: string; detail: string }> = {
  kex: {
    label: "SHA-1 key exchange",
    detail: "diffie-hellman-group-exchange-sha1, diffie-hellman-group14-sha1",
  },
  group1: {
    label: "Group 1 key exchange",
    detail: "diffie-hellman-group1-sha1 (1024-bit, weaker)",
  },
  mac: {
    label: "SHA-1 MACs",
    detail: "hmac-sha1, hmac-sha1-etm@openssh.com",
  },
  cipher: {
    label: "CBC ciphers",
    detail: "3des-cbc, aes128-cbc, aes192-cbc, aes256-cbc",
  },
};

export function legacySshOrDefault(
  value: Partial<LegacySshAlgorithms> | null | undefined,
): LegacySshAlgorithms {
  return {
    kex: value?.kex ?? false,
    group1: value?.group1 ?? false,
    mac: value?.mac ?? false,
    cipher: value?.cipher ?? false,
  };
}

export function legacySshEnabled(value: Partial<LegacySshAlgorithms> | null | undefined): boolean {
  const flags = legacySshOrDefault(value);
  return flags.kex || flags.group1 || flags.mac || flags.cipher;
}

export function renderLegacySshFieldset(opts: {
  idPrefix: string;
  value: Partial<LegacySshAlgorithms> | null | undefined;
}): string {
  const { idPrefix } = opts;
  const flags = legacySshOrDefault(opts.value);
  const enabled = legacySshEnabled(flags);
  const subs = LEGACY_SSH_KEYS.map((key) => {
    const { label, detail } = DETAILS[key];
    return `
      <label class="legacy-ssh-row legacy-ssh-sub">
        <input type="checkbox" class="settings-switch" id="${idPrefix}-legacy-${key}"
               ${flags[key] ? "checked" : ""} ${enabled ? "" : "disabled"} />
        <span class="legacy-ssh-label">${label}<span class="legacy-ssh-detail">${detail}</span></span>
      </label>`;
  }).join("");

  return `
    <fieldset class="legacy-ssh-group">
      <legend class="legacy-ssh-legend">Legacy SSH compatibility</legend>
      <label class="legacy-ssh-row legacy-ssh-master">
        <input type="checkbox" class="settings-switch" id="${idPrefix}-legacy-enabled" ${enabled ? "checked" : ""} />
        <span class="legacy-ssh-label">Allow legacy SSH algorithms</span>
      </label>
      <p class="form-hint legacy-ssh-hint">Off by default. This weakens the connection; use it only for devices that cannot be upgraded. Modern algorithms are always tried first.</p>
      <div class="legacy-ssh-subs${enabled ? "" : " is-disabled"}">${subs}</div>
    </fieldset>`;
}

/** Bind the master to the four sub-toggles in place (no re-render). */
export function wireLegacySshFieldset(panel: ParentNode, idPrefix: string): void {
  const master = panel.querySelector<HTMLInputElement>(`#${idPrefix}-legacy-enabled`);
  const subs = LEGACY_SSH_KEYS.map((key) =>
    panel.querySelector<HTMLInputElement>(`#${idPrefix}-legacy-${key}`),
  );
  if (!master || subs.some((sub) => !sub)) return;

  const subsWrap = master.closest(".legacy-ssh-group")?.querySelector(".legacy-ssh-subs") ?? null;

  const sync = () => {
    const enabled = subs.some((sub) => sub!.checked);
    master.checked = enabled;
    for (const sub of subs) sub!.disabled = !enabled;
    subsWrap?.classList.toggle("is-disabled", !enabled);
  };

  master.addEventListener("change", () => {
    for (const sub of subs) sub!.checked = master.checked;
    sync();
  });
  for (const sub of subs) sub!.addEventListener("change", sync);
  sync();
}

export function readLegacySshFieldset(panel: ParentNode, idPrefix: string): LegacySshAlgorithms {
  const checked = (key: LegacySshKey): boolean =>
    panel.querySelector<HTMLInputElement>(`#${idPrefix}-legacy-${key}`)?.checked ?? false;
  return {
    kex: checked("kex"),
    group1: checked("group1"),
    mac: checked("mac"),
    cipher: checked("cipher"),
  };
}

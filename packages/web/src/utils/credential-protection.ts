export interface CredentialProtectionState {
  protection: 'os-keychain' | 'key-file' | 'portable';
  keychainAvailable: boolean;
  locked: boolean;
}

/** What Settings says about the saved tokens. `strong` only when the system keychain guards the key. */
export function protectionText(state: CredentialProtectionState): { label: string; detail: string; strong: boolean } {
  if (state.locked) {
    return {
      label: 'locked',
      strong: false,
      detail:
        'Your tokens are protected by the system keychain, which is not available in this session. Nothing is lost: open the desktop app in your normal desktop session.',
    };
  }
  if (state.protection === 'os-keychain') {
    return {
      label: 'system keychain',
      strong: true,
      detail: 'Encrypted, with the key protected by the system keychain. The data folder alone does not open them on another computer.',
    };
  }
  return {
    label: state.protection === 'portable' ? 'portable: key in folder' : 'no keychain: key in folder',
    strong: false,
    detail:
      'Encrypted, but the key is in the same data folder. Anyone who can read or copy that folder can open the tokens, so keep it private.',
  };
}

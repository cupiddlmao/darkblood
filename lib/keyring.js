// safeStorage reports encryption as available even when Linux has no keyring
// and falls back to basic_text, whose key is built into the binary. Plaintext
// (no encryption at all) is worse still. Both must be surfaced as unprotected
// so Settings does not claim keyring protection that isn't there.
const keyringState = (encrypted, backend) => {
  const b = String(backend || 'unknown');
  return {
    encrypted: encrypted === null ? null : !!encrypted,
    backend: b,
    weak: !encrypted || b === 'basic_text' || b === 'unknown'
  };
};

module.exports = { keyringState };

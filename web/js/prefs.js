// Preferences of this browser ("bvc." in localStorage). They never leave the device.

/** A saved preference, or `fallback` when it was never set. */
export function pref(key, fallback) {
  try {
    const v = localStorage.getItem(`bvc.${key}`);
    return v === null ? fallback : JSON.parse(v);
  } catch {
    return fallback;
  }
}

/** Returns false when it could not be kept: private mode, or no space left. */
export function setPref(key, value) {
  try {
    if (value === undefined) localStorage.removeItem(`bvc.${key}`);
    else localStorage.setItem(`bvc.${key}`, JSON.stringify(value));
    return true;
  } catch {
    return false;
  }
}

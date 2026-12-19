// Check raw input before path normalization and before formatting diagnostics.
// A password in any URL, and any HTTP(S) or FTP(S) userinfo (a token can be the
// user name), can carry a secret. An SSH user name cannot.
export function hasUserinfo(value: string): boolean {
  let idx = value.indexOf("://");
  while (idx >= 0) {
    const start = idx + 3;
    let end = value.length;
    let colon = -1;
    let at = -1;
    for (let i = start; i < end; i++) {
      const ch = value[i];
      if (ch === "/" || ch === "?" || ch === "#") {
        end = i;
        break;
      }
      if (ch === ":" && colon < 0) colon = i;
      else if (ch === "@") at = i;
    }
    if (at >= 0) {
      if (colon >= 0 && colon < at) return true;
      const prefix = value.slice(Math.max(0, idx - 6), idx);
      if (/(?:^|[^a-z0-9+.-])(?:https?|ftps?)$/iu.test(prefix)) return true;
    }
    idx = value.indexOf("://", Math.max(start, end - 1));
  }
  return false;
}

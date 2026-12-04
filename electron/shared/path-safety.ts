const UNC_OR_DEVICE_PREFIX_RE = /^(?:[\\/]{2}|[\\/]\?\?(?:[\\/]|$))/;

/** True for UNC (`\\server\share`, `//server/share`) and Windows device/NT paths (`\\?\...`, `\??\...`). */
export function isUncOrDevicePath(candidate: string): boolean {
  return UNC_OR_DEVICE_PREFIX_RE.test(candidate.trim());
}

// Shared size caps whose values must agree across modules.
// listDir returns at most this many entries and the renderer
// sends that many names back to matchIcons in one call, so the
// IPC payload guard's array cap and matchIcons' own cap derive
// from the same constant: a lower cap in either rejected
// directories listDir had just accepted. The IPC byte cap is
// the real payload bound; this only bounds entry counts.
export const MAX_LIST_ENTRIES = 20000;

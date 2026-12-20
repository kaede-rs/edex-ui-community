// MaxMind credentials never cross to the renderer: getSettings substitutes this sentinel,
// saveSettings maps it back before validation — untouched fields keep values, clearing deletes,
// typing replaces. Editor shows "********" (a real 8-asterisk key reads as unchanged; MaxMind
// keys are longer, acceptable).
export const MAXMIND_UNCHANGED = "__edex_unchanged__";
export const MAXMIND_DISPLAY = "********";

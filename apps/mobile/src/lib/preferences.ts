import AsyncStorage from "@react-native-async-storage/async-storage";
import { parseStartupNotebookPreference, startupNotebookStorageKeys, type StartupNotebookPreference } from "@rtnote/shared/startup-notebook";
import { normalizeVoiceMemoMaxDuration, type VoiceMemoMaxDurationMinutes } from "@rtnote/shared/voice-memo-names";

const MEMO_LIST_DENSITY_KEY = "rtnote.mobile.memoListDensity";
const IMAGE_COMPRESSION_KEY = "rtnote.mobile.imageCompressionEnabled";
const SHOW_DESCENDANT_NOTES_KEY = "rtnote.mobile.showDescendantNotes";
const TAP_BODY_TO_EDIT_KEY = "rtnote.mobile.tapBodyToEdit";
const LOCALE_PREFERENCE_KEY = "rtnote.mobile.localePreference";
const THEME_PREFERENCE_KEY = "rtnote.mobile.themePreference";
const VOICE_MEMO_MAX_DURATION_KEY = "rtnote.mobile.voiceMemoMaxDurationMinutes";

export type MobileMemoListDensity = "preview" | "compact";
export type MobileLocalePreference = "system" | "zh-CN" | "zh-TW" | "en-US" | "ja" | "pl" | "ru" | "es" | "de" | "fr";
export type MobileThemePreference = "system" | "light" | "dark";

export const readMobileMemoListDensity = async (): Promise<MobileMemoListDensity> => {
  const value = await AsyncStorage.getItem(MEMO_LIST_DENSITY_KEY);
  return value === "compact" ? "compact" : "preview";
};

export const writeMobileMemoListDensity = (density: MobileMemoListDensity) => AsyncStorage.setItem(MEMO_LIST_DENSITY_KEY, density);

export const readMobileImageCompressionEnabled = async () => {
  const value = await AsyncStorage.getItem(IMAGE_COMPRESSION_KEY);
  return value !== "false";
};

export const writeMobileImageCompressionEnabled = (enabled: boolean) => AsyncStorage.setItem(IMAGE_COMPRESSION_KEY, enabled ? "true" : "false");

// Parent notebooks keep listing their sub-notebooks' notes unless turned off.
export const readMobileShowDescendantNotes = async () => {
  try {
    const value = await AsyncStorage.getItem(SHOW_DESCENDANT_NOTES_KEY);
    return value !== "false";
  } catch {
    // A display preference must not leave all note queries disabled.
    return true;
  }
};

export const writeMobileShowDescendantNotes = (enabled: boolean) => AsyncStorage.setItem(SHOW_DESCENDANT_NOTES_KEY, enabled ? "true" : "false");

export const readMobileTapBodyToEdit = async (): Promise<boolean> => {
  try {
    const value = await AsyncStorage.getItem(TAP_BODY_TO_EDIT_KEY);
    return value === "true";
  } catch {
    return false;
  }
};

export const writeMobileTapBodyToEdit = (enabled: boolean) =>
  AsyncStorage.setItem(TAP_BODY_TO_EDIT_KEY, enabled ? "true" : "false");

// Resolves to the value that is actually stored, so the list never shows a scope
// that would silently revert on the next launch.
export const saveMobileShowDescendantNotes = async (enabled: boolean) => {
  try {
    await writeMobileShowDescendantNotes(enabled);
    return { value: enabled, saved: true };
  } catch {
    return { value: await readMobileShowDescendantNotes(), saved: false };
  }
};

export const readMobileLocalePreference = async (): Promise<MobileLocalePreference> => {
  const value = await AsyncStorage.getItem(LOCALE_PREFERENCE_KEY);
  return isMobileLocalePreference(value) ? value : "system";
};

export const writeMobileLocalePreference = (locale: MobileLocalePreference) => AsyncStorage.setItem(LOCALE_PREFERENCE_KEY, locale);

export const readMobileThemePreference = async (): Promise<MobileThemePreference> => {
  const value = await AsyncStorage.getItem(THEME_PREFERENCE_KEY);
  return value === "light" || value === "dark" || value === "system" ? value : "light";
};

export const writeMobileThemePreference = (theme: MobileThemePreference) => AsyncStorage.setItem(THEME_PREFERENCE_KEY, theme);

/** Longest voice memo the recorder allows, in minutes. */
export const readMobileVoiceMemoMaxDuration = async (): Promise<VoiceMemoMaxDurationMinutes> => {
  try {
    return normalizeVoiceMemoMaxDuration(await AsyncStorage.getItem(VOICE_MEMO_MAX_DURATION_KEY));
  } catch {
    return normalizeVoiceMemoMaxDuration(null);
  }
};

export const writeMobileVoiceMemoMaxDuration = (minutes: VoiceMemoMaxDurationMinutes) =>
  AsyncStorage.setItem(VOICE_MEMO_MAX_DURATION_KEY, String(minutes));

const isMobileLocalePreference = (value: unknown): value is MobileLocalePreference =>
  value === "system" || value === "zh-CN" || value === "zh-TW" || value === "en-US" || value === "ja" || value === "pl" || value === "ru" || value === "es" || value === "de";

export const readMobileStartupNotebookState = async (scope: string) => {
  const keys = startupNotebookStorageKeys(scope);
  try {
    const [raw, recent] = await Promise.all([AsyncStorage.getItem(keys.preference), AsyncStorage.getItem(keys.recent)]);
    return { preference: parseStartupNotebookPreference(raw), recent: recent || null };
  } catch {
    return { preference: parseStartupNotebookPreference(null), recent: null };
  }
};

export const writeMobileStartupNotebookPreference = (scope: string, preference: StartupNotebookPreference) =>
  AsyncStorage.setItem(startupNotebookStorageKeys(scope).preference, JSON.stringify(preference));

export const rememberMobileNotebook = (scope: string, notebookId: string | null) =>
  AsyncStorage.setItem(startupNotebookStorageKeys(scope).recent, notebookId ?? "").catch(() => undefined);

import type { HookDefinitions } from "fvtt-hook-attacher";
import { debug } from "../../log";
import { registerSpeechCommands } from "./commands";
import { HOOKS_DEFINITIONS as SHEET_SPEECH_UI_HOOKS_DEFINITIONS } from "./sheetSpeechUi";
import { registerComfortChatStatusEffects } from "./statusEffects";

export { shouldTransformChatMessage, transformSpeech } from "./pipeline";

export const HOOKS_DEFINITIONS: HookDefinitions = {
  // dnd5e rebuilds CONFIG.statusEffects in its i18nInit handler.
  once: {
    name: "i18nInit",
    callback: registerComfortChatStatusEffects
  },
  on: [
    ...asArray(SHEET_SPEECH_UI_HOOKS_DEFINITIONS.on)
  ]
};

export function onInitHandle(_module: foundry.packages.Module): void {
  debug("Speech feature initializing");

  (Hooks as any).on("chatCommandsReady", (chatCommands: any) => {
    registerSpeechCommands(chatCommands);
  });
}

function asArray<T>(value: T | T[] | undefined): T[] {
  if (!value) {
    return [];
  }

  return Array.isArray(value) ? value : [value];
}
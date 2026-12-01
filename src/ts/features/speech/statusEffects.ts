export const DRUNK_STATUS_ID = "comfort-chat-drunk";
export const DRUNK_STATUS_ICON = "icons/svg/daze.svg";

export function registerComfortChatStatusEffects(): void {
  // fvtt-types 14.371 still declares the pre-v14 array shape.
  const statusEffects = CONFIG.statusEffects as unknown as Record<string, CONFIG.StatusEffect>;

  if (statusEffects[DRUNK_STATUS_ID]) {
    return;
  }

  statusEffects[DRUNK_STATUS_ID] = {
    id: DRUNK_STATUS_ID,
    name: "COMFORT-CHAT.effects.drunk.name",
    img: DRUNK_STATUS_ICON
  };
}
